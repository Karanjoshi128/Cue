#!/usr/bin/env bash
# Tests cue-backup, the script that ops/oracle-vm/07-backup.sh puts on the
# server: runs the real one in a temporary folder, with stand-ins for what it
# uses there (pg_dump, age, zstd, R2). How it went is written to the suite's
# own database, by the real psql. `pnpm test backup` runs it, on Linux only.
set -uo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
case $DATABASE_URL in
  *@127.0.0.1:*test* | *@localhost:*test*) ;;
  *) echo "FAIL  needs a local database with \"test\" in its name"; exit 1 ;;
esac
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
root=$T/server
mkdir -p "$T/bin" "$T/tmp" "$root/srv/backups/nightly" "$root/srv/cue/shared/next-cache" "$root/etc/"{cue-auth,cue-db,caddy,cue-backup}
echo "SECRET=1" > "$root/srv/cue/shared/.env"
echo "big" > "$root/srv/cue/shared/next-cache/page"
touch "$root/etc/"{cue-auth/keys.json,cue-db/passwords,caddy/Caddyfile,garage.toml}
echo "age1test" > "$root/etc/cue-backup/recipient.txt"
printf 'R2_ACCOUNT_ID=account\nR2_BACKUP_KEY_ID=key\nR2_BACKUP_SECRET=hush\n' > "$root/etc/cue-backup/r2.env"

# The script itself, with the server's folders moved into the temporary one.
sed -n '/^cat > \/usr\/local\/sbin\/cue-backup <<.EOF.$/,/^EOF$/p' "${1:-$repo/ops/oracle-vm/07-backup.sh}" | sed '1d;$d' |
  sed -e "s#/etc/cue-backup/#$root/etc/cue-backup/#g" -e "s#/srv/backups/#$root/srv/backups/#g" -e "s#tar -C / #tar -C $root #" > "$T/cue-backup"
# Nothing in it may still point at the real folders of this machine.
if ! grep -qx "trap finish EXIT" "$T/cue-backup" || sed "s#$root/##g" "$T/cue-backup" | grep -E '(^|[ ="])/(srv|etc)/|-C / '; then
  echo "FAIL  07-backup.sh isn't written the way this test expects"
  exit 1
fi

stand_in() { printf '#!/usr/bin/env bash\nT=%q\n%s\n' "$T" "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
PSQL=$(command -v psql) || { echo "FAIL  needs psql"; exit 1; }
# Each one refuses to be asked for anything else: a backup of the wrong database is none.
asked_for() { printf '[ "$*" = %q ] || { echo "$(basename "$0") was asked for: $*" >&2; exit 64; }\n' "$1"; }
stand_in runuser '[ "$1 $2 $3" = "-u postgres --" ] || exit 64; shift 3; exec "$@"'
stand_in pg_dump "$(asked_for "-d cue -Fc")"'
echo "$$" > "$T/pid"; [ ! -e "$T/slow" ] || exec sleep 20; [ ! -e "$T/no-dump" ] || { echo "pg_dump: error: disk full" >&2; exit 1; }; echo "the database"'
stand_in pg_dumpall "$(asked_for "--globals-only")"'
echo "the roles"'
stand_in zstd "$(asked_for "-q -10")"'
[ ! -e "$T/no-zstd" ] || { gzip -c | head -c 10; exit 1; }; exec gzip -c'
stand_in age "$(asked_for "-R $root/etc/cue-backup/recipient.txt")"'
[ ! -e "$T/no-age" ] || { head -c 10; exit 1; }; exec base64'
stand_in curl 'cat > "$T/login"; echo "$*" > "$T/asked"; [ ! -e "$T/no-r2" ] && printf 200 || printf 403'
stand_in psql '[ ! -e "$T/no-psql" ] || exit 2
for a; do shift; if [ "$a" = cue ]; then set -- "$@" "$DATABASE_URL"; else set -- "$@" "$a"; fi; done
exec '"$(printf %q "$PSQL")"' "$@"'
# The clock: a minute later at each backup, so that each has a name of its own.
stand_in date 'case $* in
  *%Y%m%d*) n=$(($(cat "$T/clock" 2>/dev/null || echo 0) + 1)); echo "$n" > "$T/clock"; printf "20260101-%06d\n" "$n" ;;
  *) echo "2026-01-01T00:00:00Z" ;;
esac'

backup() { PATH="$T/bin:$PATH" TMPDIR="$T/tmp" bash "$T/cue-backup" > "$T/out" 2>&1; }
row() { # did it work | is there a size | off site too | what went wrong | is it from just now
  "$PSQL" -X -A -t -d "$DATABASE_URL" <<'SQL' | tr -d '\r'
select ok, summary->>'megabytes' is not null, summary->>'copiedOffSite', coalesce(error, '-'),
  "lastRunAt" between (now() at time zone 'UTC') - interval '1 minute' and (now() at time zone 'UTC')
from "CronHeartbeat" where name = 'backup';
SQL
}

failed=0
check() { # $1 = what should be true, the rest = the command that tells
  local what=$1; shift
  if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; sed 's/^/        /' "$T/out"; echo "        the row: $(row)"; failed=1; fi
}
not() { ! "$@"; }
said() { grep -q "$1" "$T/out"; }
says_cue() { [ "$(row)" = "$1" ]; }
kept() { [ "$(ls -A "$root/srv/backups/nightly" | grep -vc '^LAST_OK$')" = "$1" ]; }
clean() { [ -z "$(ls -A "$T/tmp")" ]; }
newest() { ls "$root/srv/backups/nightly"/*.age | tail -1; }
opens() { base64 -d "$(newest)" | gzip -d | tar -tf - | sort | tr '\n' ' '; }
settings() { base64 -d "$(newest)" | gzip -d | tar -xOf - config.tar | tar -tf - | grep -v '/$' | sort | tr '\n' ' '; }

"$PSQL" -X -q -d "$DATABASE_URL" -c 'delete from "CronHeartbeat"'

backup; check "a backup works" test $? = 0
check "it holds the database, the roles and the settings" test "$(opens)" = "config.tar cue.dump globals.sql "
check "all of the settings, without the cache" test "$(settings)" = "etc/caddy/Caddyfile etc/cue-auth/keys.json etc/cue-backup/recipient.txt etc/cue-db/passwords etc/garage.toml srv/cue/shared/.env "
check "only root can read it" test "$(stat -c %a "$(newest)")" = 600
check "it went off site too" grep -qF "x-amz-content-sha256: $(sha256sum "$(newest)" | cut -d' ' -f1) -T $(newest) https://account.r2.cloudflarestorage.com/cue-backups/nightly/cue-20260101-000001.tar.zst.age" "$T/asked"
check "the key isn't on the command line" eval 'grep -q "key:hush" "$T/login" && ! grep -q hush "$T/asked"'
check "Cue knows that it worked, and when" says_cue "t|t|true|-|t"
check "nothing readable is left behind" clean
check "LAST_OK is written" test -s "$root/srv/backups/nightly/LAST_OK"

rm "$root/srv/backups/nightly/LAST_OK"
touch -d "16 days ago" "$root/srv/backups/nightly/cue-20251216-000000.tar.zst.age"
touch -d "13 days ago" "$root/srv/backups/nightly/cue-20251219-000000.tar.zst.age"
touch "$T/no-dump"
check "a database that can't be saved is an error" not backup
check "Cue knows what went wrong" says_cue "f|t|false|Failed while saving the database (exit code 1).|t"
check "the log has the reason" said "disk full"
check "no half backup is kept, no old one is dropped" kept 3
check "nothing readable is left behind" clean
check "LAST_OK isn't written" test ! -e "$root/srv/backups/nightly/LAST_OK"

rm "$T/no-dump"; touch "$T/no-age"
check "encrypting that breaks off, as on a full disk, is an error" not backup
check "Cue knows" says_cue "f|t|false|Failed while encrypting the backup (exit code 1).|t"
check "no half backup is kept" kept 3

rm "$T/no-age"; touch "$T/no-zstd"
check "so is packing that breaks off" not backup
check "no half backup is kept" kept 3

rm "$T/no-zstd"; touch "$T/no-r2"
check "a copy off site that is refused is an error" not backup
check "Cue knows" says_cue "f|t|false|Failed while copying the backup off site (exit code 1).|t"
check "the one on the server is good, so one of 16 days may go" test ! -e "$root/srv/backups/nightly/cue-20251216-000000.tar.zst.age"
check "...and those of the last two weeks stay" kept 3
check "and it opens" test "$(opens)" = "config.tar cue.dump globals.sql "

rm "$T/no-r2"
mv "$root/etc/cue-backup/r2.env" "$T/r2.env"
backup; check "without a place off site it still works" test $? = 0
check "Cue knows it stayed here" says_cue "t|t|false|-|t"
mv "$T/r2.env" "$root/etc/cue-backup/r2.env"

touch "$T/slow"; rm -f "$T/pid"
PATH="$T/bin:$PATH" TMPDIR="$T/tmp" bash "$T/cue-backup" > "$T/out" 2>&1 &
job=$!
until [ -s "$T/pid" ]; do sleep 0.1; done
kill -TERM "$job" "$(cat "$T/pid")"; wait "$job"
check "one that is cut short by a shutdown is an error" test $? != 0
check "Cue knows" eval '[[ $(row) == "f|t|false|Failed while saving the database"* ]]'
check "nothing readable is left behind" clean
rm "$T/slow"

touch "$T/no-psql"
backup; check "a backup that can't tell Cue is still a backup" test $? = 0
check "and says so" said "couldn't tell Cue"
rm "$T/no-psql"
backup; check "the next one tells that all is well" says_cue "t|t|true|-|t"
exit $failed
