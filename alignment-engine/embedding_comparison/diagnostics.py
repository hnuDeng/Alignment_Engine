from dataclasses import dataclass

import numpy as np
from scipy.spatial.distance import cdist, pdist
from scipy.stats import wasserstein_distance

from .batch import Batch, integer, label

ALGORITHM_VERSION = "standardized-rbf-mmd-v1"
DEFAULT_SEED = 42
DEFAULT_PERMUTATIONS = 199
DEFAULT_TOP_K = 10
MAX_SEED = 2**32 - 1
MAX_PERMUTATIONS = 999
TEST_LIMIT = 256
PROJECTION_LIMIT = 256
POINT_LIMIT = 256
ALPHA = 0.05


@dataclass(frozen=True)
class Baseline:
    version: str
    batch_id: str
    seed: int
    split: dict[str, list[int]]
    center: list[float]
    scale: list[float]
    constant_features: list[int]
    bandwidth: float | None
    bandwidth_fit_count: int
    components: list[list[float]]
    rank: int


def _bounded_indices(size: int, limit: int, rng: np.random.Generator) -> np.ndarray:
    if size <= limit:
        return np.arange(size)
    return np.sort(rng.choice(size, size=limit, replace=False))


def fit_baseline(reference: Batch, version: str, seed: int = DEFAULT_SEED) -> Baseline:
    label(version, "baselineVersion")
    integer(seed, "seed", 0, MAX_SEED)
    size = len(reference.sample_ids)
    if size < 10:
        raise ValueError("A baseline requires at least 10 samples for independent splits")

    rng = np.random.default_rng(seed)
    order = rng.permutation(size)
    calibration_size = size // 5
    fit_size = size - 2 * calibration_size
    split = {
        "fit": order[:fit_size].tolist(),
        "calibration": order[fit_size:fit_size + calibration_size].tolist(),
        "reference": order[fit_size + calibration_size:].tolist(),
    }
    fit = reference.matrix[split["fit"]]
    constant = np.min(fit, axis=0) == np.max(fit, axis=0)
    center = np.where(constant, fit[0], np.mean(fit, axis=0))
    centered = fit - center
    scale = np.where(constant, 1.0, np.maximum(np.sqrt(np.mean(centered**2, axis=0)), 1e-40))
    normalized = centered / scale

    fit_for_kernel = normalized[_bounded_indices(len(fit), TEST_LIMIT, rng)]
    distances = pdist(fit_for_kernel)
    positive_distances = distances[distances > 0]
    bandwidth = float(np.median(positive_distances)) if positive_distances.size else None

    eigenvalues, eigenvectors = np.linalg.eigh(normalized.T @ normalized)
    tolerance = eigenvalues[-1] * max(normalized.shape) * np.finfo(float).eps
    rank = int(np.count_nonzero(eigenvalues > tolerance))
    components = np.zeros((reference.dimensions, 2))
    for column in range(min(2, rank)):
        vector = eigenvectors[:, -1 - column]
        anchor = np.argmax(np.abs(vector))
        components[:, column] = vector if vector[anchor] >= 0 else -vector
    return Baseline(
        version, reference.batch_id, seed, split, center.tolist(), scale.tolist(),
        np.flatnonzero(constant).tolist(), bandwidth, len(fit_for_kernel), components.tolist(), rank,
    )


def comparison_options(seed: int, permutations: int, top_k: int) -> dict:
    return {
        "seed": integer(seed, "seed", 0, MAX_SEED),
        "permutations": integer(permutations, "permutations", 1, MAX_PERMUTATIONS),
        "topK": integer(top_k, "topK", 0, 100),
    }


def _mmd(reference, current, baseline: Baseline, seed: int, permutations: int) -> dict:
    ref_seed, current_seed, permutation_seed = np.random.SeedSequence(seed).spawn(3)
    ref_rows = _bounded_indices(len(reference), TEST_LIMIT, np.random.default_rng(ref_seed))
    current_rows = _bounded_indices(len(current), TEST_LIMIT, np.random.default_rng(current_seed))
    m, n = len(ref_rows), len(current_rows)
    result = {
        "method": "biased empirical RBF MMD²",
        "mmdSquared": None,
        "pValue": None,
        "decision": "unavailable",
        "reason": None,
        "alpha": ALPHA,
        "bandwidth": baseline.bandwidth,
        "seed": seed,
        "permutations": permutations,
        "sampling": {
            "strategy": "uniform without replacement",
            "limitPerGroup": TEST_LIMIT,
            "reference": {"available": len(reference), "used": m},
            "current": {"available": len(current), "used": n},
        },
    }
    if min(m, n) < 2:
        result["reason"] = "MMD requires at least two samples per group"
        return result
    if baseline.bandwidth is None:
        result["reason"] = "The fitting split has no usable variation for the RBF bandwidth"
        return result
    if 1 / (permutations + 1) > ALPHA:
        result["reason"] = "Too few permutations for the significance threshold"
        return result

    pooled = np.concatenate((reference[ref_rows], current[current_rows]))
    distances = cdist(pooled, pooled, metric="euclidean")
    with np.errstate(over="ignore"):  # A ratio beyond the float64 range gives a kernel value of zero.
        kernel = np.exp(-0.5 * (distances / baseline.bandwidth) ** 2)
    rng = np.random.default_rng(permutation_seed)
    weights = np.full((permutations + 1, m + n), -1 / n)
    weights[0, :m] = 1 / m
    for index in range(1, permutations + 1):
        weights[index, rng.permutation(m + n)[:m]] = 1 / m
    statistics = np.einsum("ij,ij->i", weights @ kernel, weights)
    observed = max(0.0, float(statistics[0]))
    exceedances = int(np.count_nonzero(statistics[1:] >= observed - 32 * np.finfo(float).eps))
    p_value = (1 + exceedances) / (permutations + 1)
    return {
        **result, "mmdSquared": observed, "pValue": p_value, "exceedances": exceedances,
        "decision": "significant" if p_value <= ALPHA else "not_significant",
    }


def _point_diagnostics(current: Batch, values, calibration, baseline: Baseline, top_k: int) -> dict:
    calibration_scores = np.sort(np.linalg.norm(calibration, axis=1))
    scores = np.linalg.norm(values, axis=1)
    order = np.argsort(-scores, kind="stable")
    p_values = (1 + len(calibration_scores) - np.searchsorted(calibration_scores, scores)) / (len(calibration_scores) + 1)
    reason = None
    if baseline.bandwidth is None:
        reason = "The fitting split has no usable variation"
    elif 1 / (len(calibration_scores) + 1) > ALPHA:
        reason = "The calibration split is too small to resolve alpha"

    def point(index: int) -> dict:
        return {
            "batchId": current.batch_id,
            "sampleId": current.sample_ids[index],
            "distance": float(scores[index]),
            "calibrationPValue": float(p_values[index]) if reason is None else None,
            "isolationScore": None,
            "severity": None,
        }

    hits = order[p_values[order] <= ALPHA] if reason is None else []
    return {
        "method": "distance from fitting center with empirical calibration",
        "status": "available" if reason is None else "unavailable",
        "reason": reason,
        "alpha": ALPHA,
        "calibrationCount": len(calibration_scores),
        "thresholdMatchCount": len(hits) if reason is None else None,
        "thresholdMatches": [point(index) for index in hits[:POINT_LIMIT]],
        "topK": [point(index) for index in order[:top_k]],
    }


def _projection(baseline: Baseline, reference: Batch, ref_values, current: Batch, current_values) -> dict:
    points = []
    for role, batch, values, indices in (
        ("reference", reference, ref_values, np.array(baseline.split["reference"])),
        ("current", current, current_values, np.arange(len(current_values))),
    ):
        chosen = _bounded_indices(len(values), PROJECTION_LIMIT, np.random.default_rng(baseline.seed))
        coordinates = values[chosen] @ np.array(baseline.components)
        for original, (x, y) in zip(indices[chosen], coordinates):
            points.append({
                "role": role, "batchId": batch.batch_id, "sampleId": batch.sample_ids[original],
                "x": float(x), "y": float(y),
            })
    return {
        "method": "PCA", "rank": baseline.rank, "baselineVersion": baseline.version,
        "limitPerGroup": PROJECTION_LIMIT, "points": points,
    }


def compare_batches(
    baseline: Baseline, reference: Batch, current: Batch, *, seed: int = DEFAULT_SEED,
    permutations: int = DEFAULT_PERMUTATIONS, top_k: int = DEFAULT_TOP_K,
) -> dict:
    options = comparison_options(seed, permutations, top_k)
    if baseline.batch_id != reference.batch_id:
        raise ValueError("The baseline must use its original reference batch")
    if reference.batch_id == current.batch_id:
        raise ValueError("The current batch must have a different ID from the reference batch")
    if current.embedding_space != reference.embedding_space:
        raise ValueError("Batches must share the same embedding space")
    if current.dimensions != reference.dimensions:
        raise ValueError("Batches must have the same dimensions")

    center, scale = np.array(baseline.center), np.array(baseline.scale)
    retained = (reference.matrix[baseline.split["reference"]] - center) / scale
    calibration = (reference.matrix[baseline.split["calibration"]] - center) / scale
    values = (current.matrix - center) / scale
    mean_shifts = values.mean(axis=0) - retained.mean(axis=0)
    effects = [
        {"feature": index + 1, "standardizedMeanShift": float(mean_shifts[index]),
         "wasserstein": float(wasserstein_distance(retained[:, index], values[:, index]))}
        for index in range(current.dimensions)
    ]
    effects.sort(key=lambda effect: (-effect["wasserstein"], -abs(effect["standardizedMeanShift"]), effect["feature"]))
    return {
        "schemaVersion": 1,
        "algorithmVersion": ALGORITHM_VERSION,
        "executionMode": "local_numpy_scipy",
        "batchId": current.batch_id,
        "referenceBatchId": reference.batch_id,
        "baselineVersion": baseline.version,
        "embeddingSpace": current.embedding_space,
        "dimensions": current.dimensions,
        "source": current.source,
        "referenceSource": reference.source,
        "dataNature": current.data_nature,
        "referenceDataNature": reference.data_nature,
        "baseline": {
            "splitRule": "seeded permutation; floor(n/5) each for calibration and reference; remainder for fitting",
            "seed": baseline.seed,
            "splitCounts": {name: len(indices) for name, indices in baseline.split.items()},
            "bandwidthFitCount": baseline.bandwidth_fit_count,
            "constantFeatures": [index + 1 for index in baseline.constant_features],
        },
        "options": options,
        "distribution": _mmd(retained, values, baseline, seed, permutations),
        "featureEffects": effects,
        "pointDiagnostics": _point_diagnostics(current, values, calibration, baseline, top_k),
        "projection": _projection(baseline, reference, retained, current, values),
    }
