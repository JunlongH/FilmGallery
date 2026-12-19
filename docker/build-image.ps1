param(
    [ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$')][string]$Version = 'z4pro-local',
    [switch]$Push
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tag = "filmgallery/server:${Version}"
$outputMode = if ($Push) { '--push' } else { '--load' }
docker buildx build --platform linux/amd64 --file "$PSScriptRoot/Dockerfile" --tag $tag $outputMode $root
exit $LASTEXITCODE
