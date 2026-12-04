#!/usr/bin/env bash
# Daily Postgres backup: dump, keep the newest 14, optionally copy to another box.
# Run it from a machine other than the DB server (e.g. the dev PC) so the
# dumps already live off the server.
#
#   pg-backup.sh <command that runs pg_dump ...>
#   e.g. pg-backup.sh ssh root@139.84.175.115 docker exec darklord-db pg_dump -U darklord darkdrive
#   (the DB port stays closed: pg_dump runs inside the container, same version as the server)
#
#   BACKUP_DIR     local folder for dumps (default ~/backups/darkdrive)
#   BACKUP_REMOTE  optional rsync target, e.g. backup@10.0.0.2:darkdrive/
#
# Makes at most one dump per UTC day, so it is safe to run hourly from cron on a
# machine that is not always on.
# restore: createdb scratch && pg_restore --no-owner -d scratch <file>.dump
set -euo pipefail

(($#)) || { echo "usage: $0 <pg_dump command...>" >&2; exit 2; }
dir="${BACKUP_DIR:-$HOME/backups/darkdrive}"
keep=14
mkdir -p "$dir"

compgen -G "$dir/darkdrive-$(date -u +%Y%m%d)T*.dump" >/dev/null && exit 0

file="$dir/darkdrive-$(date -u +%Y%m%dT%H%M%SZ).dump"
trap 'rm -f "$file.part"' EXIT

# Custom format is already compressed and lets pg_restore pick tables.
"$@" --format=custom --no-owner > "$file.part"
mv "$file.part" "$file"

ls -1t "$dir"/darkdrive-*.dump | tail -n +$((keep + 1)) | xargs -r rm --

if [[ -n "${BACKUP_REMOTE:-}" ]]; then
  # No rsync --delete: if the local folder is ever wiped, the remote keeps its copies.
  rsync -a "$file" "$BACKUP_REMOTE"
  ssh "${BACKUP_REMOTE%%:*}" "find '${BACKUP_REMOTE#*:}' -maxdepth 1 -name 'darkdrive-*.dump' -mtime +$keep -delete"
fi
echo "$(date -u +%FT%TZ) ok $(du -h "$file" | cut -f1) $file"
