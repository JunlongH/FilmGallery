#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname "$0")" && pwd)
version=${1:-z4pro-local}
[[ "$version" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || { echo "Invalid tag" >&2; exit 2; }
release="filmgallery-deploy-$version"
[[ ! -e "$release" && ! -e "$release.tar.gz" && ! -e "$release.zip" ]] || { echo "Output exists" >&2; exit 1; }
platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "filmgallery/server:$version")
[[ "$platform" == linux/amd64 ]] || { echo "Build the Z4Pro image first" >&2; exit 1; }
mkdir "$release"
for file in docker-compose.yml deploy.sh deploy.ps1 test-deployment.sh test-deployment.ps1 check-deployment.js restore-library.py check-library.py; do
    cp -- "$source_dir/$file" "$release/"
done
mkdir "$release/tests"
cp -- "$source_dir/tests/test-library-persistence.py" "$source_dir/tests/test-backup-roundtrip.py" "$source_dir/tests/test-restore-library.py" "$source_dir/tests/test-check-library.py" "$release/tests/"
for file in .env.example README.md DEPLOYMENT.md; do
    sed "s/z4pro-local/$version/g" "$source_dir/$file" > "$release/$file"
done
docker save -o "$release/filmgallery-image.tar" "filmgallery/server:$version"
tar -czf "$release.tar.gz" "$release"
zip -qr "$release.zip" "$release"
echo "$release.tar.gz and $release.zip"
