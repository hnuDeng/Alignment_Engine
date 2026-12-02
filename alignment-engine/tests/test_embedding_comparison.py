import asyncio
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import json
import sqlite3

import numpy as np
import pytest

from embedding_comparison.batch import Batch
from embedding_comparison.diagnostics import fit_baseline, compare_batches
from embedding_comparison.store import ComparisonStore


def batch(batch_id, values, space="fixture-space"):
    values = np.asarray(values)
    return Batch.from_payload({
        "schemaVersion": 1,
        "batchId": batch_id,
        "source": "test fixture",
        "dataNature": "synthetic",
        "embeddingSpace": space,
        "dimensions": values.shape[1],
        "samples": [
            {"sampleId": f"sample-{index}", "embedding": row.tolist()}
            for index, row in enumerate(values)
        ],
    })


def distribution():
    return np.random.default_rng(17).normal(size=(240, 3))


@pytest.mark.parametrize("invalid", [float("nan"), float("inf"), True, "3"])
def test_numeric_validation(invalid):
    payload = batch("test", [[0, 1]]).to_payload()
    payload["samples"][0]["embedding"][0] = invalid
    with pytest.raises(ValueError):
        Batch.from_payload(payload)


def test_bad_shape_duplicate_and_cross_space():
    payload = batch("test", [[0, 1], [1, 2]]).to_payload()
    payload["samples"][1]["sampleId"] = payload["samples"][0]["sampleId"]
    with pytest.raises(ValueError, match="Duplicate"):
        Batch.from_payload(payload)
    payload["samples"][1]["sampleId"] = "other"
    payload["samples"][1]["embedding"] = [1]
    with pytest.raises(ValueError, match="dimensions"):
        Batch.from_payload(payload)
    reference = batch("reference", distribution())
    with pytest.raises(ValueError, match="embedding space"):
        compare_batches(fit_baseline(reference, "v1"), reference, batch("current", distribution(), "other"))
    with pytest.raises(ValueError, match="dimensions"):
        compare_batches(fit_baseline(reference, "v1"), reference, batch("current", [[1, 2]]))


def test_equal_distributions_location_scale_and_fixed_projection():
    reference = batch("reference", distribution())
    baseline = fit_baseline(reference, "v1", seed=19)
    groups = [set(baseline.split[name]) for name in ("fit", "calibration", "reference")]
    assert sum(map(len, groups)) == len(set.union(*groups)) == len(reference.sample_ids)
    retained = reference.matrix[baseline.split["reference"], :]
    equal = compare_batches(baseline, reference, batch("equal", retained), seed=11)
    assert equal["distribution"]["mmdSquared"] == pytest.approx(0.0, abs=1e-12)
    assert equal["distribution"]["pValue"] == 1
    shifted_batch = batch("shifted", retained + 3)
    shifted = compare_batches(baseline, reference, shifted_batch, seed=11)
    stretched = compare_batches(baseline, reference, batch("stretched", retained * 4), seed=11)
    assert shifted["distribution"]["decision"] == stretched["distribution"]["decision"] == "significant"
    assert shifted["distribution"]["permutations"] == 199
    assert shifted["distribution"]["pValue"] == (1 + shifted["distribution"]["exceedances"]) / 200
    assert shifted["featureEffects"][0]["wasserstein"] > 2
    assert shifted["distribution"] == compare_batches(baseline, reference, shifted_batch, seed=11)["distribution"]
    reference_projection = lambda report: [p for p in report["projection"]["points"] if p["role"] == "reference"]
    assert reference_projection(equal) == reference_projection(shifted)


def test_mixture_change_and_sparse_outliers_are_distinct():
    rng = np.random.default_rng(62)
    mixed = np.concatenate([rng.normal(-3, .25, (120, 1)), rng.normal(3, .25, (120, 1))])
    reference = batch("mixed", mixed)
    baseline = fit_baseline(reference, "v1")
    uneven = np.concatenate([rng.normal(-3, .25, (216, 1)), rng.normal(3, .25, (24, 1))])
    assert compare_batches(baseline, reference, batch("uneven", uneven))["distribution"]["decision"] == "significant"

    reference = batch("reference", distribution())
    baseline = fit_baseline(reference, "v1")
    typical = np.zeros((40, 3))
    quiet = compare_batches(baseline, reference, batch("quiet", typical), top_k=3)
    assert quiet["pointDiagnostics"]["thresholdMatchCount"] == 0
    assert len(quiet["pointDiagnostics"]["topK"]) == 3
    usual = reference.matrix[baseline.split["reference"], :].copy()
    usual[0, :] = 30
    sparse = compare_batches(baseline, reference, batch("sparse", usual))
    assert sparse["distribution"]["decision"] == "not_significant"
    assert sparse["pointDiagnostics"]["thresholdMatches"][0]["sampleId"] == "sample-0"
    assert sparse["pointDiagnostics"]["thresholdMatches"][0]["batchId"] == "sparse"


def test_constant_low_rank_small_and_bounded():
    reference = batch("reference", np.ones((50, 2)))
    baseline = fit_baseline(reference, "v1")
    report = compare_batches(baseline, reference, batch("single", [[1, 1]]))
    assert report["distribution"]["decision"] == "unavailable"
    assert report["distribution"]["pValue"] is None
    assert report["pointDiagnostics"]["thresholdMatchCount"] is None
    assert report["projection"]["method"] == "PCA"
    assert report["projection"]["rank"] == 0
    assert all(point["y"] == 0 for point in report["projection"]["points"])
    reference = batch("reference", np.tile(np.arange(1500).reshape(-1, 1), (1, 3)))
    baseline = fit_baseline(reference, "v1")
    assert baseline.rank == 1
    report = compare_batches(baseline, reference, batch("current", np.ones((550, 3))), permutations=9)
    assert report["distribution"]["decision"] == "unavailable"
    assert "permutations" in report["distribution"]["reason"]
    assert report["distribution"]["sampling"]["current"] == {"available": 550, "used": 256}
    assert report["distribution"]["sampling"]["reference"] == {"available": 300, "used": 256}
    assert all(point["y"] == 0 for point in report["projection"]["points"])


@pytest.mark.parametrize("file_format", ["json", "jsonl", "csv"])
def test_batch_formats(file_format):
    import io
    from embedding_comparison.batch import read_batch

    expected = batch("roundtrip", [[1, 2], [3, 4]]).to_payload()
    samples = expected["samples"]
    header = {key: value for key, value in expected.items() if key != "samples"}
    if file_format == "json":
        source = json.dumps(expected)
    elif file_format == "jsonl":
        source = "\n".join(json.dumps(row) for row in [header, *samples])
    else:
        import csv
        stream = io.StringIO()
        writer = csv.DictWriter(stream, fieldnames=[*header, "sampleId", "embedding"])
        writer.writeheader()
        for sample in samples:
            writer.writerow({**header, **sample, "embedding": json.dumps(sample["embedding"])})
        source = stream.getvalue()
    assert read_batch(io.StringIO(source), file_format).to_payload() == expected


def test_persistence_idempotency_and_run_history():
    with sqlite3.connect(":memory:") as db:
        store = ComparisonStore(db)
        reference = batch("reference", distribution())
        current = batch("current", distribution() + 2)
        store.import_batch(reference)
        store.import_batch(current)
        assert store.import_batch(current) == "current"
        with pytest.raises(ValueError, match="already exists"):
            store.import_batch(batch("current", distribution() + 3))
        store.create_baseline("v1", "reference", seed=9)
        result = store.compare("v1", "current")
        reopened = ComparisonStore(db)
        assert reopened.compare("v1", "current") == result
        assert reopened.get_run(result["runId"]) == result
        assert [record["runId"] for record in reopened.history()] == [result["runId"]]
        assert {point["batchId"] for point in result["projection"]["points"]} == {"current", "reference"}


def test_concurrent_comparison_and_reopen(tmp_path):
    from embedding_comparison.store import open_store

    database = tmp_path / "diagnostics.sqlite"
    with open_store(database) as store:
        store.import_batch(batch("reference", distribution()))
        store.import_batch(batch("current", distribution() + 3))
        store.create_baseline("v1", "reference")

    def compare(_):
        with open_store(database) as store:
            return store.compare("v1", "current")

    with ThreadPoolExecutor(max_workers=4) as workers:
        runs = list(workers.map(compare, range(4)))
    assert runs == [runs[0]] * 4
    with open_store(database) as store:
        assert [record["runId"] for record in store.history()] == ["run-1"]
        assert store.history(before="run-1") == []


def test_demo_fixtures_and_unrelated_sqlite():
    from embedding_comparison.demo import seed_demo

    with sqlite3.connect(":memory:") as db:
        store = ComparisonStore(db)
        results = seed_demo(store)
        assert results == seed_demo(store)
        assert [run["distribution"]["decision"] for run in results] == [
            "not_significant", "not_significant", "significant", "significant",
        ]
        assert all(run["dataNature"] == "synthetic" for run in results)
    with sqlite3.connect(":memory:") as db:
        db.execute("CREATE TABLE other_data (note TEXT)")
        with pytest.raises(ValueError, match="unrelated data"):
            ComparisonStore(db)
        assert db.execute("SELECT * FROM other_data").fetchall() == []


def test_cli_sqlite_websocket_pipeline_and_reconnect(tmp_path, capsys):
    try:
        from websockets.asyncio.client import connect
        from websockets.asyncio.server import serve
    except ImportError:
        from websockets import connect
        from websockets.server import serve
    from websockets.exceptions import ConnectionClosed
    from embedding_comparison.__main__ import main
    from embedding_comparison.store import open_store
    from server import route_handler

    database = tmp_path / "diagnostics.sqlite"
    db_args = ["--database", str(database)]
    for name, values in [("reference", distribution()), ("current", distribution() + 3)]:
        source = tmp_path / f"{name}.json"
        source.write_text(json.dumps(batch(name, values).to_payload()), encoding="utf-8")
        assert main([*db_args, "import", str(source)]) == 0
    assert main([*db_args, "reference", "v1", "reference"]) == 0
    assert main([*db_args, "compare", "v1", "current"]) == 0
    initial_output = capsys.readouterr()
    assert '"runId": "run-1"' in initial_output.out
    exported = tmp_path / "comparison.json"
    assert main([*db_args, "export", "run-1", str(exported)]) == 0
    assert main([*db_args, "export", "run-1", str(exported)]) == 2
    assert json.loads(exported.read_text(encoding="utf-8"))["runId"] == "run-1"

    async def exchange():
        async with serve(partial(route_handler, comparison_database=database), "127.0.0.1", 0) as listener:
            port = listener.sockets[0].getsockname()[1]
            url = f"ws://127.0.0.1:{port}/comparison"
            async with connect(url, origin="http://127.0.0.1:8000") as ws:
                async def receive(kind):
                    msg = json.loads(await asyncio.wait_for(ws.recv(), 3))
                    assert msg["type"] == kind
                    assert msg["schemaVersion"] == 1
                    return msg["payload"]

                catalog = await receive("comparison_catalog")
                initial = await receive("comparison_history")
                assert catalog["baselines"] == [{"referenceBatchId": "reference", "baselineVersion": "v1"}]
                assert initial["runs"][0]["runId"] == "run-1"
                assert (await receive("comparison_report"))["runId"] == "run-1"
                assert (await receive("comparison_projection"))["method"] == "PCA"
                await ws.send(json.dumps({"type": "comparison_run", "schemaVersion": 2, "payload": {}}))
                assert "schemaVersion" in (await receive("error"))["message"]
                await ws.send(" " * 8193)
                assert "8192" in (await receive("error"))["message"]
                await ws.send(json.dumps({
                    "type": "comparison_run", "schemaVersion": 1,
                    "payload": {"batchId": "current", "baselineVersion": "v1", "permutations": 1000},
                }))
                assert "999" in (await receive("error"))["message"]
                await ws.send(json.dumps({
                    "type": "comparison_run",
                    "schemaVersion": 1,
                    "payload": {"batchId": "current", "baselineVersion": "v1", "permutations": 99},
                }))
                report = await receive("comparison_report")
                projection = await receive("comparison_projection")
                with open_store(database) as store:
                    assert store.get_run(report["runId"])["projection"]["points"] == projection["points"]
                assert (await receive("comparison_history"))["runs"][0]["runId"] == report["runId"]

            async with connect(url) as ws:
                await receive("comparison_catalog")
                assert (await receive("comparison_history"))["runs"][0]["runId"] == report["runId"]
                await receive("comparison_report")
                await receive("comparison_projection")
                await ws.send(json.dumps({
                    "type": "comparison_get", "schemaVersion": 1, "payload": {"runId": "run-1"},
                }))
                assert (await receive("comparison_report"))["runId"] == "run-1"
                await receive("comparison_projection")
            async with connect(url, origin="https://diagnostics.example") as ws:
                with pytest.raises(ConnectionClosed, match="loopback origin"):
                    await asyncio.wait_for(ws.recv(), 3)

    # Run locally without clearing the thread's default loop used by legacy tests.
    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(exchange())
    finally:
        loop.close()
