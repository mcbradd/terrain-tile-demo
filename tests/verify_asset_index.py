"""Run twenty correctness and latency checks on a 10,000-record synthetic catalog."""

import argparse
import json
from pathlib import Path
import platform
import statistics
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from tilepipe.asset_index import AssetIndex
from tilepipe.evidence import canonical_bytes
from tilepipe.asset_stage import digest_bytes

COUNT = 10_000


def identifier(n):
    return f"ent_fixture_index_{n:05d}"


def synthetic():
    return [{"id": identifier(n), "current": True, "title": f"Synthetic station {n}",
             "status": ("active", "broken", "deprecated")[n % 3], "tags": [f"sector-{n % 10}"],
             "compatibility": {"descriptor_schema": n % 2 + 1},
             "dependencies": [{"id": identifier(n - 100)}] if n >= 100 else []}
            for n in range(COUNT)]


def run():
    fixture = synthetic()
    before = time.perf_counter_ns()
    index = AssetIndex(fixture)
    index_ms = (time.perf_counter_ns() - before) / 1e6
    samples = []
    for n in range(10):
        # Independent expected sets use arithmetic progressions. They do not read
        # the index or filter the synthetic record collection.
        expected = [identifier(i) for i in range(n, COUNT, 10) if i % 3 == 0]
        before = time.perf_counter_ns()
        result = index.search("station", status="active", tag=f"sector-{n}", descriptor_schema=n % 2 + 1)
        elapsed = (time.perf_counter_ns() - before) / 1e6
        samples.append({"query": "search", "sector": n, "elapsed_ms": elapsed,
                        "expected_count": len(expected), "result_sha256": digest_bytes(canonical_bytes(result)),
                        "matches_expected": result == expected})
    for n in range(10):
        parent = n * 11
        expected = {"direct_uses": [{"type": "asset", "id": identifier(parent + 100)}],
                    "transitive_uses": [{"type": "asset", "id": identifier(i)} for i in range(parent + 200, COUNT, 100)]}
        before = time.perf_counter_ns()
        result = index.where_used(identifier(parent))
        elapsed = (time.perf_counter_ns() - before) / 1e6
        samples.append({"query": "where-used", "asset": identifier(parent), "elapsed_ms": elapsed,
                        "expected_count": sum(map(len, expected.values())),
                        "result_sha256": digest_bytes(canonical_bytes(result)), "matches_expected": result == expected})
    p95 = statistics.quantiles([sample["elapsed_ms"] for sample in samples], n=20, method="inclusive")[18]
    return {"schema": 1, "kind": "synthetic-asset-index", "records": COUNT, "python": platform.python_version(),
            "platform": platform.system(), "machine": platform.machine(), "index_build_ms": index_ms,
            "samples": samples, "p95_ms": p95, "limit_ms": 100,
            "status": "PASS" if p95 <= 100 and all(sample["matches_expected"] for sample in samples) else "FAIL"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--reference", required=True, help="public-safe hardware and OS description")
    args = parser.parse_args()
    result = {**run(), "reference": args.reference}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f'{result["status"]}: {len(result["samples"])} queries, p95 {result["p95_ms"]:.4f} ms')
    sys.exit(0 if result["status"] == "PASS" else 1)
