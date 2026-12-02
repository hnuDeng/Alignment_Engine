import asyncio
import logging
import sqlite3

from websockets.exceptions import ConnectionClosed

from .batch import SCHEMA_VERSION, integer, read_json
from .store import encode, open_store

logger = logging.getLogger(__name__)


def _dispatch(store, kind: str, payload: dict):
    if kind == "comparison_catalog" and not payload:
        return [("comparison_catalog", store.catalog())]
    if kind == "comparison_history" and payload.keys() <= {"limit", "before"}:
        return [("comparison_history", {"runs": store.history(**payload)})]
    if kind == "comparison_get" and payload.keys() == {"runId"}:
        return _report_messages(store.get_run(payload["runId"]))
    if kind == "comparison_run" and {"batchId", "baselineVersion"} <= payload.keys() <= {
        "batchId", "baselineVersion", "seed", "permutations", "topK",
    }:
        options = {key: payload[key] for key in ("seed", "permutations") if key in payload}
        if "topK" in payload:
            options["top_k"] = payload["topK"]
        report = store.compare(payload["baselineVersion"], payload["batchId"], **options)
        return [*_report_messages(report), ("comparison_history", {"runs": store.history()})]
    raise ValueError("Unsupported comparison command or invalid payload fields")


def _report_messages(report: dict):
    projection = report["projection"]
    return [
        ("comparison_report", {key: value for key, value in report.items() if key != "projection"}),
        ("comparison_projection", {**projection, "runId": report["runId"]}),
    ]


def _initial_messages(store):
    history = store.history()
    messages = [("comparison_catalog", store.catalog()), ("comparison_history", {"runs": history})]
    if history:
        messages.extend(_report_messages(store.get_run(history[0]["runId"])))
    return messages


async def comparison_handler(websocket, database):
    seq = 0

    async def send(kind: str, payload=None):
        nonlocal seq
        seq += 1
        await websocket.send(encode({"type": kind, "seq": seq, "schemaVersion": SCHEMA_VERSION, "payload": payload}))

    def with_store(operation, *args):
        with open_store(database) as store:
            return operation(store, *args)

    try:
        try:
            for kind, payload in await asyncio.to_thread(with_store, _initial_messages):
                await send(kind, payload)
        except (sqlite3.Error, ValueError, OSError):
            logger.exception("Could not read diagnostics database")
            await send("error", {"message": "Could not read diagnostics database"})
            return

        async for message in websocket:
            try:
                if not isinstance(message, str) or len(message) > 8192:
                    raise ValueError("Expected a text message of at most 8192 characters")
                data = read_json(message)
                if not isinstance(data, dict) or not isinstance(data.get("type"), str):
                    raise ValueError("Expected an object with a type")
                if data["type"].lower() == "heartbeat":
                    await send("heartbeat")
                    continue
                integer(data.get("schemaVersion"), "schemaVersion", SCHEMA_VERSION, SCHEMA_VERSION)
                if data.keys() != {"type", "schemaVersion", "payload"} or not isinstance(data["payload"], dict):
                    raise ValueError("Expected type, schemaVersion and an object payload")
                for kind, payload in await asyncio.to_thread(with_store, _dispatch, data["type"], data["payload"]):
                    await send(kind, payload)
            except ValueError as exc:
                await send("error", {"message": str(exc)})
            except (sqlite3.Error, OSError):
                logger.exception("Comparison store operation failed")
                await send("error", {"message": "Comparison store operation failed"})
    except ConnectionClosed:
        logger.info("Comparison client disconnected")
