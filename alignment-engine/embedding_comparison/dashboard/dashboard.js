"use strict";

const byId = id => document.getElementById(id);
const set = (id, text) => { byId(id).textContent = text; };
const number = value => value === null ? "不可用" : Number(value.toPrecision(4)).toString();
const decisions = {
  significant: "检测到显著分布变化",
  not_significant: "未检测到显著分布变化",
  unavailable: "分布检验不可用",
};
const nature = { synthetic: "合成数据", observed: "观测数据", unknown: "来源性质未知" };
const canvas = byId("projection");
const ctx = canvas.getContext("2d");
const baseline = byId("baseline");
const batch = byId("batch");
const port = new URLSearchParams(location.search).get("wsPort") ?? "8765";
let socket;
let catalog;
let activeRun;
let projection;
let history = [];
let selectedPoint;
let renderedPoints = [];
let comparing = false;

function showError(message) {
  byId("error").hidden = !message;
  set("error", message);
}

function replaceOptions(select, choices) {
  const previous = select.value;
  select.replaceChildren(...choices.map(value => new Option(value, value)));
  if (choices.includes(previous)) select.value = previous;
}

function updateControls() {
  const online = socket?.readyState === WebSocket.OPEN;
  const baselines = catalog?.baselines ?? [];
  const batches = catalog?.batches ?? [];
  replaceOptions(baseline, baselines.map(item => item.baselineVersion));
  const referenceId = baselines.find(item => item.baselineVersion === baseline.value)?.referenceBatchId;
  const reference = batches.find(item => item.batchId === referenceId);
  replaceOptions(batch, batches.filter(item => item.batchId !== referenceId && (
    !reference || (item.dimensions === reference.dimensions && item.embeddingSpace === reference.embeddingSpace)
  )).map(item => item.batchId));
  baseline.disabled = !online || comparing || baselines.length === 0;
  batch.disabled = baseline.disabled || batch.options.length === 0;
  byId("compare").disabled = batch.disabled;
  set("compare", comparing ? "正在计算" : "运行对比");
}

function send(type, payload = {}) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type, schemaVersion: 1, payload }));
}

function renderHistory() {
  byId("empty-history").hidden = history.length > 0;
  set("empty-history", "暂无已保存的对比");
  byId("history").replaceChildren(...history.map(run => {
    const entry = document.createElement("li");
    const button = document.createElement("button");
    const caption = document.createElement("small");
    button.type = "button";
    button.textContent = run.batchId;
    button.setAttribute("aria-current", String(run.runId === activeRun));
    button.disabled = socket?.readyState !== WebSocket.OPEN;
    caption.textContent = run.runId + " · " + decisions[run.decision];
    button.append(caption);
    button.onclick = () => {
      showError("");
      send("comparison_get", { runId: run.runId });
    };
    entry.append(button);
    return entry;
  }));
}

function renderCandidates(id, points, empty) {
  const nodes = points.map(point => {
    const row = document.createElement("li");
    row.textContent = point.batchId + " / " + point.sampleId +
      " · 距离 " + number(point.distance) + " · 校准 p = " + number(point.calibrationPValue);
    return row;
  });
  if (!nodes.length) {
    const row = document.createElement("li");
    row.textContent = empty;
    nodes.push(row);
  }
  byId(id).replaceChildren(...nodes);
}

function renderReport(report) {
  const { distribution, pointDiagnostics, featureEffects } = report;
  activeRun = report.runId;
  projection = null;
  selectedPoint = null;
  set("plot-selection", "选择散点查看批次与样本 ID。");
  set("projection-detail", "正在读取投影");
  byId("empty-report").hidden = true;
  byId("report").hidden = false;
  set("run-meta", report.runId + " · 基线 " + report.baselineVersion + " · " + report.embeddingSpace);
  set("run-title", report.batchId + " / " + report.referenceBatchId);
  set("provenance", "当前 " + nature[report.dataNature] + " · 参考 " + nature[report.referenceDataNature] +
    " · " + report.source + " · " + report.executionMode);
  set("verdict", decisions[distribution.decision]);
  byId("verdict").dataset.decision = distribution.decision;
  set("mmd", number(distribution.mmdSquared));
  set("p-value", number(distribution.pValue));
  set("match-count", number(pointDiagnostics.thresholdMatchCount));
  set("dimensions", report.dimensions);
  const { reference, current } = distribution.sampling;
  set("distribution-detail", "α = " + distribution.alpha + " · " + distribution.permutations + " 次置换 · 种子 " +
    distribution.seed + " · 参考 " + reference.used + "/" + reference.available + " · 当前 " + current.used + "/" +
    current.available + (distribution.reason ? " · " + distribution.reason : ""));

  byId("features").replaceChildren(...featureEffects.map(effect => {
    const row = document.createElement("tr");
    for (const value of [effect.feature, number(effect.wasserstein), number(effect.standardizedMeanShift)]) {
      row.insertCell().textContent = value;
    }
    return row;
  }));
  set("calibration-detail", "独立校准集 " + pointDiagnostics.calibrationCount + " 个样本 · α = " + pointDiagnostics.alpha +
    (pointDiagnostics.reason ? " · " + pointDiagnostics.reason : ""));
  set("threshold-label", "校准阈值命中 · 显示 " + pointDiagnostics.thresholdMatches.length + "/" +
    number(pointDiagnostics.thresholdMatchCount));
  set("top-label", "人工复核排序 · 前 " + pointDiagnostics.topK.length + " 项");
  renderCandidates("matches", pointDiagnostics.thresholdMatches, pointDiagnostics.status === "available" ? "无阈值命中" : "阈值命中不可用");
  renderCandidates("top-k", pointDiagnostics.topK, "没有请求排序样本");
  renderHistory();
  draw();
}

function draw() {
  if (!ctx || !canvas.clientWidth || !canvas.clientHeight) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  ctx.scale(scale, scale);
  const points = projection?.points ?? [];
  renderedPoints = [];
  if (!points.length) return;
  const xMin = Math.min(0, ...points.map(point => point.x));
  const xMax = Math.max(0, ...points.map(point => point.x));
  const yMin = Math.min(0, ...points.map(point => point.y));
  const yMax = Math.max(0, ...points.map(point => point.y));
  const xAt = value => 28 + (width - 52) * (xMin === xMax ? .5 : (value - xMin) / (xMax - xMin));
  const yAt = value => height - 28 - (height - 52) * (yMin === yMax ? .5 : (value - yMin) / (yMax - yMin));
  ctx.strokeStyle = "#bfd1c4";
  ctx.beginPath();
  ctx.moveTo(23, yAt(0));
  ctx.lineTo(width - 23, yAt(0));
  ctx.moveTo(xAt(0), 23);
  ctx.lineTo(xAt(0), height - 23);
  ctx.stroke();
  ctx.fillStyle = "#4b6658";
  ctx.font = "12px system-ui";
  ctx.fillText("PC1", width - 32, height - 10);
  ctx.fillText("PC2", 7, 16);
  for (const point of points) {
    const x = xAt(point.x);
    const y = yAt(point.y);
    ctx.fillStyle = point.role === "reference" ? "#26736ba6" : "#b85527b3";
    ctx.beginPath();
    ctx.arc(x, y, selectedPoint === point ? 6 : 3.4, 0, Math.PI * 2);
    ctx.fill();
    renderedPoints.push({ x, y, point });
  }
}

canvas.addEventListener("click", event => {
  let nearest;
  let distance = 11;
  for (const marker of renderedPoints) {
    const candidateDistance = Math.hypot(event.offsetX - marker.x, event.offsetY - marker.y);
    if (candidateDistance < distance) {
      distance = candidateDistance;
      nearest = marker.point;
    }
  }
  if (!nearest) return;
  selectedPoint = nearest;
  set("plot-selection", nearest.batchId + " / " + nearest.sampleId);
  draw();
});
new ResizeObserver(draw).observe(canvas);
baseline.addEventListener("change", updateControls);
byId("compare-form").addEventListener("submit", event => {
  event.preventDefault();
  showError("");
  comparing = true;
  send("comparison_run", { baselineVersion: baseline.value, batchId: batch.value });
  updateControls();
});

function connect() {
  socket = new WebSocket("ws://127.0.0.1:" + port + "/comparison");
  socket.onopen = () => {
    byId("connection").dataset.connected = "true";
    set("connection", "已连接");
    showError("");
    renderHistory();
  };
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.schemaVersion !== 1) return;
    const data = message.payload;
    switch (message.type) {
      case "comparison_catalog":
        catalog = data;
        updateControls();
        break;
      case "comparison_history":
        history = data.runs;
        renderHistory();
        if (!history.length) set("empty-report", "暂无对比。导入批次、建立参考基线后即可运行。");
        break;
      case "comparison_report":
        comparing = false;
        updateControls();
        renderReport(data);
        break;
      case "comparison_projection":
        if (data.runId !== activeRun || data.method !== "PCA") break;
        projection = data;
        set("projection-detail", "参考拟合集基线 " + data.baselineVersion + " · 秩 " + data.rank +
          " · " + data.points.length + " 个显示点");
        draw();
        break;
      case "error":
        comparing = false;
        updateControls();
        showError(data.message);
        break;
    }
  };
  socket.onclose = () => {
    byId("connection").dataset.connected = "false";
    set("connection", "已断开，正在重连");
    comparing = false;
    updateControls();
    renderHistory();
    setTimeout(connect, 1500);
  };
}

if (/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535) connect();
else showError("WebSocket 端口无效。");
