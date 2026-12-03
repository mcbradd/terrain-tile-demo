param(
    [Parameter(Mandatory)]
    [string]$Out
)

$ErrorActionPreference = 'Stop'
$firefoxVersion = '161.0.1'
$sha512 = '5FE75133890859AA83E96CD1415604A745A449C4BE82DD1C9DA1BBD322C682D56649B02F1911350426C179BC272AF384E1CA9BF61C3C6F91677E601BA32303F5'
$extractor = Join-Path $env:ProgramFiles '7-Zip/7z.exe'
if (-not (Test-Path -LiteralPath $extractor -PathType Leaf)) {
    throw 'The Windows runner needs 7-Zip to extract the signed Mozilla installer.'
}
$target = [System.IO.Path]::GetFullPath($Out)
if (Test-Path -LiteralPath $target) { throw 'Choose a new Firefox provisioning directory.' }
New-Item -ItemType Directory -Path $target -Force | Out-Null
$archive = Join-Path $target "Firefox Setup $firefoxVersion.exe"
$uri = "https://archive.mozilla.org/pub/firefox/releases/$firefoxVersion/win64/en-US/Firefox%20Setup%20$firefoxVersion.exe"
Invoke-WebRequest $uri -OutFile $archive
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash -cne $sha512) {
    throw 'Mozilla Firefox archive does not match the pinned SHA-512.'
}
$signature = Get-AuthenticodeSignature -LiteralPath $archive
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|, )CN=Mozilla Corporation(?:,|$)') {
    throw 'Mozilla Firefox archive must have a valid Mozilla Authenticode signature.'
}
& $extractor x $archive "-o$target" -y | Out-Null
if ($LASTEXITCODE -gt 1) { throw 'Mozilla Firefox extraction failed.' }
$binary = Join-Path $target 'core/firefox.exe'
if ((Get-Item -LiteralPath $binary).VersionInfo.ProductVersion -cne $firefoxVersion) {
    throw 'Extracted executable version differs from the accepted stable release.'
}
$binary
