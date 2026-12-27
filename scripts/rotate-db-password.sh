#!/usr/bin/env bash
# Rotates the application's Postgres password with two alternating login roles.
# See docs/credential-rotation.md.
#
#   ADMIN_DATABASE_URL=postgresql://admin@host/db scripts/rotate-db-password.sh rotate sci_app_b out.env
#   ADMIN_DATABASE_URL=...                        scripts/rotate-db-password.sh retire sci_app_a
#
# `rotate` gives the idle role a new password and writes it to a mode-600 file.
# `retire` disables the old role once nothing is connected with it.
set -euo pipefail

usage() {
  echo "usage: $0 rotate <role> <output-file> | retire <role>" >&2
  exit 2
}

[ $# -ge 2 ] || usage
command=$1
role=$2
: "${ADMIN_DATABASE_URL:?set ADMIN_DATABASE_URL to a role that may ALTER the application roles}"
[[ $role =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { echo "invalid role name: $role" >&2; exit 2; }

sql() { psql "$ADMIN_DATABASE_URL" -X -q -t -A -v ON_ERROR_STOP=1 -v role="$role" "$@"; }

[ "$(echo "SELECT count(*) FROM pg_roles WHERE rolname = :'role';" | sql)" = 1 ] ||
  { echo "role $role does not exist" >&2; exit 1; }

case $command in
  rotate)
    [ $# -eq 3 ] || usage
    out=$3
    [ -e "$out" ] && { echo "$out already exists; refusing to overwrite it" >&2; exit 1; }
    if [ "$(echo "SELECT count(*) FROM pg_stat_activity WHERE usename = :'role';" | sql)" != 0 ]; then
      echo "role $role has open connections; rotate the idle role, not the live one" >&2
      exit 1
    fi
    password=$(openssl rand -hex 24)
    umask 077
    # Written first, so a password that reaches the server is never lost.
    printf 'PGUSER=%s\nPGPASSWORD=%s\n' "$role" "$password" >"$out"
    # Over stdin, so the password is not visible in the process list.
    printf "ALTER ROLE :\"role\" WITH LOGIN PASSWORD '%s';\n" "$password" | sql
    echo "new password for $role written to $out"
    ;;
  retire)
    if [ "$(echo "SELECT count(*) FROM pg_stat_activity WHERE usename = :'role';" | sql)" != 0 ]; then
      echo "role $role still has open connections; deploy the new credentials first" >&2
      exit 1
    fi
    echo 'ALTER ROLE :"role" WITH NOLOGIN PASSWORD NULL;' | sql
    echo "$role can no longer log in"
    ;;
  *) usage ;;
esac
