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
swap 'HURRY=/run/cue-deploy.hurry # and a number: one file for each rollback that waits for its turn' "HURRY=$T/hurry"
swap 'LOOK_SECONDS=10' 'LOOK_SECONDS=1'

stand_in() { printf '#!/usr/bin/env bash\nT=%q\n%s\n' "$T" "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
stand_in id 'echo 0'
stand_in runuser 'shift 3; exec "$@"' # runuser -u cue -- …
# Caddy reads the port when it reloads. With a mistake in its configuration it goes on as before.
stand_in systemctl '[ ! -e "$T/broken-caddyfile" ] && cp "$T/upstream" "$T/caddy"'
stand_in sleep 'echo "$1" >> "$T/slept"'
stand_in date 'case $* in
  *" -r "*) exec /usr/bin/date "$@" ;;
  *%Y*) n=$(($(cat "$T/clock" 2>/dev/null || echo 0) + 1)); echo "$n" > "$T/clock"; printf "20260101-%06d\n" "$n" ;;
  *) echo 00:00:00 ;;
esac'
# Someone closes the terminal (see in_terminal) during the command that closes-at names.
closes='[ "$(cat "$T/closes-at" 2>/dev/null)" != "$1" ] || { rm "$T/closes-at"; kill -HUP -- "-$(cat "$T/terminal")"; /bin/sleep 0.2; }
'
# Node ends with its terminal, even when cue-deploy ignores that. So do the stand-ins for its programs.
like_node() {
  mv "$T/bin/$1" "$T/$1"
  printf '#!/usr/bin/env perl\n$SIG{HUP} = "DEFAULT"; exec "%s", @ARGV;\n' "$T/$1" > "$T/bin/$1"; chmod +x "$T/bin/$1"
}
stand_in pnpm "$closes"'case $1 in
  install) mkdir -p node_modules/next/dist/bin && touch node_modules/next/dist/bin/next ;;
  build) [ ! -e BREAKS_BUILD ] ;;
esac'
like_node pnpm
# A file per running copy of Cue, holding its folder: start <next> --name cue-3001 --cwd <folder> …
stand_in pm2 "$closes"'case $1 in
  start) echo "$6" > "$T/apps/$4"; echo "$*" > "$T/started" ;;
  stop) cp "$T/going-out" "$T/when-stopped"; rm -f "$T/apps/$2" ;;
  delete) rm -f "$T/apps/$2" ;;
  save) [ ! -e "$T/cannot-save" ] || { [ -s "$T/cannot-save" ] || rm "$T/cannot-save"; exit 1; } # once, or always when it says so
    ls "$T/apps" > "$T/after-reboot" ;;
esac'
like_node pm2
# How many posts are going out: each look takes the next number of the list, and the last one stays.
# Instead of a number: the database is down, or hangs. Or this happens at that moment: someone starts a
# rollback (not as a child that has the lock of this deploy), closes the terminal, or presses Ctrl+C.
stand_in psql 'echo "$*" > "$T/asked"; cp "$T/after-reboot" "$T/after-reboot-now"
read -r now later < "$T/going-out"; [ -z "$later" ] || echo "$later" > "$T/going-out"
case $now in
  down) ;;
  hangs) /bin/sleep 4; echo 1 ;;
  rollback) { bash "$T/cue-deploy" rollback > "$T/rolled-back" 2>&1; echo "ended with $?" >> "$T/rolled-back"; } > /dev/null 2>&1 9>&- &
    until compgen -G "$T/hurry.*" > /dev/null; do /bin/sleep 0.1; done; echo 1 ;;
  closed) kill -HUP -- "-$(cat "$T/terminal")"; echo 1 ;;
  stopped) pkill -f "$T/cue-deploy" ;;
  *) echo "$now" ;;
esac'
echo 0 > "$T/going-out"
stand_in curl 'port=$(grep -o "300[01]" <<< "${*: -1}")
folder=$(cat "$T/apps/cue-$port" 2>/dev/null) && [ ! -e "$folder/BREAKS_HEALTH" ] && printf 200 || printf 000'

export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@test.local GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@test.local
git init -q -b main "$T/origin"
commit() { # $1 = a file that is in this commit only → its sha
  cd "$T/origin" && rm -rf -- * && { [ -z "${1:-}" ] || { mkdir -p "$(dirname "$1")" && touch "$1"; }; } && git add -A && git commit -q --allow-empty -m "${1:-fine}" && git rev-parse HEAD
}

by_hand() { bash "$T/cue-deploy" "$@" > "$T/out" 2>&1; }
from_github() { SSH_ORIGINAL_COMMAND=$1 bash "$T/cue-deploy" ssh > "$T/out" 2>&1; }
# By hand, with a terminal that can be closed: that reaches every program in its group.
in_terminal() { setsid -w bash -c 'echo $$ > "$0/terminal"; exec bash "$0/cue-deploy" "$@"' "$T" "$@" > "$T/out" 2>&1; }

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
    && [ "$(cat "$T/apps/cue-$(grep -o '300[01]' "$T/caddy")")" = "$folder" ] && cmp -s "$T/upstream" "$T/caddy"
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

h=$(commit)
echo "2 1 0 1 1 0 0 5" > "$T/going-out"; touch -d "2026-01-02 03:04:05Z" "$T/upstream"
from_github "deploy $h"; check "a deploy waits until no post is going out" is_live "$h"
check "at two looks in a row" [ "$(cat "$T/when-stopped")" = 5 ]
live_copy() { echo "cue-$(grep -o '300[01]' "$T/upstream")"; }
check "a reboot meanwhile starts the new copy too" grep -q "$(live_copy)" "$T/after-reboot-now"
check "and one after that only the new copy" [ "$(cat "$T/after-reboot")" = "$(live_copy)" ]
check "and says what it waits for" said "2 account(s)"
check "but not for one from before the old copy went live" grep -qF "'2026-01-02 03:04:05'" "$T/asked"
g=$(commit)
echo 1 > "$T/going-out"; : > "$T/slept"
from_github "deploy $g"; check "when it never ends, it still goes live" is_live "$g"
check "after 8 minutes" [ "$(awk '{ s += $1 } END { print s }' "$T/slept")" = 480 ]
h=$(commit)
echo down > "$T/going-out"; : > "$T/slept"
from_github "deploy $h"; check "without an answer from the database it goes live too" is_live "$h"
check "after the 5 seconds that requests in flight get" [ "$(cat "$T/slept")" = 5 ]
g=$(commit)
echo hangs > "$T/going-out"; : > "$T/slept"
from_github "deploy $g"; check "and when the database hangs" is_live "$g"
check "after the same 5 seconds" [ "$(cat "$T/slept")" = 5 ]

# The rollback that the stand-in for psql started has ended, and well.
other_rolled_back() {
  local i
  for i in $(seq 100); do grep -q "ended with" "$T/rolled-back" && break; /bin/sleep 0.1; done
  grep -q "ended with 0" "$T/rolled-back"
}
nobody_hurries() { ! compgen -G "$T/hurry.*" > /dev/null; }
before=$h h=$(commit)
echo "rollback 1 1 0" > "$T/going-out"; : > "$T/rolled-back"
from_github "deploy $h"; check "a rollback ends the wait of a deploy" said "a rollback is waiting"
check "and then takes its turn" other_rolled_back
check "back to the release before" is_live "$g"
check "waiting for the posts of the bad one" grep -q "1 account(s)" "$T/rolled-back"
check "and leaves nothing behind that would hurry the next deploy" nobody_hurries
h=$(commit)
touch -d "40 minutes ago" "$T/hurry.1"; echo "1 0" > "$T/going-out"
from_github "deploy $h"; check "nor does one that was killed long ago" not said "a rollback is waiting"
check "and the deploy goes live" is_live "$h"
rm "$T/hurry.1"
echo "rollback 1 1 0" > "$T/going-out"; : > "$T/rolled-back"
from_github rollback; check "a second rollback ends the wait of the first" said "a rollback is waiting"
check "and then takes its turn too" other_rolled_back
check "one release further back" is_live "$before"
g=$(commit)
echo "closed 1 0" > "$T/going-out"
in_terminal deploy "$g"; check "a deploy goes on when its terminal is closed" is_live "$g"
h=$(commit)
echo "0 0 stopped 0" > "$T/going-out"
from_github "deploy $h"; from_github rollback; check "a rollback that is stopped while it waits for posts has moved the traffic" said "traffic now on"
from_github rollback; check "and the next one doesn't go back to the bad release" is_live "$before"
echo 0 > "$T/going-out"
for moment in start save; do
  g=$(commit); echo $moment > "$T/closes-at"
  in_terminal deploy "$g"; check "a deploy goes on when its terminal is closed during: pm2 $moment" is_live "$g"
  check "a reboot while it waits for posts starts the new copy too" grep -q "$(live_copy)" "$T/after-reboot-now"
  check "and one after that only the new copy" [ "$(cat "$T/after-reboot")" = "$(live_copy)" ]
done
h=$(commit); echo build > "$T/closes-at"
check "a build ends with its terminal" not in_terminal deploy "$h"
check "and changes nothing" is_live "$g"
g=$(commit); touch "$T/cannot-save"
by_hand deploy "$g"; check "a deploy goes on when pm2 can't save its list" is_live "$g"
check "and saves it at the end" [ "$(cat "$T/after-reboot")" = "$(live_copy)" ]
h=$(commit); touch "$T/broken-caddyfile"
check "a deploy is an error when Caddy can't reload" not from_github "deploy $h"
check "and changes nothing" is_live "$g"
check "not for a reboot either" [ "$(cat "$T/after-reboot")" = "$(live_copy)" ]
check "a rollback is one as well" not from_github rollback
check "and changes nothing" is_live "$g"
rm "$T/broken-caddyfile"; g=$h
from_github "deploy $g"; check "with that mended, the deploy goes live" is_live "$g"
h=$(commit); echo always > "$T/cannot-save"
check "a deploy is an error when pm2 can't save its list at the end either" not by_hand deploy "$h"
check "with the new release live" is_live "$h"
rm "$T/cannot-save"; g=$h

exec 8> "$T/lock"; flock 8 # as a deploy that is running
SSH_ORIGINAL_COMMAND=status timeout 10 bash "$T/cue-deploy" ssh > "$T/out" 2>&1
check "status answers while a deploy runs" said "commit $g"
by_hand rollback 8>&- &
for i in $(seq 100); do said "waiting for it" && break; /bin/sleep 0.1; done
check "a rollback says that it waits for the deploy" said "waiting for it"
pkill -f "$T/cue-deploy rollback"; wait
check "and leaves nothing behind when it's stopped meanwhile" nobody_hurries
sed 's/flock -w 1800/flock -w 1/' "$T/cue-deploy" > "$T/impatient"
impatient() { bash "$T/impatient" "$@" > "$T/out" 2>&1; }
check "one that never gets its turn is an error" not impatient rollback
check "and says why" said "another deploy is still running"
check "and leaves nothing behind either" nobody_hurries
flock -u 8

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
