param(
    [Parameter(Mandatory = $true)][string] $UnityExe,
    [Parameter(Mandatory = $true)][string] $InputManifest,
    [Parameter(Mandatory = $true)][string] $Out,
    [string] $ExpectedInputSha,
    [string] $ExpectedLockSha,
    [switch] $VerifyOnly,
    [switch] $StripParityFixture
)
$ErrorActionPreference = 'Stop'
if ($VerifyOnly -and $StripParityFixture) { throw 'The stripped variant fixture requires a Web build' }
. (Join-Path $PSScriptRoot 'project-identity.ps1')
$terrainProject = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$terrainInputFile = (Resolve-Path -LiteralPath $InputManifest).Path
$terrainInputRoot = Split-Path $terrainInputFile
$terrainHash = (Get-FileHash -LiteralPath $terrainInputFile -Algorithm SHA256).Hash.ToLowerInvariant()
if ($ExpectedInputSha -and $ExpectedInputSha -cne $terrainHash) { throw 'Staged input manifest digest mismatch' }
$terrainLockFile = Join-Path $terrainProject 'Packages/packages-lock.json'
$terrainLockHash = (Get-FileHash -LiteralPath $terrainLockFile -Algorithm SHA256).Hash.ToLowerInvariant()
if ($ExpectedLockSha -and $ExpectedLockSha -cne $terrainLockHash) { throw 'Unity package lock digest mismatch' }
$terrainIdentity = Get-TerrainUnityProjectIdentity $terrainProject
$terrainOutput = [IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force -Path $terrainOutput | Out-Null
$terrainLog = Join-Path $terrainOutput 'editor.log'
$terrainEvidence = Join-Path $terrainOutput 'editor-evidence.json'
$terrainMethod = if ($VerifyOnly) { 'VerifyPortable' } else { 'BuildWeb' }
if (Test-Path -LiteralPath $terrainEvidence) { throw "Use a fresh evidence output directory: $terrainOutput" }
$terrainArguments = @(
    '-batchmode', '-nographics', '-projectPath', ('"' + $terrainProject + '"'), '-buildTarget', 'WebGL',
    '-executeMethod', ('TerrainCompanion.Editor.TerrainCompanionBuild.' + $terrainMethod),
    '-terrainInput', ('"' + $terrainInputRoot + '"'), '-terrainInputSha', $terrainHash,
    '-terrainOutput', ('"' + (Join-Path $terrainOutput 'web') + '"'),
    '-terrainEvidence', ('"' + $terrainEvidence + '"'), '-logFile', ('"' + $terrainLog + '"')
)
if ($StripParityFixture) { $terrainArguments += '-terrainStripParity' }
$terrainProcess = Start-Process -FilePath $UnityExe -ArgumentList $terrainArguments -WindowStyle Hidden -Wait -PassThru
if ($terrainProcess.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $terrainEvidence)) {
    Get-Content -LiteralPath $terrainLog -Tail 30 -ErrorAction SilentlyContinue
    throw "Unity exited $($terrainProcess.ExitCode) or did not produce its expected receipt"
}
$terrainReceipt = Get-Content -LiteralPath $terrainEvidence -Raw | ConvertFrom-Json
if ($terrainReceipt.package_lock_sha256 -cne $terrainLockHash -or
    (Get-FileHash -LiteralPath $terrainLockFile -Algorithm SHA256).Hash.ToLowerInvariant() -cne $terrainLockHash) {
    throw 'Unity rewrote the pinned package lock during the run'
}
if ($terrainReceipt.input_manifest_sha256 -cne $terrainHash -or
    (Get-FileHash -LiteralPath $terrainInputFile -Algorithm SHA256).Hash.ToLowerInvariant() -cne $terrainHash) {
    throw 'Unity used stale portable input'
}
if ((Get-TerrainUnityProjectIdentity $terrainProject).sha256 -cne $terrainIdentity.sha256) {
    throw 'Unity project source changed during the run'
}
$terrainReceipt | Add-Member -NotePropertyName project_source -NotePropertyValue $terrainIdentity
$terrainReceipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $terrainEvidence -Encoding utf8
Get-Content -LiteralPath $terrainEvidence -Raw
