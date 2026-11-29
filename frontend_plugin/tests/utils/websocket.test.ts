import { DriftMessageType, DriftSeverity } from "../../src/types";
import { DriftWsClient, parseDriftMessage } from "../../src/utils/websocket";

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  static throwOnConstruct = false;

  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) {
    if (MockWebSocket.throwOnConstruct) {
      throw new Error("connection refused");
    }
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerMessage(data: unknown) {
    this.onmessage?.({ data });
  }

  triggerError() {
    this.onerror?.(new Event("error"));
  }
}

describe("parseDriftMessage", () => {
  it("validates umap_update, review_log, and error payloads", () => {
    const umap = parseDriftMessage(
      JSON.stringify({
        type: "umap_update",
        seq: 1,
        payload: {
          snapshotId: "snap-1",
          timestamp: "2026-10-27T00:00:00Z",
          points: [
            {
              sampleId: "s-1",
              x: 1.5,
              y: -2.0,
              labelId: 0,
              label: "cat",
              isDrift: true,
            },
          ],
          labelColorMap: { 0: "#ff0000" },
        },
      })
    );
    expect(umap?.type).toBe(DriftMessageType.UMAP_UPDATE);
    expect(
      parseDriftMessage(JSON.stringify({ type: "umap_update", seq: 1, payload: { snapshotId: "s" } }))
    ).toBeNull();

    const review = parseDriftMessage(
      JSON.stringify({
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
          sandboxTimeMs: 12,
          userDecision: "pending",
        },
      })
    );
    expect(review?.type).toBe(DriftMessageType.REVIEW_LOG);
    expect(
      parseDriftMessage(
        JSON.stringify({
          type: "review_log",
          seq: 2,
          payload: { logId: "log-1", userDecision: "invalid" },
        })
      )
    ).toBeNull();

    expect(
      parseDriftMessage(JSON.stringify({ type: "error", seq: 3, payload: { message: "boom" } }))
        ?.type
    ).toBe(DriftMessageType.ERROR);
    expect(
      parseDriftMessage(JSON.stringify({ type: "error", seq: 3, payload: null }))
    ).toBeNull();
    expect(parseDriftMessage(123)).toBeNull();
    expect(parseDriftMessage("[]")).toBeNull();
    expect(parseDriftMessage('{"type":"unknown","seq":1}')).toBeNull();
    expect(parseDriftMessage('{"type":"heartbeat","seq":0}')).toBeNull();
  });
});

describe("DriftWsClient", () => {
  const originalWs = global.WebSocket;

  beforeEach(() => {
    jest.useFakeTimers();
    MockWebSocket.instances = [];
    MockWebSocket.throwOnConstruct = false;
    global.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.WebSocket = originalWs;
  });

  it("handles lifecycle, reports, legacy events, heartbeats, errors, and dispose", () => {
    const onStatusChange = jest.fn();
    const onReport = jest.fn();
    const onHeartbeat = jest.fn();
    const onError = jest.fn();

    const client = new DriftWsClient(
      "ws://localhost:8765",
      { onStatusChange, onReport, onHeartbeat, onError },
      { reconnectBaseMs: 100, reconnectMaxMs: 400, heartbeatTimeoutMs: 1000 }
    );

    expect(client.connectionStatus).toBe("disconnected");
    expect(client.lastSequence).toBe(0);

    client.connect();
    const ws1 = MockWebSocket.instances[0];
    expect(client.connectionStatus).toBe("connecting");
    expect(onStatusChange).toHaveBeenLastCalledWith("connecting");

    ws1.triggerOpen();
    expect(client.connectionStatus).toBe("connected");
    expect(onStatusChange).toHaveBeenLastCalledWith("connected");

    ws1.readyState = MockWebSocket.CLOSING;
    expect(client.connectionStatus).toBe("disconnected");
    ws1.readyState = 99;
    expect(client.connectionStatus).toBe("disconnected");
    ws1.readyState = MockWebSocket.OPEN;

    ws1.triggerMessage(JSON.stringify({ type: "stream_start", seq: 1, payload: null }));
    ws1.triggerMessage(
      JSON.stringify({
        type: "drift_report",
        seq: 2,
        payload: {
          reportId: "r-1",
          timestamp: "2026-10-27T00:00:00Z",
          analysisMode: "mock_numpy",
          samples: [
            {
              sampleId: "s-1",
              centroidDistance: 2.5,
              isolationScore: null,
              severity: DriftSeverity.HIGH,
              reason: "outlier",
            },
          ],
          stats: { totalSamples: 5, meanDistance: 1.0, threshold: 2.0, driftCount: 1 },
        },
      })
    );
    ws1.triggerMessage(
      JSON.stringify({
        type: "drift_event",
        seq: 3,
        payload: [
          {
            sampleId: "s-2",
            centroidDistance: 3.1,
            isolationScore: 0.9,
            severity: null,
            reason: "legacy",
          },
        ],
      })
    );
    ws1.triggerMessage(JSON.stringify({ type: "heartbeat", seq: 4, payload: null }));
    ws1.triggerMessage(JSON.stringify({ type: "error", seq: 5, payload: { message: "bad" } }));
    ws1.triggerMessage(JSON.stringify({ type: "stream_end", seq: 6, payload: null }));
    // Duplicate/out-of-order seq ignored
    ws1.triggerMessage(JSON.stringify({ type: "heartbeat", seq: 6, payload: null }));
    ws1.triggerMessage("not-json");

    expect(onReport).toHaveBeenCalledTimes(2);
    expect(onReport.mock.calls[1][0].timestampKind).toBe("received");
    expect(onHeartbeat).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(client.lastSequence).toBe(6);

    // Heartbeat timeout triggers send then close + reconnect
    jest.advanceTimersByTime(500);
    expect(ws1.sent).toEqual(['{"type":"heartbeat"}']);
    jest.advanceTimersByTime(500);
    expect(onStatusChange).toHaveBeenCalledWith("disconnected");

    jest.advanceTimersByTime(100);
    const ws2 = MockWebSocket.instances[1];
    expect(ws2).toBeDefined();

    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    ws2.triggerError();
    errSpy.mockRestore();
    expect(onStatusChange).toHaveBeenCalledWith("error");
    expect(onError).toHaveBeenCalledTimes(2);

    ws2.readyState = MockWebSocket.OPEN;
    client.dispose();
    expect(client.connectionStatus).toBe("disconnected");

    // connect after dispose is a no-op
    client.connect();
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it("handles WebSocket construction errors and reconnects", () => {
    const onStatusChange = jest.fn();
    MockWebSocket.throwOnConstruct = true;
    const client = new DriftWsClient(
      "ws://invalid",
      { onStatusChange, onReport: jest.fn(), onHeartbeat: jest.fn() },
      { reconnectBaseMs: 50, reconnectMaxMs: 200 }
    );
    client.connect();
    expect(onStatusChange).toHaveBeenLastCalledWith("error");

    MockWebSocket.throwOnConstruct = false;
    jest.advanceTimersByTime(50);
    expect(MockWebSocket.instances).toHaveLength(1);
    client.dispose();
  });
});
