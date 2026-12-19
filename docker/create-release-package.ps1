param([ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$')][string]$Version = 'z4pro-local')
$ErrorActionPreference = 'Stop'
$release = Join-Path (Get-Location) "filmgallery-deploy-$Version"
if (Test-Path -LiteralPath $release) { throw "Already exists: $release" }
if (Test-Path -LiteralPath "$release.zip") { throw "Already exists: $release.zip" }
$tag = "filmgallery/server:$Version"
$platform = docker image inspect --format '{{.Os}}/{{.Architecture}}' $tag
if ($LASTEXITCODE -ne 0 -or $platform -ne 'linux/amd64') { throw "Build the Z4Pro image first: $tag" }
New-Item -ItemType Directory -Path $release | Out-Null
foreach ($file in 'docker-compose.yml','.env.example','README.md','DEPLOYMENT.md','deploy.sh','deploy.ps1','test-deployment.sh','test-deployment.ps1','check-deployment.js','restore-library.py','check-library.py') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $release
}
$tests = New-Item -ItemType Directory -Path (Join-Path $release 'tests')
foreach ($test in 'test-library-persistence.py','test-backup-roundtrip.py','test-restore-library.py','test-check-library.py') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "tests/$test") -Destination $tests.FullName
}
foreach ($script in Get-ChildItem -LiteralPath $release -Filter '*.sh') {
    [IO.File]::WriteAllText($script.FullName, [IO.File]::ReadAllText($script.FullName).Replace("`r`n", "`n"))
}
foreach ($name in '.env.example','README.md','DEPLOYMENT.md') {
    $path = Join-Path $release $name
    [IO.File]::WriteAllText($path, [IO.File]::ReadAllText($path).Replace('z4pro-local', $Version))
}
docker save --output "$release/filmgallery-image.tar" $tag
if ($LASTEXITCODE -ne 0) { throw 'Image export failed.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($release, "$release.zip", [IO.Compression.CompressionLevel]::Fastest, $true)
Write-Output "$release.zip"
