import argparse
import asyncio
import csv
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import sys
from threading import Thread

from .batch import load_batch
from .demo import seed_demo
from .diagnostics import DEFAULT_PERMUTATIONS, DEFAULT_SEED, DEFAULT_TOP_K
from .store import open_store


def _output(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2)


def _export(path: Path, report: dict):
    if path.exists() or path.is_symlink():
        raise FileExistsError(f"Export already exists: {path}")
    version = 1
    while True:
        suffix = "" if version == 1 else f"-v{version}"
        temp = path.with_name(f"{path.stem}.export-pending{suffix}{path.suffix}")
        try:
            target = temp.open("x", encoding="utf-8", newline="\n")
            break
        except FileExistsError:
            version += 1
    try:
        with target:
            target.write(_output(report) + "\n")
            target.flush()
            os.fsync(target.fileno())
        os.link(temp, path)
    finally:
        temp.unlink()


def _serve(database: Path, http_port: int, ws_port: int):
    from server import main as websocket_main

    with open_store(database) as store:
        store.history(1)
    handler = partial(SimpleHTTPRequestHandler, directory=str(Path(__file__).with_name("dashboard")))
    with ThreadingHTTPServer(("127.0.0.1", http_port), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        print(f"Dashboard http://127.0.0.1:{server.server_port}/?wsPort={ws_port}", flush=True)
        try:
            asyncio.run(websocket_main(comparison_database=database, port=ws_port, comparison_only=True))
        finally:
            server.shutdown()
            thread.join()


def _port(value: str):
    number = int(value)
    if not 1 <= number <= 65535:
        raise argparse.ArgumentTypeError("Expected a port from 1 through 65535")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run local embedding comparisons")
    parser.add_argument("--database", type=Path, default=Path("embedding-diagnostics.sqlite"))
    commands = parser.add_subparsers(dest="command", required=True)
    load = commands.add_parser("import", help="Validate and import one local batch")
    load.add_argument("file", type=Path)
    reference = commands.add_parser("reference", help="Create an immutable baseline")
    reference.add_argument("baseline")
    reference.add_argument("batch")
    reference.add_argument("--seed", type=int, default=DEFAULT_SEED)
    compare = commands.add_parser("compare", help="Persist a comparison")
    compare.add_argument("baseline")
    compare.add_argument("batch")
    compare.add_argument("--seed", type=int, default=DEFAULT_SEED)
    compare.add_argument("--permutations", type=int, default=DEFAULT_PERMUTATIONS)
    compare.add_argument("--top-k", type=int, default=DEFAULT_TOP_K)
    export = commands.add_parser("export", help="Export one run without replacing files")
    export.add_argument("run")
    export.add_argument("file", type=Path)
    commands.add_parser("history", help="List recent saved runs")
    commands.add_parser("demo", help="Seed synthetic batches and compare them")
    serve = commands.add_parser("serve", help="Open the local dashboard and WebSocket server")
    serve.add_argument("--http-port", type=_port, default=8000)
    serve.add_argument("--ws-port", type=_port, default=8765)
    args = parser.parse_args(argv)

    try:
        if args.command == "serve":
            _serve(args.database, args.http_port, args.ws_port)
            return 0
        with open_store(args.database) as store:
            if args.command == "import":
                result = {"batchId": store.import_batch(load_batch(args.file))}
            elif args.command == "reference":
                baseline = store.create_baseline(args.baseline, args.batch, args.seed)
                result = {
                    "baselineVersion": baseline.version, "referenceBatchId": baseline.batch_id, "seed": baseline.seed,
                    "splitCounts": {name: len(rows) for name, rows in baseline.split.items()},
                    "projectionRank": baseline.rank,
                }
            elif args.command == "compare":
                result = store.compare(args.baseline, args.batch, seed=args.seed, permutations=args.permutations, top_k=args.top_k)
                result = {key: result[key] for key in ("runId", "batchId", "baselineVersion", "distribution")}
            elif args.command == "export":
                _export(args.file, store.get_run(args.run))
                result = {"runId": args.run, "path": str(args.file)}
            elif args.command == "demo":
                result = [{"runId": run["runId"], "batchId": run["batchId"], "decision": run["distribution"]["decision"]}
                          for run in seed_demo(store)]
            else:
                result = store.history()
        print(_output(result))
    except (ValueError, OSError, sqlite3.Error, csv.Error) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
