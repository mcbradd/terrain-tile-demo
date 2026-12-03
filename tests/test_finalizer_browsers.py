from pathlib import Path
import os
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[1]
PROVISION = ROOT / "tools/browser/prepare_finalizer_browsers.ps1"
POWERSHELL = ["pwsh", "-NoProfile", "-NonInteractive", "-File"]


@pytest.mark.skipif(os.name != "nt", reason="Hosted browser provisioning uses Windows PowerShell and MSI")
def test_finalizer_browser_pins_reject_wrong_versions_and_installer_bytes(tmp_path):
    tests = tmp_path / "browser-guard.ps1"
    tests.write_text(
        r"""param([string]$Program, [string]$Scratch)
. $Program
function Reject([scriptblock]$Action, [string]$Expected) {
    try { & $Action } catch {
        if ($_.Exception.Message.Contains($Expected)) { return }
        throw
    }
    throw "Expected rejection: $Expected"
}
Assert-BrowserVersion 'Google Chrome' '158.0.8127.89' '158.0.8127.89'
Reject { Assert-BrowserVersion 'Google Chrome' '159.0.1.1' '158.0.8127.89' } 'differs from the pinned release'
if (!(Test-EdgeNeedsUpdate '158.0.4370.33' '158.0.4370.45')) { throw 'Expected the older hosted Edge image to need an update' }
if (Test-EdgeNeedsUpdate '158.0.4370.45' '158.0.4370.45') { throw 'The pinned release must skip installation' }
Reject { Test-EdgeNeedsUpdate '158.0.4370.46' '158.0.4370.45' } 'differs from the pinned release'
$assembly = Join-Path $Scratch 'fixture.msi'
[IO.File]::WriteAllBytes($assembly, [byte[]](1,2,3))
$hash = (Get-FileHash -LiteralPath $assembly -Algorithm SHA256).Hash
Assert-InstallerBytes $assembly 3 $hash
Reject { Assert-InstallerBytes $assembly 2 $hash } 'pinned byte length'
Reject { Assert-InstallerBytes $assembly 3 ('0' * 64) } 'pinned SHA-256'
Reject { Assert-Publisher $assembly 'Microsoft Corporation' } 'lacks a valid Microsoft Corporation Authenticode signature'
""",
        encoding="utf-8",
    )
    result = subprocess.run([*POWERSHELL, str(tests), str(PROVISION), str(tmp_path)],
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(os.name != "nt", reason="Hosted browser provisioning uses Windows PowerShell and MSI")
def test_finalizer_browser_provisioning_refuses_self_hosted_runner(tmp_path):
    env = {**os.environ, "GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "self-hosted",
           "RUNNER_OS": "Windows", "RUNNER_ARCH": "X64", "RUNNER_TEMP": str(tmp_path)}
    result = subprocess.run([*POWERSHELL, str(PROVISION)], env=env, capture_output=True, text=True, timeout=15)
    assert result.returncode != 0
    assert "requires a disposable GitHub-hosted" in result.stderr
    assert list(tmp_path.iterdir()) == []
