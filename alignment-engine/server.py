import asyncio
import argparse
from functools import partial
import json
import logging
from pathlib import Path
from urllib.parse import urlsplit
import uuid

from websockets.exceptions import ConnectionClosed

try:
    from websockets.asyncio.server import serve
except ImportError:  # pragma: no cover - legacy websockets < 13
    from websockets.server import serve

from core.analyzer import Analyzer
from core.extractor import Extractor
from core.schemas import DataSliceContext, DriftReport

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("websocket_server")


def report_payload(report: DriftReport, context: DataSliceContext) -> dict:
    return {
        "reportId": str(uuid.uuid4()),
        "timestamp": context.extraction_timestamp,
        "analysisMode": report.analysis_mode,
        "source": context.source,
        "samples": [
            {
                "sampleId": sample.image_id,
                "centroidDistance": sample.drift_score,
                "isolationScore": None,
                "severity": None,
                "reason": sample.reason,
            }
            for sample in report.drift_samples
        ],
        "stats": {
            "totalSamples": context.total_count,
            "meanDistance": report.mean_distance,
            "threshold": report.threshold,
            "driftCount": len(report.drift_samples),
        },
    }


async def pipeline_handler(websocket, offline=False):
    logger.info("Client connected.")
    seq = 0

    async def send(message_type, payload=None):
        nonlocal seq
        message = json.dumps({"type": message_type, "seq": seq + 1, "payload": payload}, allow_nan=False)
        seq += 1
        await websocket.send(message)

    try:
        await send("stream_start")
        try:
            extractor = Extractor(mock_sample_count=10)
            ctx = extractor._extract_mock() if offline else extractor.extract()
            analyzer = Analyzer()
            report = analyzer._analyze_numpy(ctx) if offline else analyzer.analyze(ctx)
            await send("drift_report", report_payload(report, ctx))
        except ConnectionClosed:
            raise
        except Exception:
            logger.exception("Pipeline failed")
            await send("error", {"message": "Pipeline failed"})
        await send("stream_end")

        async for message in websocket:
            try:
                data = json.loads(message)
                if not isinstance(data, dict) or not isinstance(data.get("type"), str):
                    raise ValueError("Expected an object with a type")
                if data["type"].lower() == "heartbeat":
                    await send("heartbeat")
                else:
                    await send("error", {"message": "Unsupported message type"})
            except (ValueError, TypeError):
                await send("error", {"message": "Invalid message"})
    except ConnectionClosed:
        logger.info("Client disconnected.")


async def route_handler(websocket, offline=False, comparison_database=None, comparison_only=False):
    request = getattr(websocket, "request", None)
    path = request.path if request is not None else getattr(websocket, "path", "/")
    if path == "/comparison":
        if comparison_database is None:
            await websocket.close(1008, "Comparison store is not configured")
            return
        headers = request.headers if request is not None else websocket.request_headers
        origins = headers.get_all("Origin")
        if origins and (len(origins) != 1 or not _is_loopback_origin(origins[0])):
            await websocket.close(1008, "Comparison connections require a loopback origin")
            return
        from embedding_comparison.protocol import comparison_handler

        await comparison_handler(websocket, comparison_database)
    elif comparison_only:
        await websocket.close(1008, "Use the /comparison endpoint")
    else:
        await pipeline_handler(websocket, offline=offline)


def _is_loopback_origin(origin):
    try:
        url = urlsplit(origin)
        return (
            url.scheme in {"http", "https"}
            and url.hostname in {"127.0.0.1", "localhost", "::1"}
            and url.username is None and url.password is None
            and not (url.path or url.query or url.fragment)
        )
    except ValueError:
        return False


async def main(offline=False, comparison_database=None, port=8765, comparison_only=False):
    handler = partial(route_handler, offline=offline, comparison_database=comparison_database, comparison_only=comparison_only)
    host = "127.0.0.1" if comparison_only else "localhost"
    async with serve(handler, host, port):
        logger.info("WebSocket server listening on ws://%s:%s", host, port)
        await asyncio.Future()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline", action="store_true", help="Use local mock samples and NumPy only")
    parser.add_argument("--comparison-database", type=Path, help="Enable the version 1 /comparison route")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    try:
        asyncio.run(main(offline=args.offline, comparison_database=args.comparison_database, port=args.port))
    except KeyboardInterrupt:
        logger.info("Server stopped.")
