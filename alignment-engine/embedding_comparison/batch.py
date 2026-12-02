import csv
import io
import itertools
import json
from dataclasses import dataclass
from pathlib import Path
from typing import TextIO

import numpy as np

SCHEMA_VERSION = 1
MAX_ROWS = 50_000
MAX_DIMENSIONS = 512
MAX_VALUES = 2_000_000
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_ABS_VALUE = 1e100  # Keep downstream squared distances representable in float64.
HEADER_FIELDS = {"schemaVersion", "batchId", "source", "dataNature", "embeddingSpace", "dimensions"}
SAMPLE_FIELDS = {"sampleId", "embedding"}


def label(value: object, field: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        raise ValueError(f"{field} must be a nonempty string of at most 200 characters")
    if any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise ValueError(f"{field} contains unsupported characters")
    return value


def integer(value: object, field: str, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{field} must be an integer between {minimum} and {maximum}")
    return value


def _reject_constant(value: str):
    raise ValueError(f"{value} is not a finite JSON number")


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Repeated JSON field {key}")
        result[key] = value
    return result


def read_json(text: str):
    try:
        return json.loads(text, parse_constant=_reject_constant, object_pairs_hook=_unique_object)
    except RecursionError as exc:
        raise ValueError("JSON is too deeply nested") from exc


@dataclass(frozen=True)
class Batch:
    batch_id: str
    source: str
    data_nature: str
    embedding_space: str
    sample_ids: tuple[str, ...]
    matrix: np.ndarray

    @property
    def dimensions(self) -> int:
        return self.matrix.shape[1]

    @classmethod
    def from_payload(cls, payload: object) -> "Batch":
        if not isinstance(payload, dict) or payload.keys() != HEADER_FIELDS | {"samples"}:
            raise ValueError("Expected versioned batch metadata and samples")
        integer(payload["schemaVersion"], "schemaVersion", SCHEMA_VERSION, SCHEMA_VERSION)
        batch_id = label(payload["batchId"], "batchId")
        source = label(payload["source"], "source")
        nature = label(payload["dataNature"], "dataNature")
        if nature not in {"synthetic", "observed", "unknown"}:
            raise ValueError("dataNature must be synthetic, observed or unknown")
        space = label(payload["embeddingSpace"], "embeddingSpace")
        dimensions = integer(payload["dimensions"], "dimensions", 1, MAX_DIMENSIONS)
        samples = payload["samples"]
        max_rows = min(MAX_ROWS, MAX_VALUES // dimensions)
        if not isinstance(samples, list) or not 1 <= len(samples) <= max_rows:
            raise ValueError(f"Expected between 1 and {max_rows} samples at {dimensions} dimensions")

        ids = {}
        matrix = np.empty((len(samples), dimensions), dtype=np.float64)
        for row_index, sample in enumerate(samples):
            if not isinstance(sample, dict) or sample.keys() != SAMPLE_FIELDS:
                raise ValueError(f"Sample {row_index + 1} must contain sampleId and embedding")
            sample_id = label(sample["sampleId"], "sampleId")
            if sample_id in ids:
                raise ValueError(f"Duplicate sampleId: {sample_id}")
            ids[sample_id] = None
            vector = sample["embedding"]
            if not isinstance(vector, list) or len(vector) != dimensions:
                raise ValueError(f"Sample {sample_id} does not have {dimensions} dimensions")
            if any(type(value) not in (int, float) or not -MAX_ABS_VALUE <= value <= MAX_ABS_VALUE for value in vector):
                raise ValueError(f"Sample {sample_id} requires finite numeric embeddings with magnitude at most {MAX_ABS_VALUE:g}")
            matrix[row_index] = vector
        matrix.flags.writeable = False
        return cls(batch_id, source, nature, space, tuple(ids), matrix)

    def to_payload(self) -> dict:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "batchId": self.batch_id,
            "source": self.source,
            "dataNature": self.data_nature,
            "embeddingSpace": self.embedding_space,
            "dimensions": self.dimensions,
            "samples": [
                {"sampleId": sample_id, "embedding": vector.tolist()}
                for sample_id, vector in zip(self.sample_ids, self.matrix)
            ],
        }


def _row_limit(header: object) -> int:
    if not isinstance(header, dict) or header.keys() != HEADER_FIELDS:
        raise ValueError("Expected versioned batch header")
    dimensions = integer(header["dimensions"], "dimensions", 1, MAX_DIMENSIONS)
    return min(MAX_ROWS, MAX_VALUES // dimensions)


def read_batch(source: TextIO, file_format: str) -> Batch:
    if file_format == "json":
        return Batch.from_payload(read_json(source.read()))
    if file_format == "jsonl":
        records = (read_json(line) for line in source if line.strip())
        header = next(records, None)
        limit = _row_limit(header)
        return Batch.from_payload({**header, "samples": list(itertools.islice(records, limit + 1))})
    if file_format != "csv":
        raise ValueError("Expected a .json, .jsonl or .csv batch")

    reader = csv.DictReader(source, strict=True)
    fields = reader.fieldnames or []
    if set(fields) != HEADER_FIELDS | SAMPLE_FIELDS or len(fields) != len(HEADER_FIELDS | SAMPLE_FIELDS):
        raise ValueError("CSV must contain the batch metadata, sampleId and embedding columns")
    header = None
    samples = []
    limit = 0
    for row in reader:
        if None in row or None in row.values():
            raise ValueError(f"Malformed CSV row {reader.line_num}")
        metadata = {name: row[name] for name in HEADER_FIELDS}
        for field in ("schemaVersion", "dimensions"):
            metadata[field] = int(metadata[field])
        if header is None:
            header = metadata
            limit = _row_limit(header)
        if metadata != header:
            raise ValueError("Every CSV row must have the same batch metadata")
        if len(samples) >= limit:
            raise ValueError(f"CSV exceeds the batch limit of {limit} rows")
        samples.append({"sampleId": row["sampleId"], "embedding": read_json(row["embedding"])})
    if header is None:
        raise ValueError("CSV contains no samples")
    return Batch.from_payload({**header, "samples": samples})


def load_batch(path: Path) -> Batch:
    with path.open("rb") as source:
        encoded = source.read(MAX_FILE_BYTES + 1)
    if len(encoded) > MAX_FILE_BYTES:
        raise ValueError(f"Batch file exceeds {MAX_FILE_BYTES // (1024 * 1024)} MiB")
    return read_batch(io.StringIO(encoded.decode("utf-8-sig"), newline=""), path.suffix.lower()[1:])
