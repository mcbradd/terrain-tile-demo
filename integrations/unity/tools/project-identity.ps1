function Get-TerrainUnityProjectIdentity([string] $Project) {
    $terrainPaths = [Collections.Generic.List[string]]::new()
    $terrainPaths.Add('ProjectSettings/ProjectVersion.txt')
    foreach ($terrainDirectory in @('Assets/Editor', 'Assets/Plugins', 'Assets/TerrainCompanion', 'Assets/Tests', 'Assets/WebGLTemplates', 'Packages', 'tools')) {
        $terrainBase = Join-Path $Project $terrainDirectory
        foreach ($terrainFile in (Get-ChildItem -LiteralPath $terrainBase -Recurse -File)) {
            if ($terrainFile.Extension -eq '.pyc') { continue }
            $terrainPaths.Add([IO.Path]::GetRelativePath($Project, $terrainFile.FullName).Replace('\', '/'))
        }
    }
    foreach ($terrainMeta in (Get-ChildItem -LiteralPath (Join-Path $Project 'Assets') -File -Filter '*.meta')) {
        if ($terrainMeta.BaseName -in @('Editor', 'Plugins', 'TerrainCompanion', 'Tests', 'WebGLTemplates')) {
            $terrainPaths.Add([IO.Path]::GetRelativePath($Project, $terrainMeta.FullName).Replace('\', '/'))
        }
    }
    $terrainPaths.Sort([StringComparer]::Ordinal)
    $terrainRecords = foreach ($terrainPath in $terrainPaths) {
        $terrainContent = [IO.File]::ReadAllText((Join-Path $Project $terrainPath)).Replace("`r`n", "`n")
        $terrainBytes = [Text.Encoding]::UTF8.GetBytes($terrainContent)
        $terrainSha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($terrainBytes)).ToLowerInvariant()
        [ordered]@{ path = $terrainPath; sha256 = $terrainSha }
    }
    $terrainLedger = ($terrainRecords | ForEach-Object { "$($_.sha256)  $($_.path)`n" }) -join ''
    $terrainProjectHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($terrainLedger))).ToLowerInvariant()
    [ordered]@{ algorithm = 'sha256-utf8-lf-sorted-v1'; sha256 = $terrainProjectHash; files = @($terrainRecords) }
}
