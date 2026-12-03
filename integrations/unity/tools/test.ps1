param(
    [Parameter(Mandatory = $true)][string] $UnityExe,
    [Parameter(Mandatory = $true)][string] $Out
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'project-identity.ps1')
$terrainProject = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$terrainIdentity = Get-TerrainUnityProjectIdentity $terrainProject
$terrainLockHash = (Get-FileHash -LiteralPath (Join-Path $terrainProject 'Packages/packages-lock.json')).Hash.ToLowerInvariant()
$terrainOutput = [IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force -Path $terrainOutput | Out-Null
$terrainLog = Join-Path $terrainOutput 'test-editor.log'
$terrainXml = Join-Path $terrainOutput 'editmode.xml'
if (Test-Path -LiteralPath $terrainXml) { throw "Use a fresh test result directory: $terrainOutput" }
$terrainArguments = @(
    '-batchmode', '-nographics', '-projectPath', ('"' + $terrainProject + '"'),
    '-runTests', '-testPlatform', 'EditMode', '-testResults', ('"' + $terrainXml + '"'),
    '-logFile', ('"' + $terrainLog + '"')
)
$terrainProcess = Start-Process -FilePath $UnityExe -ArgumentList $terrainArguments -WindowStyle Hidden -Wait -PassThru
if ($terrainProcess.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $terrainXml)) {
    Get-Content -LiteralPath $terrainLog -Tail 30 -ErrorAction SilentlyContinue
    throw "Unity tests exited $($terrainProcess.ExitCode) or did not produce XML"
}
$terrainResult = ([xml](Get-Content -Raw -LiteralPath $terrainXml)).'test-run'
if ($terrainResult.result -ne 'Passed' -or [int]$terrainResult.passed -lt 1) { throw 'Unity EditMode result is not a pass' }
if ((Get-TerrainUnityProjectIdentity $terrainProject).sha256 -cne $terrainIdentity.sha256 -or
    (Get-FileHash -LiteralPath (Join-Path $terrainProject 'Packages/packages-lock.json')).Hash.ToLowerInvariant() -cne $terrainLockHash) {
    throw 'Unity project inputs changed during the test run'
}
[ordered]@{
    editor = '6000.3.9f1'
    kind = 'locally licensed Unity EditMode'
    passed = [int]$terrainResult.passed
    failed = [int]$terrainResult.failed
    skipped = [int]$terrainResult.skipped
    package_lock_sha256 = $terrainLockHash
    project_source_sha256 = $terrainIdentity.sha256
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $terrainOutput 'editmode-evidence.json') -Encoding utf8
"Unity EditMode: $($terrainResult.passed) passed, $($terrainResult.failed) failed"
