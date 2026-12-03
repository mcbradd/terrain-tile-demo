param([Parameter(Mandatory=$true)][string]$Out)
$ErrorActionPreference = 'Stop'
# Fixed Gyan release, linked by https://ffmpeg.org/download.html.
# Archive digest verified against the publisher's GitHub release asset metadata.
$version = '9.1'
$digest = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd'
$url = 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip'
if (Test-Path -LiteralPath $Out) { throw 'FFmpeg destination must be a new directory' }
$destination = [IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Path $destination | Out-Null
$archive = Join-Path $destination 'ffmpeg.zip'
Invoke-WebRequest -Uri $url -OutFile $archive
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $digest) {
    throw 'FFmpeg archive checksum differs from the pinned release'
}
Expand-Archive -LiteralPath $archive -DestinationPath $destination
$bin = Join-Path $destination "ffmpeg-$version-essentials_build/bin"
foreach ($tool in @('ffmpeg', 'ffprobe')) {
    $executable = Join-Path $bin "$tool.exe"
    $identity = & $executable -version
    if ($LASTEXITCODE -ne 0 -or $identity[0] -notmatch "^$tool version $([regex]::Escape($version))-essentials_build-www\.gyan\.dev") {
        throw "Unexpected $tool executable identity"
    }
    Write-Output $identity[0]
}
$env:PATH = "$bin;$env:PATH"
if ($env:GITHUB_PATH) { Add-Content -LiteralPath $env:GITHUB_PATH -Value $bin -Encoding utf8 }
