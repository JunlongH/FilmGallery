#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
compose=(docker compose -f docker-compose.yml)
if [[ -f docker-compose.override.yml ]]; then compose+=(-f docker-compose.override.yml); fi
check_library_path() {
    local configured library project
    configured=$("${compose[@]}" config --environment | sed -n 's/^FILMGALLERY_LIBRARY_PATH=//p')
    [[ "$configured" == /* && -d "$configured" ]] || { echo "Select an existing absolute NAS shared folder." >&2; return 1; }
    library=$(realpath -e -- "$configured")
    project=$(pwd -P)
    [[ "$library/" != "$project/"* ]] || { echo "The library must be outside the deployment directory." >&2; return 1; }
}
case "${1:-help}" in
    start|update) check_library_path; "${compose[@]}" up -d ;;
    stop) "${compose[@]}" stop ;;
    restart) "${compose[@]}" restart ;;
    uninstall) "${compose[@]}" down ;;
    status) "${compose[@]}" ps -a ;;
    logs) "${compose[@]}" logs -f --tail=100 ;;
    backup)
        # Archive an already stopped deployment on the local NAS.
        : "${2:?Usage: deploy.sh backup /absolute/existing/backup-directory}"
        dest=$(realpath -e -- "$2")
        [[ -d "$dest" ]] || { echo "Backup directory required" >&2; exit 1; }
        id=$("${compose[@]}" ps -aq filmgallery)
        [[ -n "$id" ]] || { echo "Stop the existing container before backing up." >&2; exit 1; }
        state=$(docker inspect -f '{{.State.Status}}' "$id")
        [[ "$state" == exited ]] || { echo "Stop FilmGallery before backing up." >&2; exit 1; }
        src=$(docker inspect -f '{{range .Mounts}}{{if and (eq .Destination "/srv/filmgallery") (eq .Type "bind")}}{{.Source}}{{end}}{{end}}' "$id")
        src=$(realpath -e -- "${src:?Missing library bind mount}")
        [[ "$dest/" != "$src/"* ]] || { echo "Use a separate backup directory." >&2; exit 1; }
        image=$(docker inspect -f '{{.Image}}' "$id")
        umask 077
        output=$(mktemp "$dest/filmgallery-$(date +%Y%m%d-%H%M%S)-XXXXXX.partial")
        archive="${output%.partial}.tar"
        checksum="$archive.sha256"
        checksum_partial=
        archive_created=0
        cleanup_backup() {
            rm -f -- "$output"
            if [[ -n "$checksum_partial" ]]; then rm -f -- "$checksum_partial"; fi
            if [[ "$archive_created" == 1 ]]; then rm -f -- "$archive"; fi
        }
        trap cleanup_backup EXIT
        # Read the library as container root, while the shell owns the output.
        # This supports libraries owned by the service UID on a different host UID.
        docker run --rm --network none --user 0 --volumes-from "${id}:ro" --entrypoint /bin/sh "$image" -c '
          test -s /srv/filmgallery/film.db && test -d /srv/filmgallery/uploads || exit 1
          exec flock --shared --nonblock /srv/filmgallery/.filmgallery.lock tar -C /srv/filmgallery -cf - .
        ' > "$output"
        tar -tf "$output" >/dev/null
        hash=$(sha256sum -- "$output")
        checksum_partial=$(mktemp "$dest/.filmgallery-checksum-XXXXXX.partial")
        printf '%s  %s\n' "${hash%% *}" "$(basename -- "$archive")" > "$checksum_partial"
        # GNU mv -n can return success when it skips an existing destination.
        # Check that the source disappeared before considering publication done.
        mv -nT -- "$output" "$archive"
        [[ ! -e "$output" ]] || { echo "Backup archive already exists." >&2; exit 1; }
        archive_created=1
        mv -nT -- "$checksum_partial" "$checksum"
        [[ ! -e "$checksum_partial" ]] || { echo "Backup checksum already exists." >&2; exit 1; }
        archive_created=0
        rm -f -- "$output" "$checksum_partial"
        trap - EXIT
        echo "$archive"
        ;;
    help) echo "Usage: $0 start|stop|restart|status|logs|update|uninstall|backup BACKUP_DIR" ;;
    *) echo "Unknown command" >&2; exit 2 ;;
esac
