"""X6: tools/capture/capture.mjs passes --aoi through every URL it opens.

The audit found `--aoi st_helens_01` writing bench.json under build/st_helens_01/ from a run that measured the default
AOI, so `validate` then failed. The script now builds every viewer URL with `withAoi`, and these checks fail on the
old `page.goto(base + query)`.
"""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CAPTURE = ROOT / "tools" / "capture"
SCRIPT = (CAPTURE / "capture.mjs").read_text(encoding="utf-8")


def test_capture_script_opens_pages_only_through_with_aoi():
    gotos = re.findall(r"\.goto\(([^;]*)\);", SCRIPT)
    assert gotos, "capture.mjs opens no page"
    assert all(g.startswith("withAoi(") and g.endswith(", aoi)") for g in gotos), gotos
    assert "import { withAoi } from './url.mjs'" in SCRIPT


@pytest.mark.skipif(not shutil.which("node"), reason="node not found")
def test_with_aoi_adds_the_aoi_to_every_query_the_script_uses():
    queries = set(re.findall(r"'(\?[^']*)'", SCRIPT))
    assert {"?bench=1", "?tour=0&profile=workstation", "?tour=0&profile=mobile_ar"} <= queries, queries
    probe = ("import { withAoi } from './tools/capture/url.mjs';"
             f"console.log(JSON.stringify({json.dumps(sorted(queries))}.map((q) => withAoi('http://127.0.0.1:1/', q, 'st_helens_01'))));")
    r = subprocess.run(["node", "--input-type=module", "-e", probe], cwd=ROOT, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    urls = json.loads(r.stdout)
    assert len(urls) == len(queries)
    for q, u in zip(sorted(queries), urls):
        assert u.startswith("http://127.0.0.1:1/?") and "aoi=st_helens_01" in u.split("?", 1)[1].split("&"), u
        for part in q[1:].split("&"):
            assert part in u.split("?", 1)[1].split("&"), (q, u)


@pytest.mark.skipif(not shutil.which("node"), reason="node not found")
def test_with_aoi_replaces_an_aoi_already_in_the_query():
    probe = ("import { withAoi } from './tools/capture/url.mjs';"
             "console.log(withAoi('http://h/', '?aoi=other&bench=1', 'st_helens_01'));")
    r = subprocess.run(["node", "--input-type=module", "-e", probe], cwd=ROOT, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "http://h/?aoi=st_helens_01&bench=1"


@pytest.mark.skipif(not shutil.which("node"), reason="node not found")
def test_missing_profiles_names_every_tile_profile_the_bench_did_not_measure():
    """X7: a bench from a stale site/ measured two of three profiles; capture.mjs must refuse to save it."""
    probe = ("import { missingProfiles } from './tools/capture/benchcheck.mjs';"
             "const tile = { profiles: { workstation: {}, mobile_ar: {}, integrated_laptop: {} } };"
             "console.log(JSON.stringify([missingProfiles({ profiles: { workstation: {}, mobile_ar: {} } }, tile),"
             "missingProfiles({ profiles: { workstation: {}, mobile_ar: {}, integrated_laptop: {} } }, tile),"
             "missingProfiles({}, tile)]));")
    r = subprocess.run(["node", "--input-type=module", "-e", probe], cwd=ROOT, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout) == [["integrated_laptop"], [], ["workstation", "mobile_ar", "integrated_laptop"]]


def test_capture_checks_the_profiles_before_it_writes_bench_json():
    body = SCRIPT[SCRIPT.index("async function bench("):]
    body = body[:body.index("\n}\n")]
    assert "import { missingProfiles } from './benchcheck.mjs'" in SCRIPT
    check, write = body.find("missingProfiles(r, tile)"), body.find("writeFileSync(dest.bench")
    assert 0 <= check < write, "capture.mjs must refuse a bench that misses a profile before it saves anything"
    assert "throw new Error" in body[check:write]
