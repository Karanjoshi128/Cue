#!/usr/bin/env bash
# Tests ops/oracle-vm/cue-deploy: runs the real script in a temporary folder,
# with stand-ins for what it uses on the server (pm2, pnpm, Caddy, curl, the
# clock). `pnpm test deploy` runs it, on Linux only: it needs symbolic links.
set -uo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/apps" "$T/srv/shared" "$T/srv/releases"
echo "NEXT_PUBLIC_SITE=test" > "$T/srv/shared/.env"
echo "reverse_proxy 127.0.0.1:3000" > "$T/upstream"

# The script itself, with the server's paths swapped for the temporary folder.
cp "${1:-$repo/ops/oracle-vm/cue-deploy}" "$T/cue-deploy"
swap() { # $1 = a whole line of the script, $2 = what the test has there
  grep -qxF "$1" "$T/cue-deploy" || { echo "FAIL  cue-deploy no longer has the line: $1"; exit 1; }
  FROM=$1 TO=$2 awk '$0 == ENVIRON["FROM"] { print ENVIRON["TO"]; next } { print }' "$T/cue-deploy" > "$T/swapped"
  mv "$T/swapped" "$T/cue-deploy"
}
swap 'REPO_URL=https://github.com/Karanjoshi128/Cue.git' "REPO_URL=$T/origin"
swap 'BASE=/srv/cue' "BASE=$T/srv"
swap 'UPSTREAM=/etc/caddy/cue-upstream.caddy' "UPSTREAM=$T/upstream"
swap 'export PATH=/usr/bin:/usr/local/bin:$PATH' "export PATH=$T/bin:\$PATH"
swap 'exec 9>/run/cue-deploy.lock' "exec 9>$T/lock"

stand_in() { printf '#!/usr/bin/env bash\nT=%q\n%s\n' "$T" "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
stand_in id 'echo 0'
stand_in runuser 'shift 3; exec "$@"' # runuser -u cue -- …
stand_in systemctl ''
stand_in sleep ''
stand_in date 'case $* in
  *%Y*) n=$(($(cat "$T/clock" 2>/dev/null || echo 0) + 1)); echo "$n" > "$T/clock"; printf "20260101-%06d\n" "$n" ;;
  *) echo 00:00:00 ;;
esac'
stand_in pnpm 'case $1 in
  install) mkdir -p node_modules/next/dist/bin && touch node_modules/next/dist/bin/next ;;
  build) [ ! -e BREAKS_BUILD ] ;;
esac'
# A file per running copy of Cue, holding its folder: start <next> --name cue-3001 --cwd <folder> …
stand_in pm2 'case $1 in
  start) echo "$6" > "$T/apps/$4"; echo "$*" > "$T/started" ;;
  stop | delete) rm -f "$T/apps/$2" ;;
esac'
stand_in curl 'port=$(grep -o "300[01]" <<< "${*: -1}")
folder=$(cat "$T/apps/cue-$port" 2>/dev/null) && [ ! -e "$folder/BREAKS_HEALTH" ] && printf 200 || printf 000'

export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@test.local GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@test.local
git init -q -b main "$T/origin"
commit() { # $1 = a file that is in this commit only → its sha
  cd "$T/origin" && rm -rf -- * && { [ -z "${1:-}" ] || { mkdir -p "$(dirname "$1")" && touch "$1"; }; } && git add -A && git commit -q --allow-empty -m "${1:-fine}" && git rev-parse HEAD
}

by_hand() { bash "$T/cue-deploy" "$@" > "$T/out" 2>&1; }
from_github() { SSH_ORIGINAL_COMMAND=$1 bash "$T/cue-deploy" ssh > "$T/out" 2>&1; }

failed=0
check() { # $1 = what should be true, the rest = the command that tells
  local what=$1; shift
  if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; sed 's/^/        /' "$T/out"; failed=1; fi
}
not() { ! "$@"; }
said() { grep -q "$1" "$T/out"; }
# The commit is live: one copy of Cue runs, from the current release, where Caddy sends people.
is_live() {
  local folder; folder=$(readlink -f "$T/srv/current")
  [ "$(cat "$folder/REVISION")" = "$1" ] && [ "$(ls "$T/apps" | wc -l)" = 1 ] \
    && [ "$(cat "$T/apps/cue-$(grep -o '300[01]' "$T/upstream")")" = "$folder" ]
}
kept() { ls "$T/srv/releases" | sed 's/.*-//' | tr '\n' ' '; }
is_kept() { [ "$(kept)" = "$1" ]; }

a=$(commit); b=$(commit); c=$(commit)
from_github "deploy $a"; check "the first deploy goes live" is_live "$a"
from_github "deploy $b"; check "the next one takes over" is_live "$b"
from_github "deploy $a"; check "an older commit from GitHub is not an error" test $? = 0
check "and changes nothing" is_live "$b"
check "and says so" said "already part of the live commit"
from_github "deploy $b"; check "the live commit can be deployed again, for new settings" is_live "$b"
check "in a release of its own" is_kept "${a:0:7} ${b:0:7} ${b:0:7} "
by_hand deploy "$a"; check "by hand, an older commit can be deployed" is_live "$a"
by_hand deploy "$c"; check "and a newer one again" is_live "$c"

bad=$(commit BREAKS_BUILD)
check "a build that fails is an error" not from_github "deploy $bad"
check "and changes nothing" is_live "$c"
ill=$(commit BREAKS_HEALTH)
check "a release that doesn't answer is an error" not from_github "deploy $ill"
check "and changes nothing" is_live "$c"
from_github rollback; check "a rollback skips what was never live" is_live "$a"

d=$(commit); e=$(commit); f=$(commit)
from_github "deploy $d"; check "a deploy after a rollback goes live" is_live "$d"
check "only the live one and the two before it that worked are kept" is_kept "${b:0:7} ${a:0:7} ${d:0:7} "
from_github "deploy $e"; from_github rollback; check "a rollback goes back one" is_live "$d"
from_github "deploy $f"; from_github rollback; check "never to one that was rolled back" is_live "$d"
from_github rollback; check "a second rollback goes back further" is_live "$a"
from_github rollback
check "with nothing left to go back to, a rollback is an error" not from_github rollback
check "and changes nothing" is_live "$a"

g=$(commit)
SSH_ORIGINAL_COMMAND="deploy $g" bash "$T/cue-deploy" ssh 2>&1 | true
check "a deploy that GitHub hangs up on still finishes" is_live "$g"

for words in "deploy" "deploy main" "deploy $a now" "deploy $a; id" "rollback now" "status now" "sh" ""; do
  check "GitHub's key can't run: ${words:-(nothing)}" not from_github "$words"
done
check "and none of that changed anything" is_live "$g"
elsewhere=$(git -C "$T/origin" commit-tree -m other "$g^{tree}")
check "a commit that isn't on main is refused" not from_github "deploy $elsewhere"
from_github status; check "status names the live commit" said "commit $g"

dated() { grep -q -- ' --time ' "$T/started"; }
check "pm2 dates the log of a release that doesn't do so itself" dated
h=$(commit src/lib/log.ts)
from_github "deploy $h"; check "a release that logs JSON lines goes live" is_live "$h"
check "without pm2's date, which would break them" not dated
from_github rollback; check "after a rollback to one from before that, the date is back" dated
exit $failed
