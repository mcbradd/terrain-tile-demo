"""Reject missing core results and undeclared hosted-CI skips."""
import argparse
from pathlib import Path
import xml.etree.ElementTree as ET

BLENDER_MODULES = {"tests.test_blender", "tests.test_blender_import_tile", "tests.test_offline_asset_export", "tests.test_presubmit"}
BLENDER_CASES = {("tests.test_rules_core", "test_rule_OFF_01_fail_blender_subprocess"),
                 ("tests.test_scatter", "test_blender_import_scatter_operator")}


def check_results(path: Path) -> dict:
    cases = list(ET.parse(path).getroot().iter("testcase"))
    if not cases:
        raise ValueError("Core result contains no test cases")
    skips = []
    for case in cases:
        if case.find("failure") is not None or case.find("error") is not None:
            raise ValueError("Core test suite failed")
        skipped = case.find("skipped")
        if skipped is None:
            continue
        module, name = case.get("classname", ""), case.get("name", "").split("[")[0]
        reason = skipped.get("message", "")
        permitted = ((module in BLENDER_MODULES or (module, name) in BLENDER_CASES)
                     and "blender" in reason.lower())
        permitted |= (module == "tests.test_site" and name == "test_bench_writes_valid_bench_json"
                      and "TILEPIPE_RUN_MEASUREMENTS=1" in reason)
        if not permitted:
            raise ValueError(f"Undeclared core test skip: {module}.{name}: {reason}")
        skips.append({"module": module, "name": name, "reason": reason})
    return {"schema": 1, "status": "pass", "cases": len(cases), "declared_skips": skips}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("junit", type=Path)
    args = parser.parse_args()
    print(check_results(args.junit))
