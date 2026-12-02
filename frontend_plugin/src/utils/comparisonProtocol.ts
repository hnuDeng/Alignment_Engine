type Decision = "significant" | "not_significant" | "unavailable";
type DataNature = "synthetic" | "observed" | "unknown";

interface ComparisonRun {
  runId: string;
  batchId: string;
  baselineVersion: string;
  createdAt: string;
  decision: Decision;
  pValue: number | null;
}

interface GroupSize { available: number; used: number }

export interface PointCandidate {
  batchId: string;
  sampleId: string;
  distance: number;
  calibrationPValue: number | null;
}

export interface ComparisonReport {
  schemaVersion: 1;
  runId: string;
  batchId: string;
  referenceBatchId: string;
  baselineVersion: string;
  algorithmVersion: string;
  executionMode: string;
  embeddingSpace: string;
  source: string;
  dataNature: DataNature;
  referenceDataNature: DataNature;
  createdAt: string;
  dimensions: number;
  distribution: {
    decision: Decision;
    mmdSquared: number | null;
    pValue: number | null;
    alpha: number;
    reason: string | null;
    permutations: number;
    sampling: { reference: GroupSize; current: GroupSize };
  };
  featureEffects: Array<{ feature: number; standardizedMeanShift: number; wasserstein: number }>;
  pointDiagnostics: {
    thresholdMatchCount: number | null;
    reason: string | null;
    thresholdMatches: PointCandidate[];
    topK: PointCandidate[];
  };
}

interface ProjectionPoint {
  role: "reference" | "current";
  batchId: string;
  sampleId: string;
  x: number;
  y: number;
}

export interface ComparisonProjection {
  runId: string;
  baselineVersion: string;
  method: "PCA";
  rank: number;
  points: ProjectionPoint[];
}

interface ComparisonCatalog {
  batches: Array<{ batchId: string; embeddingSpace: string; dimensions: number }>;
  baselines: Array<{ baselineVersion: string; referenceBatchId: string }>;
}

type Message =
  | { type: "comparison_catalog"; payload: ComparisonCatalog }
  | { type: "comparison_history"; payload: { runs: ComparisonRun[] } }
  | { type: "comparison_report"; payload: ComparisonReport }
  | { type: "comparison_projection"; payload: ComparisonProjection };

export interface ComparisonViewState {
  runs: ComparisonRun[];
  report?: ComparisonReport;
  projection?: ComparisonProjection;
  catalog?: ComparisonCatalog;
}

type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value) && value >= 0;
const probability = (value: unknown) => finite(value) && value >= 0 && value <= 1;
const decision = (value: unknown) => value === "significant" || value === "not_significant" || value === "unavailable";
const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const nullableText = (value: unknown) => value === null || text(value);
const nature = (value: unknown) => value === "synthetic" || value === "observed" || value === "unknown";
const list = (value: unknown, valid: (row: JsonObject) => boolean) =>
  Array.isArray(value) && value.every(row => object(row) && valid(row));
const group = (value: unknown) => object(value) && count(value.available) && count(value.used) && value.used <= value.available;
const sample = (row: JsonObject) => text(row.batchId) && text(row.sampleId);

function validReport(row: JsonObject): boolean {
  const { distribution, pointDiagnostics } = row;
  const candidate = (item: JsonObject) => sample(item) && item.batchId === row.batchId && finite(item.distance) &&
    item.distance >= 0 && (item.calibrationPValue === null || probability(item.calibrationPValue));

  return row.schemaVersion === 1 && text(row.runId) && text(row.batchId) && text(row.referenceBatchId) &&
    text(row.baselineVersion) && text(row.embeddingSpace) && text(row.algorithmVersion) && text(row.executionMode) &&
    text(row.source) && nature(row.dataNature) && nature(row.referenceDataNature) && date(row.createdAt) &&
    count(row.dimensions) && row.dimensions > 0 &&
    object(distribution) && decision(distribution.decision) && probability(distribution.alpha) &&
    count(distribution.permutations) && nullableText(distribution.reason) &&
    (distribution.decision === "unavailable"
      ? distribution.mmdSquared === null && distribution.pValue === null
      : finite(distribution.mmdSquared) && distribution.mmdSquared >= 0 && probability(distribution.pValue)) &&
    object(distribution.sampling) && group(distribution.sampling.reference) && group(distribution.sampling.current) &&
    object(pointDiagnostics) && nullableText(pointDiagnostics.reason) &&
    (pointDiagnostics.thresholdMatchCount === null || count(pointDiagnostics.thresholdMatchCount)) &&
    list(pointDiagnostics.thresholdMatches, candidate) && list(pointDiagnostics.topK, candidate) &&
    list(row.featureEffects, effect => count(effect.feature) && effect.feature > 0 &&
      finite(effect.standardizedMeanShift) && finite(effect.wasserstein) && effect.wasserstein >= 0);
}

export function parseComparisonMessage(raw: unknown): (Message & { seq: number }) | null {
  try {
    if (typeof raw !== "string") return null;
    const message: unknown = JSON.parse(raw);
    if (!object(message) || message.schemaVersion !== 1 || !count(message.seq) || message.seq === 0 || !object(message.payload)) return null;
    const { type, payload } = message;
    let valid: boolean;
    switch (type) {
      case "comparison_report":
        valid = validReport(payload);
        break;
      case "comparison_history":
        valid = list(payload.runs, run => text(run.runId) && text(run.batchId) && text(run.baselineVersion) &&
          date(run.createdAt) && decision(run.decision) &&
          (run.decision === "unavailable" ? run.pValue === null : probability(run.pValue)));
        break;
      case "comparison_projection":
        valid = text(payload.runId) && text(payload.baselineVersion) && payload.method === "PCA" &&
          count(payload.rank) && list(payload.points, point => sample(point) &&
            (point.role === "current" || point.role === "reference") && finite(point.x) && finite(point.y));
        break;
      case "comparison_catalog":
        valid = list(payload.batches, row => text(row.batchId) && text(row.embeddingSpace) && count(row.dimensions)) &&
          list(payload.baselines, row => text(row.baselineVersion) && text(row.referenceBatchId));
        break;
      default:
        return null;
    }
    return valid ? message as unknown as Message & { seq: number } : null;
  } catch {
    return null;
  }
}

export function updateComparisonView(state: ComparisonViewState, message: Message): ComparisonViewState {
  switch (message.type) {
    case "comparison_catalog": return { ...state, catalog: message.payload };
    case "comparison_history": return { ...state, runs: message.payload.runs };
    case "comparison_report": return { ...state, report: message.payload };
    case "comparison_projection": return { ...state, projection: message.payload };
  }
}
