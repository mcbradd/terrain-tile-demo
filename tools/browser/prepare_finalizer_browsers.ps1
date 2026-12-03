$ErrorActionPreference = 'Stop'

function Assert-BrowserVersion([string]$Name, [string]$Actual, [string]$Expected) {
    if ($Actual -cne $Expected) {
        throw "$Name version $Actual differs from the pinned release $Expected."
    }
}

function Test-EdgeNeedsUpdate([string]$Actual, [string]$Expected) {
    if ($Actual -ceq $Expected) { return $false }
    if ($Actual -match '^\d+\.\d+\.\d+\.\d+$' -and [version]$Actual -lt [version]$Expected) { return $true }
    Assert-BrowserVersion 'Microsoft Edge' $Actual $Expected
}

function Assert-InstallerBytes([string]$Installer, [long]$ExpectedBytes, [string]$ExpectedSha256) {
    if ((Get-Item -LiteralPath $Installer).Length -ne $ExpectedBytes) {
        throw 'Microsoft Edge installer does not match the pinned byte length.'
    }
    if ((Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -ine $ExpectedSha256) {
        throw 'Microsoft Edge installer does not match the pinned SHA-256.'
    }
}

function Assert-Publisher([string]$Path, [string]$Publisher) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $subject = '(?:^|, )CN=' + [regex]::Escape($Publisher) + '(?:,|$)'
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch $subject) {
        throw "The browser or installer lacks a valid $Publisher Authenticode signature."
    }
}

function Find-StableBrowser([string]$RelativePath) {
    # Search in the same order as the pinned Playwright distribution launcher.
    $roots = @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)},
        "$env:HOMEDRIVE\Program Files", "$env:HOMEDRIVE\Program Files (x86)")
    foreach ($root in $roots) {
        if ($root) {
            $binary = Join-Path $root $RelativePath
            if (Test-Path -LiteralPath $binary -PathType Leaf) { return Get-Item -LiteralPath $binary }
        }
    }
    throw "The hosted runner lacks the expected stable browser at $RelativePath."
}

if ($MyInvocation.InvocationName -eq '.') { return }
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ARCH -cne 'X64' -or !$env:RUNNER_TEMP) {
    throw 'Browser provisioning requires a disposable GitHub-hosted Windows x64 runner.'
}

$chromeVersion = '158.0.8127.89'
$edgeVersion = '158.0.4370.45'
$chrome = Find-StableBrowser 'Google/Chrome/Application/chrome.exe'
Assert-BrowserVersion 'Google Chrome' $chrome.VersionInfo.ProductVersion $chromeVersion
Assert-Publisher $chrome.FullName 'Google LLC'

$edgePath = 'Microsoft/Edge/Application/msedge.exe'
$edge = Find-StableBrowser $edgePath
Assert-Publisher $edge.FullName 'Microsoft Corporation'
if (Test-EdgeNeedsUpdate $edge.VersionInfo.ProductVersion $edgeVersion) {
    # Microsoft Edge Enterprise catalog, Stable channel, Windows x64.
    $uri = 'https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/c2bf670e-30a9-46a9-b0e2-9ec403428385/MicrosoftEdgeEnterpriseX64.msi'
    $installer = Join-Path $env:RUNNER_TEMP "MicrosoftEdgeEnterprise-$edgeVersion.msi"
    if (Test-Path -LiteralPath $installer) { throw 'The pinned installer destination already exists.' }
    Invoke-WebRequest -Uri $uri -OutFile $installer
    Assert-InstallerBytes $installer 294813696 '8BFCCAF626627E37B72E3E57108530B1479FAC5710F939E528866CC1095CA172'
    Assert-Publisher $installer 'Microsoft Corporation'
    $msi = Start-Process -FilePath 'msiexec.exe' -ArgumentList '/i', ('"' + $installer + '"'), '/qn', '/norestart' -WindowStyle Hidden -Wait -PassThru
    if ($msi.ExitCode -notin @(0, 3010)) { throw "Pinned Microsoft Edge installation failed with exit code $($msi.ExitCode)." }
    $edge = Find-StableBrowser $edgePath
    Assert-Publisher $edge.FullName 'Microsoft Corporation'
}
Assert-BrowserVersion 'Microsoft Edge' $edge.VersionInfo.ProductVersion $edgeVersion
Write-Output "Verified hosted stable Chrome $chromeVersion and Edge $edgeVersion"
