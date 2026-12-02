import numpy as np

from .batch import Batch


def seed_demo(store):
    rng = np.random.default_rng(2026)
    reference = rng.normal(size=(320, 4))
    stable = rng.normal(size=(160, 4))
    sparse = stable.copy()
    sparse[0] = [20, 0, 0, 0]
    fixtures = {
        "demo-reference": reference,
        "demo-stable": stable,
        "demo-sparse-outlier": sparse,
        "demo-spread": stable * [3, 1, 2, 1],
        "demo-location-shift": stable + [2, 1, 0, 0],
    }
    for batch_id, values in fixtures.items():
        store.import_batch(Batch.from_payload({
            "schemaVersion": 1,
            "batchId": batch_id,
            "source": "Seeded local demo (NumPy)",
            "dataNature": "synthetic",
            "embeddingSpace": "demo-normal-v1",
            "dimensions": 4,
            "samples": [
                {"sampleId": f"sample-{index + 1}", "embedding": row.tolist()}
                for index, row in enumerate(values)
            ],
        }))
    store.create_baseline("demo-v1", "demo-reference")
    return [store.compare("demo-v1", batch_id) for batch_id in list(fixtures)[1:]]
