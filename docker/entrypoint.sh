#!/bin/sh
set -eu
if ! mountpoint -q "$DATA_ROOT"; then
    echo "Mount your NAS library at $DATA_ROOT before starting FilmGallery." >&2
    exit 1
fi
if [ ! -w "$DATA_ROOT" ]; then
    echo "The NAS library must be writable by UID/GID $(id -u):$(id -g)." >&2
    exit 1
fi
exec flock --exclusive --nonblock --no-fork "$DATA_ROOT/.filmgallery.lock" "$@"
