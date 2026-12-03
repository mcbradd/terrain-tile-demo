import json

from tilepipe import cli


def checks(monkeypatch, *, native="PASS", package="PASS"):
    monkeypatch.setattr(cli, "pf01", lambda: (native, "native binary fixture"))
    monkeypatch.setattr(cli, "pf02", lambda root: (native, "native export fixture"))
    monkeypatch.setattr(cli, "pf03", lambda: ("PASS", "Node fixture"))
    monkeypatch.setattr(cli, "pf04", lambda root, native=True: (package, "native GLB" if native else "committed GLB"))
    monkeypatch.setattr(cli, "pf05", lambda: ("PASS", "Python fixture"))
    monkeypatch.setattr(cli, "pf06", lambda root: ("PASS", "Disk fixture"))
    monkeypatch.setattr(cli, "pf07", lambda: ("PASS", "Media fixture"))


def test_explicit_core_scope_does_not_claim_native_checks_passed(tmp_path, monkeypatch):
    checks(monkeypatch, native="FAIL")
    assert cli.preflight(tmp_path, scope="core") == cli.EXIT_OK
    result = json.loads((tmp_path / "build/preflight.json").read_text())
    assert result["scope"] == "core"
    assert [row["status"] for row in result["checks"][:2]] == ["SKIP", "SKIP"]
    assert result["checks"][3]["detail"] == "committed GLB"


def test_default_full_scope_still_rejects_missing_native_tool(tmp_path, monkeypatch):
    checks(monkeypatch, native="FAIL")
    assert cli.preflight(tmp_path) == cli.EXIT_ENV
    result = json.loads((tmp_path / "build/preflight.json").read_text())
    assert result["scope"] == "full" and result["checks"][0]["status"] == "FAIL"


def test_core_scope_still_requires_the_actual_package_export_gate(tmp_path, monkeypatch):
    checks(monkeypatch, package="FAIL")
    assert cli.preflight(tmp_path, scope="core") == cli.EXIT_ENV
