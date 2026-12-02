from contextlib import closing, contextmanager
from dataclasses import asdict
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3

from .batch import Batch, integer, label
from .diagnostics import (
    ALGORITHM_VERSION, DEFAULT_PERMUTATIONS, DEFAULT_SEED, DEFAULT_TOP_K, MAX_SEED,
    Baseline, compare_batches, comparison_options, fit_baseline,
)

APPLICATION_ID = 0x454D4244
STORE_VERSION = 1


def encode(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def open_store(path: Path):
    with closing(sqlite3.connect(path, timeout=15)) as connection:
        yield ComparisonStore(connection)


class ComparisonStore:
    def __init__(self, connection: sqlite3.Connection):
        self.db = connection
        self.db.execute("PRAGMA foreign_keys = ON")
        app_id = self.db.execute("PRAGMA application_id").fetchone()[0]
        if app_id == 0:
            self._initialize()
        self._verify_schema()

    def _verify_schema(self):
        app_id = self.db.execute("PRAGMA application_id").fetchone()[0]
        version = self.db.execute("PRAGMA user_version").fetchone()[0]
        if (app_id, version) != (APPLICATION_ID, STORE_VERSION):
            raise ValueError("Expected a version 1 embedding comparison database")

    def _initialize(self):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.db.execute("PRAGMA application_id").fetchone()[0] != 0:
                return
            if self.db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                raise ValueError("The SQLite database already contains unrelated data")
            self.db.execute("CREATE TABLE batches (id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
            self.db.execute("""
                CREATE TABLE baselines (
                    version TEXT PRIMARY KEY,
                    reference_id TEXT NOT NULL REFERENCES batches(id),
                    algorithm TEXT NOT NULL,
                    payload TEXT NOT NULL
                )
            """)
            self.db.execute("""
                CREATE TABLE runs (
                    id INTEGER PRIMARY KEY,
                    batch_id TEXT NOT NULL REFERENCES batches(id),
                    baseline_version TEXT NOT NULL REFERENCES baselines(version),
                    algorithm TEXT NOT NULL,
                    options TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    UNIQUE(batch_id, baseline_version, algorithm, options)
                )
            """)
            self.db.execute(f"PRAGMA application_id = {APPLICATION_ID}")
            self.db.execute(f"PRAGMA user_version = {STORE_VERSION}")

    def import_batch(self, batch: Batch) -> str:
        payload = encode(batch.to_payload())
        with self.db:
            self.db.execute("INSERT INTO batches VALUES (?, ?) ON CONFLICT(id) DO NOTHING", (batch.batch_id, payload))
            saved = self.db.execute("SELECT payload FROM batches WHERE id = ?", (batch.batch_id,)).fetchone()[0]
            if saved != payload:
                raise ValueError(f"Batch {batch.batch_id} already exists with different data")
        return batch.batch_id

    def _get_batch(self, batch_id: str) -> Batch:
        label(batch_id, "batchId")
        saved = self.db.execute("SELECT payload FROM batches WHERE id = ?", (batch_id,)).fetchone()
        if saved is None:
            raise ValueError(f"Unknown batch {batch_id}")
        return Batch.from_payload(json.loads(saved[0]))

    def create_baseline(self, version: str, batch_id: str, seed: int = DEFAULT_SEED) -> Baseline:
        label(version, "baselineVersion")
        integer(seed, "seed", 0, MAX_SEED)
        saved = self._find_baseline(version)
        if saved is None:
            baseline = fit_baseline(self._get_batch(batch_id), version, seed)
            with self.db:
                self.db.execute(
                    "INSERT INTO baselines VALUES (?, ?, ?, ?) ON CONFLICT(version) DO NOTHING",
                    (version, batch_id, ALGORITHM_VERSION, encode(asdict(baseline))),
                )
                saved = self._find_baseline(version)
        if saved.batch_id != batch_id or saved.seed != seed:
            raise ValueError(f"Baseline {version} already exists with a different reference or seed")
        return saved

    def _find_baseline(self, version: str) -> Baseline | None:
        saved = self.db.execute("SELECT algorithm, payload FROM baselines WHERE version = ?", (version,)).fetchone()
        if saved is None:
            return None
        if saved[0] != ALGORITHM_VERSION:
            raise ValueError(f"Baseline {version} requires algorithm {saved[0]}")
        return Baseline(**json.loads(saved[1]))

    def compare(
        self, version: str, batch_id: str, *, seed: int = DEFAULT_SEED,
        permutations: int = DEFAULT_PERMUTATIONS, top_k: int = DEFAULT_TOP_K,
    ) -> dict:
        label(version, "baselineVersion")
        label(batch_id, "batchId")
        options = comparison_options(seed, permutations, top_k)
        key = (batch_id, version, ALGORITHM_VERSION, encode(options))
        lookup = "SELECT payload FROM runs WHERE batch_id = ? AND baseline_version = ? AND algorithm = ? AND options = ?"
        saved = self.db.execute(lookup, key).fetchone()
        if saved is not None:
            return json.loads(saved[0])

        baseline = self._find_baseline(version)
        if baseline is None:
            raise ValueError(f"Unknown baseline {version}")
        report = compare_batches(
            baseline, self._get_batch(baseline.batch_id), self._get_batch(batch_id),
            seed=seed, permutations=permutations, top_k=top_k,
        )
        created_at = _now()
        with self.db:
            insert = self.db.execute(
                """INSERT INTO runs (batch_id, baseline_version, algorithm, options, created_at, payload)
                   VALUES (?, ?, ?, ?, ?, '') ON CONFLICT(batch_id, baseline_version, algorithm, options) DO NOTHING""",
                (*key, created_at),
            )
            if insert.rowcount == 0:
                return json.loads(self.db.execute(lookup, key).fetchone()[0])
            report.update(runId=f"run-{insert.lastrowid}", createdAt=created_at)
            self.db.execute("UPDATE runs SET payload = ? WHERE id = ?", (encode(report), insert.lastrowid))
        return report

    def get_run(self, run_id: str) -> dict:
        index = self._run_index(run_id)
        saved = self.db.execute("SELECT payload FROM runs WHERE id = ?", (index,)).fetchone()
        if saved is None:
            raise ValueError(f"Unknown run {run_id}")
        return json.loads(saved[0])

    @staticmethod
    def _run_index(run_id: str) -> int:
        label(run_id, "runId")
        prefix, _, suffix = run_id.partition("-")
        if prefix != "run" or not suffix.isascii() or not suffix.isdecimal() or suffix.startswith("0"):
            raise ValueError("Expected a run ID such as run-1")
        return integer(int(suffix), "runId", 1, 2**63 - 1)

    def history(self, limit: int = 50, before: str | None = None) -> list[dict]:
        integer(limit, "limit", 1, 100)
        where, params = ("WHERE id < ?", (self._run_index(before),)) if before is not None else ("", ())
        rows = self.db.execute(
            f"""SELECT id, batch_id, baseline_version, algorithm, created_at,
                        json_extract(payload, '$.distribution.decision'),
                        json_extract(payload, '$.distribution.pValue')
                 FROM runs {where} ORDER BY id DESC LIMIT ?""",
            (*params, limit),
        )
        return [
            {"runId": f"run-{index}", "batchId": batch, "baselineVersion": version,
             "algorithmVersion": algorithm, "createdAt": created_at,
             "decision": decision, "pValue": p_value}
            for index, batch, version, algorithm, created_at, decision, p_value in rows
        ]

    def catalog(self) -> dict:
        batches = self.db.execute("""
            SELECT id, json_extract(payload, '$.embeddingSpace'), json_extract(payload, '$.dimensions')
            FROM batches ORDER BY rowid DESC LIMIT 100
        """)
        baselines = self.db.execute("SELECT version, reference_id FROM baselines ORDER BY rowid DESC LIMIT 100")
        return {
            "batches": [{"batchId": batch, "embeddingSpace": space, "dimensions": dims} for batch, space, dims in batches],
            "baselines": [{"baselineVersion": version, "referenceBatchId": ref} for version, ref in baselines],
        }
