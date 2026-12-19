#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=${1:-z4pro-local}
if [[ ! "$version" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]]; then
    echo "Invalid image tag" >&2
    exit 2
fi
case "${2:-}" in
    "") output=--load ;;
    --push) output=--push ;;
    *) echo "Usage: $0 [tag] [--push]" >&2; exit 2 ;;
esac
docker buildx build --platform linux/amd64 -f docker/Dockerfile -t "filmgallery/server:$version" "$output" .
