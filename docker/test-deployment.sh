#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
docker compose config --quiet
id=$(docker compose ps -q filmgallery)
[[ -n "$id" ]] || { echo "FilmGallery is not running" >&2; exit 1; }
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/srv/filmgallery"}}{{.Type}} {{.Source}} -> {{.Destination}}{{end}}{{end}}' "$id"
docker compose exec -T filmgallery node < ./check-deployment.js
