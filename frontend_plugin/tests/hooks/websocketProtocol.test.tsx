import { execFileSync } from "child_process";
import path from "path";
import { readFileSync } from "fs";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useDriftStream } from "../../src/hooks/useDriftStream";
import { DriftAlert } from "../../src/components/DriftAlert";
import { AgentCopilotPanel } from "../../src/components/AgentCopilotPanel";

class LocalSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instance: LocalSocket;
  readyState = LocalSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(_url: string) { LocalSocket.instance = this; }
  send(value: string) { this.sent.push(value); }
  close() { this.readyState = LocalSocket.CLOSED; this.onclose?.(); }
  open() { this.readyState = LocalSocket.OPEN; this.onopen?.(); }
  receive(data: string) { this.onmessage?.({ data }); }
}

function Panel() {
  const { state } = useDriftStream({ wsEndpoint: "ws://local" });
  return <><div data-testid="status">{state.connectionStatus} {String(state.isStreaming)} {String(state.lastHeartbeat !== null)}</div>
    {state.reports.map(report => <DriftAlert key={report.reportId} report={report} expanded onHighlight={() => {}} onToggleExpand={() => {}} />)}
  </>;
}

function pythonWire(): string[] {
  const script = path.resolve(__dirname, "../../../alignment-engine/tests/websocket_fixture.py");
  return JSON.parse(process.env.ALIGNMENT_LIVE_PYTHON === "1"
    ? execFileSync("python", [script], { encoding: "utf8" })
    : readFileSync(path.join(__dirname, "websocketWire.json"), "utf8")) as string[];
}

beforeEach(() => {
  jest.useFakeTimers();
  global.WebSocket = LocalSocket as unknown as typeof WebSocket;
});
afterEach(() => jest.useRealTimers());

test("Python messages reach the panel with actual distances and unavailable values", () => {
  const wire = pythonWire();
  render(<Panel />);
  act(() => LocalSocket.instance.open());
  act(() => LocalSocket.instance.receive(wire[0]));
  expect(screen.getByTestId("status").textContent).toContain("connected true");
  act(() => LocalSocket.instance.receive(wire[1]));
  expect(screen.getByText("far")).toBeTruthy();
  expect(screen.getByText(/距离=33\.94/)).toBeTruthy();
  expect(screen.getAllByText(/不可用/).length).toBeGreaterThan(0);
  expect(screen.getByText(/总量: 3/)).toBeTruthy();
  act(() => { LocalSocket.instance.receive(wire[2]); LocalSocket.instance.receive(wire[3]); });
  expect(screen.getByTestId("status").textContent).toContain("connected false true");
  act(() => LocalSocket.instance.close());
  expect(screen.getByTestId("status").textContent).toContain("disconnected false");
});

test("invalid messages and server errors do not crash the panel", () => {
  render(<Panel />);
  act(() => { LocalSocket.instance.open(); LocalSocket.instance.receive("not json"); LocalSocket.instance.receive('{"type":"drift_report","seq":1,"payload":{}}'); LocalSocket.instance.receive('{"type":"drift_event","seq":2,"payload":[null]}'); LocalSocket.instance.receive('{"type":"error","seq":3,"payload":{"message":"failed"}}'); });
  expect(screen.getByTestId("status").textContent).toContain("connected");
});

test("fallback samples are presented as candidates, including an empty selection", () => {
  const wire = pythonWire();
  const bridge = { setSelectedSamples: () => {}, getDatasetName: () => "fixture", flashSamples: () => {} };
  render(<AgentCopilotPanel wsEndpoint="ws://local" datasetBridge={bridge} />);
  act(() => { LocalSocket.instance.open(); LocalSocket.instance.receive(wire[0]); LocalSocket.instance.receive(wire[1]); });
  expect(screen.getAllByText(/2 个待审样本/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/异常样本/)).toBeNull();
  expect(screen.getByText(/阈值以下/)).toBeTruthy();
  expect(screen.getByTitle("高亮 2 个待审样本")).toBeTruthy();
  const empty = JSON.parse(wire[1]);
  empty.seq = 3; empty.payload.reportId = "empty"; empty.payload.samples = []; empty.payload.stats.driftCount = 0;
  act(() => LocalSocket.instance.receive(JSON.stringify(empty)));
  expect(screen.getByText("0 个待审样本")).toBeTruthy();
});

test("server error remains visible while the socket stays connected and receives a heartbeat", () => {
  const bridge = { setSelectedSamples: () => {}, getDatasetName: () => "fixture", flashSamples: () => {} };
  render(<AgentCopilotPanel wsEndpoint="ws://local" datasetBridge={bridge} />);
  act(() => { LocalSocket.instance.open(); LocalSocket.instance.receive('{"type":"error","seq":1,"payload":{"message":"Pipeline failed"}}'); });
  expect(screen.getByRole("alert").textContent).toContain("Pipeline failed");
  expect(screen.getByText("已连接")).toBeTruthy();
  act(() => LocalSocket.instance.receive('{"type":"heartbeat","seq":2,"payload":null}'));
  expect(screen.getByText("已连接")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Pipeline failed");
});

test("the first highlight click selects the displayed candidates and the second clears them", () => {
  const wire = JSON.parse(readFileSync(path.join(__dirname, "websocketWire.json"), "utf8")) as string[];
  const setSelectedSamples = jest.fn();
  const bridge = { setSelectedSamples, getDatasetName: () => "fixture", flashSamples: () => {} };
  render(<AgentCopilotPanel wsEndpoint="ws://local" datasetBridge={bridge} />);
  act(() => { LocalSocket.instance.open(); LocalSocket.instance.receive(wire[0]); LocalSocket.instance.receive(wire[1]); });
  fireEvent.click(screen.getByTitle("高亮 2 个待审样本"));
  expect(setSelectedSamples).toHaveBeenLastCalledWith(["far", "near-a"]);
  fireEvent.click(screen.getByTitle("取消高亮"));
  expect(setSelectedSamples).toHaveBeenLastCalledWith([]);
});

test("legacy events show unavailable analysis mode and identify their timestamp as receipt time", () => {
  const wire = JSON.parse(readFileSync(path.join(__dirname, "websocketWire.json"), "utf8")) as string[];
  const report = JSON.parse(wire[1]);
  const bridge = { setSelectedSamples: () => {}, getDatasetName: () => "fixture", flashSamples: () => {} };
  render(<AgentCopilotPanel wsEndpoint="ws://local" datasetBridge={bridge} />);
  act(() => { LocalSocket.instance.open(); LocalSocket.instance.receive(JSON.stringify({ type: "drift_event", seq: 1, payload: report.payload.samples })); });
  expect(screen.getByText(/接收时间/)).toBeTruthy();
  expect(screen.getByText("模式不可用")).toBeTruthy();
  expect(screen.queryByText("cpp_bfs")).toBeNull();
});

test("heartbeats are sent and an unanswered heartbeat disconnects", () => {
  render(<Panel />);
  act(() => LocalSocket.instance.open());
  act(() => jest.advanceTimersByTime(7500));
  expect(JSON.parse(LocalSocket.instance.sent[0])).toEqual({ type: "heartbeat" });
  act(() => jest.advanceTimersByTime(7500));
  expect(screen.getByTestId("status").textContent).toContain("disconnected");
});

test("a malformed report source is ignored before rendering", () => {
  const wire = JSON.parse(readFileSync(path.join(__dirname, "websocketWire.json"), "utf8")) as string[];
  const bad = JSON.parse(wire[1]);
  bad.payload.source = {};
  render(<Panel />);
  act(() => { LocalSocket.instance.open(); LocalSocket.instance.receive(JSON.stringify(bad)); });
  expect(screen.queryByText("far")).toBeNull();
});

test("useDriftStream handles umap_update, review_log, decisions, highlights, reconnect, and reset", () => {
  let latestApi!: ReturnType<typeof useDriftStream>;
  function Harness({ autoConnect = true }: { autoConnect?: boolean }) {
    const api = useDriftStream({
      wsEndpoint: "ws://local",
      autoConnect,
      wsConfig: { reconnectBaseMs: 50, reconnectMaxMs: 200, heartbeatTimeoutMs: 1000 },
    });
    latestApi = api;
    return <div data-testid="count">{api.state.reports.length}:{api.state.reviewLogs.length}</div>;
  }

  render(<Harness />);
  act(() => LocalSocket.instance.open());
  act(() => {
    LocalSocket.instance.receive(JSON.stringify({
      type: "umap_update",
      seq: 1,
      payload: {
        snapshotId: "snap-1",
        timestamp: "2026-10-27T00:00:00Z",
        points: [{ sampleId: "s-1", x: 1, y: 2, labelId: 0, label: "cat", isDrift: false }],
        labelColorMap: { 0: "#fff" },
      },
    }));
    LocalSocket.instance.receive(JSON.stringify({
      type: "review_log",
      seq: 2,
      payload: {
        logId: "log-1",
        reportId: "rep-1",
        timestamp: "2026-10-27T00:00:00Z",
        generatedScript: "print(1)",
        astCheckPassed: true,
        astIssues: [],
        sandboxSuccess: true,
        sandboxLog: "ok",
        sandboxTimeMs: 3,
        userDecision: "pending",
      },
    }));
    LocalSocket.instance.receive(JSON.stringify({
      type: "review_log",
      seq: 3,
      payload: {
        logId: "log-1",
        reportId: "rep-1",
        timestamp: "2026-10-27T00:00:00Z",
        generatedScript: "print(1)",
        astCheckPassed: true,
        astIssues: [],
        sandboxSuccess: true,
        sandboxLog: "ok",
        sandboxTimeMs: 3,
        userDecision: "pending",
      },
    }));
  });
  expect(latestApi.state.umapSnapshot?.snapshotId).toBe("snap-1");
  expect(latestApi.state.reviewLogs).toHaveLength(1);

  act(() => latestApi.sendUserDecision("log-1", "rejected", "unsafe"));
  expect(latestApi.state.reviewLogs[0].userDecision).toBe("rejected");
  expect(JSON.parse(LocalSocket.instance.sent[0])).toEqual({
    type: "user_decision",
    logId: "log-1",
    decision: "rejected",
    reason: "unsafe",
  });

  act(() => latestApi.toggleHighlight(["s-1"]));
  expect(latestApi.state.highlightedSampleIds.has("s-1")).toBe(true);
  act(() => latestApi.toggleHighlight(["s-1"]));
  expect(latestApi.state.highlightedSampleIds.has("s-1")).toBe(false);
  act(() => latestApi.toggleHighlight(["s-2"]));
  act(() => latestApi.clearHighlights());
  expect(latestApi.state.highlightedSampleIds.size).toBe(0);

  act(() => LocalSocket.instance.onerror?.());
  expect(latestApi.state.connectionStatus).toBe("error");

  act(() => latestApi.disconnect());
  expect(latestApi.state.connectionStatus).toBe("disconnected");
  act(() => latestApi.connect());
  act(() => LocalSocket.instance.open());
  act(() => LocalSocket.instance.close());
  act(() => jest.advanceTimersByTime(50));

  act(() => latestApi.reset());
  expect(latestApi.state.reviewLogs).toEqual([]);
});

test("useDriftStream handles WebSocket constructor errors and AgentCopilotPanel controls", () => {
  const wire = JSON.parse(readFileSync(path.join(__dirname, "websocketWire.json"), "utf8")) as string[];
  const setSelectedSamples = jest.fn();
  const bridge = { setSelectedSamples, getDatasetName: () => "fixture", flashSamples: () => {} };
  render(<AgentCopilotPanel wsEndpoint="ws://local" datasetBridge={bridge} />);
  act(() => { LocalSocket.instance.open(); LocalSocket.instance.receive(wire[0]); LocalSocket.instance.receive(wire[1]); });

  fireEvent.click(screen.getByText("展开详情 ▼"));
  expect(screen.getByText("收起详情 ▲")).toBeTruthy();
  fireEvent.click(screen.getByText("收起详情 ▲"));
  expect(screen.getByText("展开详情 ▼")).toBeTruthy();

  fireEvent.click(screen.getByText("清除高亮"));
  expect(setSelectedSamples).toHaveBeenLastCalledWith([]);

  fireEvent.click(screen.getByText("断开"));
  expect(screen.getByText("连接")).toBeTruthy();
  fireEvent.click(screen.getByText("连接"));
  act(() => LocalSocket.instance.open());
  expect(screen.getByText("断开")).toBeTruthy();

  // Duplicate reportId is ignored
  act(() => {
    const dup = JSON.parse(wire[1]);
    dup.seq = 9;
    LocalSocket.instance.receive(JSON.stringify(dup));
  });
  expect(screen.getByText(/1 份报告 · 2 个待审样本/)).toBeTruthy();

  const ThrowingWs = function () {
    throw new Error("cannot connect");
  } as unknown as typeof WebSocket;
  global.WebSocket = ThrowingWs;
  fireEvent.click(screen.getByText("断开"));
  fireEvent.click(screen.getByText("连接"));
  expect(screen.getByText("连接错误")).toBeTruthy();
});
