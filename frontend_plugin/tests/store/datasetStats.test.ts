import { datasetReducer, INITIAL_DATASET_STATE } from "../../src/store/datasetSlice";
import { DataNormalizer } from "../../src/store/DataNormalizer";
import { SeverityLevel } from "../../src/store/types";
import { DriftSeverity, type DriftReport, type ReviewLogEntry, type UmapSnapshot } from "../../src/types";
import { readFileSync } from "fs";
import path from "path";

test("empty and reset dataset statistics leave isolation scores unavailable", () => {
  for (const state of [
    INITIAL_DATASET_STATE,
    datasetReducer(INITIAL_DATASET_STATE, { type: "DATASET_CLEAR_ALL" }),
    datasetReducer(INITIAL_DATASET_STATE, { type: "DATASET_FULL_RESET" }),
  ]) {
    expect(state.stats.meanIsolationScore).toBeNull();
    expect(state.stats.maxIsolationScore).toBeNull();
  }
});

test("selected fallback candidates do not become confirmed drift in normalized statistics", () => {
  const wire = JSON.parse(readFileSync(path.resolve(__dirname, "../hooks/websocketWire.json"), "utf8")) as string[];
  const report = JSON.parse(wire[1]).payload;
  const state = datasetReducer(INITIAL_DATASET_STATE, { type: "DATASET_MERGE_REPORT", report });
  expect(state.entities.samples["far"].isDrift).toBeNull();
  expect(state.entities.samples["near-a"].isDrift).toBeNull();
  expect(state.stats.driftCount).toBeNull();
});

describe("DataNormalizer and datasetReducer", () => {
  const sampleReport = (id = "rep-1"): DriftReport => ({
    reportId: id,
    timestamp: "2026-10-27T12:00:00Z",
    analysisMode: "mock_numpy",
    samples: [
      {
        sampleId: "s-1",
        centroidDistance: 4.5,
        isolationScore: 0.9,
        severity: DriftSeverity.CRITICAL,
        reason: "far",
      },
      {
        sampleId: "s-2",
        centroidDistance: 1.5,
        isolationScore: 0.2,
        severity: DriftSeverity.LOW,
        reason: "near",
      },
    ],
    stats: { totalSamples: 10, meanDistance: 1.2, threshold: 3.0, driftCount: 2 },
  });

  const sampleLog = (logId = "log-1", reportId = "rep-1"): ReviewLogEntry => ({
    logId,
    reportId,
    timestamp: "2026-10-27T12:01:00Z",
    generatedScript: "print('ok')",
    astCheckPassed: true,
    astIssues: [],
    sandboxSuccess: true,
    sandboxLog: "done",
    sandboxTimeMs: 5,
    userDecision: "pending",
  });

  it("supports batchMergeReports, mergeSamples, enrichSamplesWithUmap, queries, and removeReport", () => {
    const r1 = sampleReport("rep-1");
    const r2 = {
      ...sampleReport("rep-2"),
      samples: [
        {
          sampleId: "s-3",
          centroidDistance: 2.0,
          isolationScore: 0.5,
          severity: DriftSeverity.MEDIUM,
          reason: "mid",
        },
      ],
      stats: { totalSamples: 5, meanDistance: 1.0, threshold: 2.0, driftCount: 1 },
    };

    const batched = DataNormalizer.batchMergeReports(
      INITIAL_DATASET_STATE.entities,
      [r1, r2, r1],
      []
    );
    expect(batched.reportOrder).toEqual(["rep-1", "rep-2"]);

    const withSamples = DataNormalizer.mergeSamples(
      batched.entities,
      [
        {
          sampleId: "s-extra",
          centroidDistance: 0.5,
          isolationScore: null,
          severity: null,
          reason: "extra",
        },
      ],
      "rep-extra"
    ).entities;

    const enriched = DataNormalizer.enrichSamplesWithUmap(withSamples, [
      { sampleId: "s-1", label: "dog", labelId: 2, x: 1, y: 2 },
      { sampleId: "unknown", label: "x", labelId: 9, x: 0, y: 0 },
    ]);
    expect(enriched.samples["s-1"].label).toBe("dog");

    const withLog = DataNormalizer.mergeReviewLog(enriched, sampleLog(), []);
    const dupLog = DataNormalizer.mergeReviewLog(withLog.entities, sampleLog(), withLog.reviewLogOrder);
    expect(dupLog.reviewLogOrder).toEqual(["log-1"]);

    expect(DataNormalizer.getReportSamples(dupLog.entities, "rep-1")).toHaveLength(2);
    expect(DataNormalizer.getReportSamples(dupLog.entities, "missing")).toEqual([]);
    expect(DataNormalizer.getReportReviewLogs(dupLog.entities, "rep-1")).toHaveLength(1);
    expect(DataNormalizer.filterBySeverity(dupLog.entities, [DriftSeverity.CRITICAL])).toHaveLength(1);
    expect(DataNormalizer.getTopIsolated(dupLog.entities, 2).map((s) => s.sampleId)).toEqual(["s-1", "s-3"]);
    expect(DataNormalizer.getEntityCounts(dupLog.entities)).toEqual({
      samples: 4,
      reports: 2,
      reviewLogs: 1,
    });

    const stats = DataNormalizer.computeStats(dupLog.entities);
    expect(stats.meanIsolationScore).toBeCloseTo((0.9 + 0.2 + 0.5) / 3);
    expect(stats.maxIsolationScore).toBe(0.9);

    const removed = DataNormalizer.removeReport(dupLog.entities, "rep-1", batched.reportOrder);
    expect(removed.reportOrder).toEqual(["rep-2"]);
    expect(removed.entities.samples["s-1"]).toBeUndefined();
  });

  it("handles all datasetReducer actions", () => {
    const snapshot: UmapSnapshot = {
      snapshotId: "snap-1",
      timestamp: "2026-10-27T00:00:00Z",
      points: [],
      labelColorMap: {},
    };

    let state = datasetReducer(INITIAL_DATASET_STATE, { type: "DATASET_SET_NAME", name: "ds-1" });
    expect(state.datasetName).toBe("ds-1");

    state = datasetReducer(state, { type: "DATASET_MERGE_REPORT", report: sampleReport("r1") });
    state = datasetReducer(state, {
      type: "DATASET_MERGE_SAMPLES",
      reportId: "r2",
      samples: [{ sampleId: "s-3", centroidDistance: 1.0, isolationScore: 0.4, severity: null, reason: "m" }],
    });
    state = datasetReducer(state, { type: "DATASET_RECOMPUTE_STATS" });
    expect(state.stats.totalSamples).toBe(3);

    state = datasetReducer(state, { type: "DATASET_SET_SNAPSHOT", snapshot });
    expect(state.currentSnapshotId).toBe("snap-1");
    state = datasetReducer(state, { type: "DATASET_CLEAR_SNAPSHOT" });
    expect(state.currentSnapshotId).toBeNull();

    state = datasetReducer(state, { type: "DATASET_MERGE_REVIEW_LOG", log: sampleLog("l1", "r1") });
    state = datasetReducer(state, {
      type: "DATASET_UPDATE_REVIEW_LOG",
      logId: "l1",
      updates: { userDecision: "accepted" },
    });
    expect(state.entities.reviewLogs["l1"].userDecision).toBe("accepted");
    expect(
      datasetReducer(state, {
        type: "DATASET_UPDATE_REVIEW_LOG",
        logId: "missing",
        updates: { userDecision: "rejected" },
      })
    ).toBe(state);
    state = datasetReducer(state, { type: "DATASET_REMOVE_REVIEW_LOG", logId: "l1" });
    expect(state.reviewLogOrder).toEqual([]);

    state = datasetReducer(state, { type: "DATASET_SET_HIGHLIGHT", sampleIds: ["s-1"] });
    state = datasetReducer(state, { type: "DATASET_TOGGLE_HIGHLIGHT", sampleIds: ["s-1", "s-2"] });
    expect(state.highlightedSampleIds).toEqual(["s-2"]);
    state = datasetReducer(state, { type: "DATASET_CLEAR_HIGHLIGHT" });
    expect(state.highlightedSampleIds).toEqual([]);

    state = datasetReducer(state, { type: "DATASET_SET_BOX_SELECT", sampleIds: ["s-1"] });
    expect(state.boxSelectedSampleIds).toEqual(["s-1"]);
    state = datasetReducer(state, { type: "DATASET_CLEAR_BOX_SELECT" });
    expect(state.boxSelectedSampleIds).toEqual([]);

    state = datasetReducer(state, { type: "DATASET_SET_FILTER", filter: { driftOnly: true } });
    expect(state.filter.driftOnly).toBe(true);
    state = datasetReducer(state, { type: "DATASET_RESET_FILTER" });
    expect(state.filter.driftOnly).toBe(false);

    state = datasetReducer(state, {
      type: "DATASET_PUSH_ERROR",
      message: "oops",
      severity: SeverityLevel.ERROR,
    });
    expect(state.errors).toHaveLength(1);
    state = datasetReducer(state, { type: "DATASET_CLEAR_ERRORS" });
    expect(state.errors).toEqual([]);

    state = datasetReducer(state, { type: "DATASET_REMOVE_REPORT", reportId: "r1" });
    expect(state.reportOrder).toEqual([]);

    // Unknown action returns same state
    expect(datasetReducer(state, { type: "UNKNOWN" } as unknown as never)).toBe(state);
  });
});
