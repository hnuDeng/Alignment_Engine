import { useState } from "react";
import type { ComparisonProjection, ComparisonViewState, PointCandidate } from "../utils/comparisonProtocol";

const verdict = {
  significant: "检测到显著分布变化",
  not_significant: "未检测到显著分布变化",
  unavailable: "分布检验不可用",
};

const number = (value: number | null) => value === null ? "不可用" : Number(value.toPrecision(4)).toString();

function Projection({ projection }: { projection: ComparisonProjection }) {
  const [selected, setSelected] = useState<{ key: string; name: string } | null>(null);
  const { points } = projection;
  const left = Math.min(0, ...points.map(point => point.x));
  const right = Math.max(0, ...points.map(point => point.x));
  const lower = Math.min(0, ...points.map(point => point.y));
  const upper = Math.max(0, ...points.map(point => point.y));
  const x = (value: number) => 15 + 290 * (left === right ? .5 : (value - left) / (right - left));
  const y = (value: number) => 125 - 110 * (lower === upper ? .5 : (value - lower) / (upper - lower));
  return (
    <figure style={{ margin: "12px 0" }}>
      <figcaption>固定参考 PCA · 秩 {projection.rank} · 蓝色为参考，橙色为当前批次</figcaption>
      <svg viewBox="0 0 320 140" role="img" aria-label="固定参考 PCA 投影" style={{ display: "block", width: "100%", background: "#0f172a" }}>
        <line x1={15} x2={305} y1={y(0)} y2={y(0)} stroke="#334155" />
        <line y1={15} y2={125} x1={x(0)} x2={x(0)} stroke="#334155" />
        {points.map(point => {
          const name = point.batchId + " / " + point.sampleId;
          const key = JSON.stringify([point.batchId, point.sampleId]);
          return (
            <circle key={key} cx={x(point.x)} cy={y(point.y)}
              r={key === selected?.key ? 5 : 3} fill={point.role === "reference" ? "#60a5fa" : "#fb923c"}
              onClick={() => setSelected({ key, name })}>
              <title>{name}</title>
            </circle>
          );
        })}
      </svg>
      {selected && <p>已查看 {selected.name}</p>}
    </figure>
  );
}

function Candidates({ values }: { values: PointCandidate[] }) {
  return (
    <ul>
      {values.map(item => (
        <li key={JSON.stringify([item.batchId, item.sampleId])}>
          {item.batchId} / {item.sampleId} · 距离 {number(item.distance)} · 校准 p = {number(item.calibrationPValue)}
        </li>
      ))}
    </ul>
  );
}

export function EmbeddingComparison({ state, onOpen, connected }: {
  state: ComparisonViewState;
  onOpen: (runId: string) => void;
  connected: boolean;
}) {
  const { report, projection, runs } = state;
  return (
    <section aria-label="嵌入分布诊断">
      <h2>嵌入分布诊断</h2>
      <details open={!report}>
        <summary>运行历史（{runs.length}）</summary>
        {runs.length === 0 && <p>暂无已保存的对比</p>}
        <ul>
          {runs.map(run => (
            <li key={run.runId}>
              <button type="button" onClick={() => onOpen(run.runId)} disabled={!connected} aria-pressed={report?.runId === run.runId}>
                {run.runId} · {run.batchId}
              </button>
              {" "}{verdict[run.decision]}
            </li>
          ))}
        </ul>
      </details>
      {report && (
        <article>
          <h3>{report.batchId} / {report.referenceBatchId}</h3>
          <p>{report.runId} · 基线 {report.baselineVersion} · {report.embeddingSpace} · {report.dimensions} 维</p>
          <p>{report.dataNature} / {report.referenceDataNature} · {report.source} · {report.executionMode}</p>
          <h4>{verdict[report.distribution.decision]}</h4>
          <p>
            MMD² = {number(report.distribution.mmdSquared)} · p = {number(report.distribution.pValue)}
            {" · α = "}{number(report.distribution.alpha)} · {report.distribution.permutations} 次置换
          </p>
          <p>
            参考 {report.distribution.sampling.reference.used}/{report.distribution.sampling.reference.available}
            {" · 当前 "}{report.distribution.sampling.current.used}/{report.distribution.sampling.current.available}
          </p>
          {report.distribution.reason && <p>{report.distribution.reason}</p>}
          {projection?.runId === report.runId && projection.baselineVersion === report.baselineVersion &&
            <Projection key={report.runId} projection={projection} />}
          <details>
            <summary>特征变化（描述统计）</summary>
            <ul>{report.featureEffects.map(effect => (
              <li key={effect.feature}>维度 {effect.feature} · Wasserstein {number(effect.wasserstein)} · 均值变化 {number(effect.standardizedMeanShift)}</li>
            ))}</ul>
          </details>
          <details>
            <summary>阈值命中 {report.pointDiagnostics.thresholdMatchCount ?? "不可用"}</summary>
            {report.pointDiagnostics.reason && <p>{report.pointDiagnostics.reason}</p>}
            <Candidates values={report.pointDiagnostics.thresholdMatches} />
          </details>
          <details>
            <summary>人工复核排序（前 {report.pointDiagnostics.topK.length} 项）</summary>
            <Candidates values={report.pointDiagnostics.topK} />
          </details>
        </article>
      )}
    </section>
  );
}
