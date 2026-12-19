# Read-only checks against the running test deployment.
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    docker compose config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Invalid Compose configuration.' }
    $id = docker compose ps -q filmgallery
    if ($LASTEXITCODE -ne 0 -or !$id) { throw 'FilmGallery is not running.' }
    docker inspect --format '{{range .Mounts}}{{if eq .Destination "/srv/filmgallery"}}{{.Type}} {{.Source}} -> {{.Destination}}{{end}}{{end}}' $id
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect library mount.' }
    Get-Content -LiteralPath ./check-deployment.js -Raw | docker compose exec -T filmgallery node
    if ($LASTEXITCODE -ne 0) { throw 'Runtime checks failed.' }
} finally { Pop-Location }
