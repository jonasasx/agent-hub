# shellcheck shell=bash
# Helpers of deploy.sh for migrations the previous hub image cannot work with (hub/migrations/NON_BACKWARD_COMPATIBLE);
# sourced, not run. "applied" files hold one schema_migrations version per line (e.g. 060_provider_session_id).

# pending_versions <migrations dir> <applied file>: versions of *.up.sql not applied yet, in order.
pending_versions() {
  local f v
  for f in "$1"/[0-9][0-9][0-9]_*.up.sql; do
    [[ -e "$f" ]] || continue
    v=$(basename "$f" .up.sql)
    grep -qxF "$v" "$2" || echo "$v"
  done
}

# incompatible_pending <migrations dir> <applied file>: the pending versions listed in NON_BACKWARD_COMPATIBLE.
incompatible_pending() {
  local num rest v
  [[ -r "$1/NON_BACKWARD_COMPATIBLE" ]] || return 0
  while read -r num rest; do
    [[ "$num" =~ ^[0-9]{3}$ ]] || continue
    pending_versions "$1" "$2" | grep "^${num}_" || true
  done < <(tr -d '\r' <"$1/NON_BACKWARD_COMPATIBLE")
}

# rollback_steps <migrations dir> <pending file> <applied now file> <db container>: commands that undo the migrations of
# this release that did get applied (pending before, applied now), newest first; each is one transaction (down + the
# schema_migrations row). The hub must be stopped when they run.
rollback_steps() {
  local v
  while read -r v; do
    [[ -n "$v" ]] || continue
    grep -qxF "$v" "$3" || continue
    # shellcheck disable=SC2016 # the $ of the container's env must reach the printed command as it is
    printf '{ cat %s/%s.down.sql; echo "DELETE FROM schema_migrations WHERE version = '"'"'%s'"'"';"; } | docker exec -i %s sh -c '"'"'psql -v ON_ERROR_STOP=1 -1 -U "$POSTGRES_USER" -d "${POSTGRES_DB:-agenthub}"'"'"'
' "$1" "$v" "$v" "$4"
  done < <(sort -r "$2")
}
