# Cue on the Oracle VM: runbook

This runbook covers [oracle-free-tier-migration.md](oracle-free-tier-migration.md).
It moves Cue off Vercel and Supabase onto one VM of our own, in two stages:

- **Stage 1**: the Next.js app runs on the VM. The database and sign-in stay on Supabase.
- **Stage 2**: the database (PostgreSQL 17), sign-in (Supabase Auth, self-hosted) and the
  scheduled jobs move onto the same VM.

Media stays in R2 throughout. The server was built on 25–26 Nov 2026, and both stages
were rehearsed there. **Neither stage is switched on yet:** the public site still runs
on Vercel and Supabase. See [Switching over](#switching-over).

## The machine

| | |
|---|---|
| Name | `cue-prod-01`, Oracle Cloud (Karan's second account), Mumbai AD-1 |
| Shape | VM.Standard.A1.Flex, 2 OCPU / 12 GB (the whole Always Free A1 allowance), ARM64 |
| OS | Ubuntu 24.04 aarch64, 45 GB disk, 4 GB swap file |
| Public IP | `130.210.64.74` |
| Admin login | `ssh -i ~/.ssh/ssh-key-2026-11-18.key ubuntu@130.210.64.74` (the only copy of that key is on Karan's PC) |
| Backup key | `~/.ssh/cue-backup-age.key` on Karan's PC. It's the only key that can decrypt backups and isn't on the server. **Keep a second copy somewhere safe** (a password manager). |

Oracle reclaims an idle Always Free VM when CPU (95th percentile), network
and memory all stay under 20% for 7 days. Watch the instance's Metrics page.

## What runs on it

```
internet ─▶ Caddy :80/:443 (TLS)
              ├─ /auth/v1/*  ─▶ Supabase Auth (cue-auth, 127.0.0.1:9999)  ─┐
              └─ everything else ─▶ Next.js (pm2, user cue) :3000 or :3001 ─┤
                                                                            ├─▶ PostgreSQL 17 (127.0.0.1:5432, db "cue")
systemd timers (cue-cron-*) ─▶ the app's /api/cron/* every 1–5 min          │
nightly cue-backup ─▶ /srv/backups/nightly (+ R2 cue-backups) ◀─────────────┘
every 5 min cue-watch ─▶ an email to the platform admins when any of this stops
Media: new uploads on the server disk (Garage, 127.0.0.1:3900/3902), served at
files.trycue.space by Caddy; older ones in R2 bucket cue-media at media.trycue.space.
See media-storage.md.
```

Before stage 2, the app uses Supabase's database and sign-in instead of the local ones,
and Supabase pg_cron runs the scheduled jobs.

- **Caddy** (`/etc/caddy/Caddyfile`, source in [ops/oracle-vm/Caddyfile](../ops/oracle-vm/Caddyfile)).
  - It terminates HTTPS and redirects `www` to the apex.
  - It compresses responses (zstd/gzip) and caps a request at 1 MiB (webhooks and the old upload route: 5).
  - It sends `/auth/v1/*` to the sign-in server, but only the paths Cue uses. Everything else there
    answers 404: the admin API, passwords, other emails. If a later version of the sign-in library
    needs another path, add it to `@closed` in the Caddyfile.
  - It serves `files.trycue.space`, Cue's media on the server disk (Garage). See
    [media-storage.md](media-storage.md).
  - The certificate comes from Let's Encrypt by **DNS-01 through Cloudflare**, using the token in
    `/etc/caddy/cloudflare.env`. That token can only edit DNS on `trycue.space`, and only from this
    VM's IP. Renewal is automatic.
- **The app** runs as user `cue` (no login, no sudo) under pm2 (`PM2_HOME=/srv/cue/.pm2`).
  The `pm2-cue` systemd unit starts it at boot. `pm2-logrotate` starts new log files every night,
  or at 20 MB, and keeps the last 7 of each.
- **Sign-in**: Supabase Auth v2.199.0 runs as the `cue-auth` systemd service, as user `cueauth`.
  - It's the same server Supabase runs. It keeps its users in the `auth` schema of the `cue` database.
  - It sends the sign-in code email through Resend's SMTP; the template is
    `/etc/caddy/cue-auth-templates/code.html`. A code works once, for 10 minutes.
  - It limits each visitor: 30 codes asked for, 30 codes tried and 30 session renewals at once.
    After those it answers 429, and lets one more through every 2½ minutes (codes asked for), every
    minute (codes tried) or every 2 seconds (renewals). The 30 is fixed in the server; the numbers in
    `05-auth.sh` only set how fast more come. It knows a visitor by the `X-Cue-Client-Ip` header,
    which Caddy sets on every request to `/auth/v1/*` and visitors can't choose.
    Cue's own calls come from 127.0.0.1 and get no header, so they aren't limited. Keep it that way:
    Cue renews everyone's session from this machine, and a 429 on a renewal signs that person out.
    It depends on the line `127.0.0.1 trycue.space` in `/etc/hosts`, which `05-auth.sh` adds.
  - It sends at most 60 emails an hour, for everyone together. One visitor alone gets at most 54 of them.
    All these counts are kept in memory: `sudo systemctl restart cue-auth` starts them again.
  - It signs sessions with an ES256 key, and the app verifies them locally via
    `/auth/v1/.well-known/jwks.json`.
  - Its keys are in `/etc/cue-auth/keys.json`, which also holds the anon key the app uses.
- **PostgreSQL 17** (PGDG packages) listens on localhost only.
  - The app connects as `cue_app`, the owner of the `public` schema.
  - Sign-in connects as `supabase_auth_admin`, the owner of `auth`.
  - Passwords are in `/etc/cue-db/*.pw` (root only).
- **Scheduled jobs**: five systemd timers call the app through Caddy on 127.0.0.1, on the same
  schedule as the old pg_cron jobs. The timers are `cue-cron-publish` (every 5 min),
  `-mailer` (every min), `-automations` (:01 every 5 min), `-reply-desk` (:03 every 5 min) and
  `-media-retention` (hourly at :17).
  The ~5-day token refresh (`/api/cron/keepalive`) still runs from GitHub Actions.
- **Backups**: `cue-backup` runs nightly at 20:30 UTC (02:00 IST).
  - It covers the database (app data plus sign-in users), the roles, and the server's config and secrets.
  - Everything is encrypted with `age` to the backup key on Karan's PC.
  - Copies are kept for 14 days in `/srv/backups/nightly`, and also go to the R2 bucket
    `cue-backups` once `/etc/cue-backup/r2.env` exists.
  - Each run says how it went on Admin > System ("Nightly backup"), also when it fails.
- **Watcher**: `cue-watch` checks all of the above every 5 minutes and emails the platform admins.
  See [Alerts](#alerts).
- **Idle guard**: the `cue-mem-floor` service holds spare RAM so about 30% of memory is in use.
  - Oracle may reclaim an Always Free VM when CPU (95th percentile), network and memory are all
    under 20% for 7 days. Cue alone uses about 8% of the RAM, so all three were under.
  - It gives memory back within 30 s when the app, Postgres or a deploy build need it, and the
    kernel kills it first under memory pressure. It never goes to swap.
  - Check it with `journalctl -u cue-mem-floor -n 5`. Undo it with
    `sudo systemctl disable --now cue-mem-floor`.
  - An OCI Monitoring alarm emails Karan if Oracle's `MemoryUtilization` for the VM stays under 22%
    for an hour.
- **Firewall**: Oracle's security list and the VM's `iptables` both allow only
  22, 80 and 443. Postgres, sign-in, the app ports and pm2 are never public.
- **Hardening**: SSH keys only, no root login, fail2ban on SSH, journald capped at 1 GB.
  Security updates install automatically. When one needs a reboot, it happens at 21:30 UTC (03:00 IST).

Setup scripts, in order: [01-base.sh](../ops/oracle-vm/01-base.sh),
[02-runtime.sh](../ops/oracle-vm/02-runtime.sh), [03-caddy.sh](../ops/oracle-vm/03-caddy.sh),
[04-postgres.sh](../ops/oracle-vm/04-postgres.sh), [05-auth.sh](../ops/oracle-vm/05-auth.sh),
[06-cron.sh](../ops/oracle-vm/06-cron.sh), [07-backup.sh](../ops/oracle-vm/07-backup.sh),
[08-mem-floor.sh](../ops/oracle-vm/08-mem-floor.sh), [09-garage.sh](../ops/oracle-vm/09-garage.sh) (see
[media-storage.md](media-storage.md)) and [10-watch.sh](../ops/oracle-vm/10-watch.sh), the last one once Cue runs
and `sudo cue-backup` has made a backup. Until then the watcher reports that the backup has never run.
Each one is safe to re-run, and keeps existing keys and passwords.

## Files

| Path | What |
|---|---|
| `/srv/cue/shared/.env` | The live environment (owner `cue`, mode 600). **Never in git.** |
| `/srv/cue/shared/.env.stage2` | Stage 2 environment: local database URLs, `NEXT_PUBLIC_SUPABASE_URL=https://trycue.space`, the local anon key. The cutover copies it over `.env`. |
| `/srv/cue/shared/.env.stage1` | Created by the cutover: the stage 1 environment, kept for rollback. |
| `/srv/cue/shared/STAGE` | `2` once stage 2 is live (missing = stage 1). |
| `/srv/cue/releases/<utc>-<sha7>/` | One folder per deploy, last 3 kept. `PUBLIC_ENV` records which environment it was built for. |
| `/srv/cue/current` | Symlink to the live release |
| `/srv/cue/repo.git` | Bare clone the deploys build from |
| `/etc/caddy/cue-upstream.caddy` | Which port gets traffic, or the maintenance page. Rewritten by deploys and the cutover. |
| `/etc/cue-auth/` | Sign-in config (`auth.env`), keys (`keys.json`, `keys.env`), the SMTP password (`smtp.env`) |
| `/etc/cue-db/` | Database passwords, and the Supabase source URL `cue-db-sync` reads from |
| `/etc/cue-backup/` | `recipient.txt` (public backup key); `r2.env` (off-site bucket key, once set up) |
| `/srv/backups/nightly/` | Encrypted nightly backups; `LAST_OK` holds the time of the last good one |
| `/srv/backups/supabase/` | The dumps taken from Supabase during rehearsals and the cutover |
| `/usr/local/bin/cue-deploy` | Deploy script ([source](../ops/oracle-vm/cue-deploy)) |
| `/usr/local/sbin/cue-cutover` | Switch-over script ([source](../ops/oracle-vm/cue-cutover)) |
| `/usr/local/sbin/cue-db-sync` | Copy Supabase into the local database ([source](../ops/oracle-vm/cue-db-sync)) |
| `/usr/local/sbin/cue-backup` | One backup now (written by [07-backup.sh](../ops/oracle-vm/07-backup.sh)) |
| `/usr/local/sbin/cue-mem-floor` | The idle guard (written by [08-mem-floor.sh](../ops/oracle-vm/08-mem-floor.sh)) |
| `/usr/local/lib/cue-watch.mjs` | The watcher ([source](../ops/oracle-vm/cue-watch.mjs), installed by [10-watch.sh](../ops/oracle-vm/10-watch.sh)). It remembers what it told in `/run/cue-watch/state.json`, with a copy in `/var/lib/cue-watch`. |
| `/var/log/caddy/trycue.log` | Access log (rolled at 50 MB, 5 kept) |

## Deploying

Merging to `main` deploys automatically: the
[deploy-vm workflow](../.github/workflows/deploy-vm.yml) first runs every test
([testing.md](testing.md)), then SSHes in as `deploy` and runs
`cue-deploy deploy <sha>`. If a test fails, nothing is deployed. The `deploy`
user's key is locked to that script (forced command): it can only
`deploy <sha>`, `rollback` or `status`.

What `cue-deploy deploy` does:

1. Fetches `main` and checks the commit is on it.
2. Unpacks it into a new release folder, and links the shared `.env` and build cache.
3. Runs `pnpm install --frozen-lockfile`, then `pnpm build`.
4. Starts it on the spare port (3000/3001), and waits for `/api/health` to return 200
   (the app is up and the database answers).
5. Points Caddy at the new port (a graceful reload, so no requests drop). The old
   process stays until no post is being sent to a platform, 8 minutes at most. (One
   that is cut off is sent again about 20 minutes later, so it can be there twice.)
   Then it is stopped, with a 30 s grace period for other work that runs after a response.
6. Keeps this release and the two before it that were live, and deletes the others.

If any step fails, the live release keeps serving and the workflow turns red.

From GitHub, deploys only go forward: a run that carries an older commit than the live one (it waited,
or someone ran it again) changes nothing. Cancelling a run whose deploy has started doesn't stop it: the VM
finishes it.

**A merge only ships the app.** After a change in `ops/oracle-vm/`, install it on the VM by hand,
and keep a copy of the file you replace (`sudo cp -p FILE FILE.bak-<date>`):
- **Caddyfile**: copy it to `/etc/caddy/Caddyfile`, check it, then reload, which drops no requests:
  ```bash
  sudo bash -c 'runuser -u caddy -- env $(cat /etc/caddy/cloudflare.env) caddy validate --config /etc/caddy/Caddyfile'
  sudo systemctl reload caddy
  ```
- **Sign-in settings** (`05-auth.sh`): change the same lines in `/etc/cue-auth/auth.env`, and the
  email in `/etc/caddy/cue-auth-templates/code.html`. Then `sudo systemctl restart cue-auth`.
  Nobody is signed out: the app checks sessions itself, and tries again if a renewal hits the restart.
- **cue-deploy**: `sudo install -m 755 cue-deploy /usr/local/bin/cue-deploy`.
- **Backup** (`07-backup.sh`): run it with `sudo bash`, then `sudo cue-backup` once.
- **Watcher** (`cue-watch.mjs`): see [Alerts](#alerts).

**Database changes still go first.** Before merging code that needs them, apply the schema SQL to the
production database:
- Before stage 2, that's Supabase, as before.
- After stage 2, it's the VM. Copy the file to the VM, then run it there:
  `sudo -u postgres psql -d cue -v ON_ERROR_STOP=1 -c 'set role cue_app' -f file.sql`
- [2026-12-27-response-times.sql](../prisma/manual/2026-12-27-response-times.sql) makes the table for
  the response times on Admin → System. Until it has run, Cue works as before, without those numbers.
- For `prisma db push`, open a tunnel first, then point `DATABASE_URL` at `127.0.0.1:15432` with
  `cue_app`'s password:
  `ssh -L 15432:127.0.0.1:5432 -i ~/.ssh/ssh-key-2026-11-18.key ubuntu@130.210.64.74`

**Rollback**: Actions → deploy-vm → Run workflow → `rollback`, or `sudo cue-deploy rollback`
on the VM. It restarts the newest previous release (already built) and switches to it in seconds:
the line `traffic now on`. The bad copy then finishes the posts it is sending, so the command itself
can take 9 minutes; let it end, or start another rollback if the older release is bad too.
It only picks a release that was live before, was never rolled back, and was built for the current
environment. After the stage 2 switch, older releases still point at Supabase, so for those it says
to deploy an older commit instead.
A rollback doesn't wait for tests. If the bad commit's run is still testing or waiting, cancel that run
in Actions first, or it goes live afterwards. If its deploy has started, just start the rollback: it
waits for the deploy to finish, then undoes it. A deploy or rollback that only waits for posts (step 5) stops
waiting at once, and may cut one off. Look at Admin → Posts → Stuck 10 minutes later. If a post there
is on the platform already, **Release** it, then **Cancel** it under Overdue right away: the publisher
runs every 5 minutes and would send it a second time.

**Deploying without the tests** (GitHub is down, or a test itself is broken and a fix can't wait):
`sudo cue-deploy deploy <sha>` on the VM. The commit has to be on `main`. Keep the terminal open until
the line `starting on`: closing it during the build ends the deploy, and the live site stays as it was.
After that line it finishes by itself.

**Status**: `sudo cue-deploy status` (live release, commit, pm2 list).

## Everyday commands (as `ubuntu`)

```bash
sudo cue-deploy status
sudo cue-cutover check                                       # read-only health/readiness summary
sudo -u cue PM2_HOME=/srv/cue/.pm2 pm2 logs --lines 100      # app logs
sudo -u cue PM2_HOME=/srv/cue/.pm2 pm2 monit                 # live CPU/memory
sudo journalctl -u cue-auth -n 50                            # sign-in server
sudo journalctl -u 'cue-cron-*' --since -1h                  # scheduled jobs (after stage 2)
sudo -u cue node /usr/local/lib/cue-watch.mjs --look         # what is wrong right now, if anything
systemctl list-timers 'cue-*'                                # when jobs and the backup run next
sudo journalctl -u caddy -f                                  # Caddy
sudo tail -f /var/log/caddy/trycue.log                       # requests
sudo -u postgres psql -d cue                                 # database shell (superuser: careful)
sudo fail2ban-client status sshd
```

**Reading the app's log**: each line is a JSON object with a `time`, `level`, `scope` (the part of
Cue) and `message`, the ids it is about, and the error in `err`. Only the few lines Next prints while
it starts, and what Node prints when it crashes, are plain text. The newest warnings and errors,
without their stacks:

```bash
sudo -u cue PM2_HOME=/srv/cue/.pm2 pm2 logs --err --raw --nostream --lines 200 2>&1 |
  jq -cR '(sub("^[-0-9T:]+: (?=\\{)"; "") | fromjson?) // . | del(.. | .stack?)'
```

For one part of Cue, put `| select(.scope? == "publish")` before the last quote. pm2 only shows the
release that runs now. What the one before it wrote is in `/srv/cue/.pm2/logs/`, under the other port.
If the lines begin with a date, an older `cue-deploy` started the release: install the one from the
repo before the next merge.

**Changing an environment variable**: `sudo cue-cutover secret NAME`. Type the value; it isn't
shown or saved in the shell history. It's written to every env file, so the value survives a
cutover or rollback. For `RESEND_API_KEY`, it also becomes the sign-in email password, and the
sign-in server restarts. Then **redeploy** (Run workflow → deploy): `NEXT_PUBLIC_*` values are
built into the app, and a restart alone would keep the old ones.

**Signing in without email** (to check sign-in works): `sudo node /usr/local/share/cue/auth-check.mjs you@example.com`
([source](../ops/oracle-vm/auth-check.mjs)).
It makes a one-time code through the admin API, signs in, opens three pages, then signs out.
It needs stage 2.

## Monthly maintenance (about 15 minutes)

- `sudo apt update && sudo apt upgrade`. Security updates already install themselves daily.
  PostgreSQL minor updates come the same way.
- `sudo caddy upgrade` (keeps the Cloudflare plugin; the apt package is held so apt never replaces it), then `sudo systemctl restart caddy`.
- `sudo npm install -g pm2@latest && sudo -u cue PM2_HOME=/srv/cue/.pm2 pm2 update`.
- Sign-in server: check [supabase/auth releases](https://github.com/supabase/auth/releases).
  To update, change `VER` and `SHA` (the arm64 `.tar.gz` SHA-256 from the release notes) in
  `05-auth.sh` and re-run it. It applies its own migrations on start.
- Check `sudo cat /srv/backups/nightly/LAST_OK`, the disk (`df -h`), memory, and the Oracle Metrics page.
- Check that [is-cue-up](https://github.com/Karanjoshi128/Cue/actions/workflows/watch.yml) still runs.
- Every few months, run a **restore drill** on your PC or a spare database (see below).

## Alerts

Every 5 minutes, `cue-watch` looks at the services, the disks, sign-in, Cue itself and its scheduled jobs.
The platform admins (`PLATFORM_ADMIN_EMAILS`) get:
- one email when something stops. It has to be wrong at two checks in a row, so a restart or a deploy sends
  nothing, and the email comes 5 to 10 minutes after it stopped.
- one a day while it stays that way.
- one when it works again, after three good checks in a row. What comes back within a day has to stay good
  four times as long before the next one, so something that comes and goes isn't an email every half hour.

The eighth email within 24 hours is the last that goes out at once. After it there is one every 3 hours at
most: sign-in codes go through the same Resend account, which sends 100 a day.

| The email says | What it means | What to do |
|---|---|---|
| Cue doesn't answer | `/api/health` fails: the app, its database or Caddy | `sudo cue-deploy rollback` if it began with a deploy. Otherwise `sudo systemctl restart pm2-cue`, which starts the live version again |
| Sign-in doesn't answer | Nobody can sign in | `sudo journalctl -u cue-auth -n 50`, then `sudo systemctl restart cue-auth` |
| *a service* stopped | A systemd unit isn't running: `caddy`, `cue-auth`, `postgresql@17-main`, `garage` or `pm2-cue` | `sudo systemctl status <unit>`, then `sudo systemctl restart <unit>` |
| System disk is 85% full or more, Media disk 80% | A full system disk stops the database. Below 15 GB free on the media disk, uploads go to R2 | `sudo du -xh <disk> --max-depth=3 \| sort -h \| tail -20`, where `<disk>` is `/` or `/srv/garage` |
| *a job* stopped, or has never run | No run for three times its schedule (the backup: 26 hours), and none in the time of one more run after that | `systemctl list-timers 'cue-*'`, `sudo journalctl -u cue-cron-<job> -n 30`, for the backup `sudo journalctl -u cue-backup -n 30` |
| *a job* failed | Its last run failed. Admin > System has the reason too | The same log. For the backup, run `sudo cue-backup` again |
| Cue's own way to sign-in goes through the internet | The `trycue.space` line is gone from `/etc/hosts` | Put it back: `127.0.0.1 trycue.space www.trycue.space` |
| The list of scheduled jobs can't be read | Cue works, but `/api/cron/watch` doesn't, for example after going back to a version without it | Look at the app's log |
| the server was off | No check ran for 20 minutes or more, and the server is back | `last -x \| head` says when it restarted |

```bash
sudo journalctl _SYSTEMD_UNIT=cue-watch.service -n 20         # one line for each check
sudo -u cue node /usr/local/lib/cue-watch.mjs --look         # what is wrong now; sends no email
sudo -u cue node /usr/local/lib/cue-watch.mjs --test         # sends a test email
sudo systemctl stop cue-watch.timer                          # no alerts during work on the server...
sudo systemctl start cue-watch.timer                         # ...until this, or a restart of the server
```

After more than 20 minutes without checks, the first one emails that the server was off. The check from
outside (below) also fails once the watcher is quiet for 15 minutes. For longer work, turn it off as well:
Actions > is-cue-up > Disable workflow.

**When the whole server is down**, it can't send an email. The GitHub workflow
[is-cue-up](../.github/workflows/watch.yml) looks from outside: at Cue, the login page, sign-in, media, the
certificates, and whether the watcher still runs. When it fails for 4 minutes, the run fails, and GitHub emails
the owner of the repository (github.com > Settings > Notifications > Actions). GitHub starts scheduled runs
late, often by hours, so this one is slow. To see that its email arrives, run it by hand with "Fail on purpose".
After 60 days without a commit GitHub switches it off: turn it on again under Actions > is-cue-up > Enable workflow.

To change the watcher, edit [cue-watch.mjs](../ops/oracle-vm/cue-watch.mjs), then copy it to the server with
[10-watch.sh](../ops/oracle-vm/10-watch.sh) and run that script. A deploy doesn't install it.

## Backups and restoring

On Karan's PC (Git Bash, with `age` and `zstd` installed), or on any machine that holds the backup key:

```bash
age -d -i ~/.ssh/cue-backup-age.key cue-YYYYMMDD-HHMMSS.tar.zst.age | zstd -d | tar -x
# gives cue.dump (database), globals.sql (roles), config.tar (env files, keys, Caddy)
```

To restore onto a rebuilt VM:
1. Run setup scripts 01–07. `05-auth.sh` also writes the line in `/etc/hosts` that sign-in depends on.
2. `sudo -u postgres psql -f globals.sql` (roles; errors for roles that already exist are fine).
3. Recreate the database: `sudo -u postgres dropdb cue`, then `sudo -u postgres createdb -O cue_app cue`.
4. `sudo -u postgres pg_restore -d cue cue.dump`.
5. Put the files from `config.tar` back in place, so the same keys and passwords are used.
6. Restart `cue-auth` and redeploy.
7. Run `sudo cue-backup` once, then `10-watch.sh`, so that somebody hears of it when something stops.

A drill on 26 Nov 2026 restored a backup into a scratch database in 1 s with identical row counts.

**Off-site copy** (needed before stage 2):
1. In Cloudflare → R2, create a bucket `cue-backups`, private, with no public access and no custom domain.
2. Create an R2 API token: **Object Read & Write**, scoped to `cue-backups` only.
3. On the VM, create `/etc/cue-backup/r2.env` (root, mode 600):
   ```
   R2_ACCOUNT_ID=<the Cloudflare account id>
   R2_BACKUP_KEY_ID=<token access key id>
   R2_BACKUP_SECRET=<token secret>
   ```
4. Then run `sudo cue-backup`; it should print `off-site: r2:cue-backups/...`.
5. Optionally, add a lifecycle rule on the bucket to delete objects after 30 days.

## Switching over

### Before either stage

- **Missing values.** Vercel stores these as "sensitive", so they can't be read back; get them
  from each service. Set each one with `sudo cue-cutover secret NAME`.
  - `RESEND_API_KEY`: a new key from Resend. It's needed for sign-in codes, invites, alerts and the admin mailer.
  - `LINKEDIN_PAGES_CLIENT_ID` and `LINKEDIN_PAGES_CLIENT_SECRET`: LinkedIn developer portal → the Pages app → Auth.
  - Optional: `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`, only needed to re-verify the webhook in Meta.
  - Optional: `PLATFORM_ADMIN_EMAILS`. If it's unset, only the default admin can open `/admin`.
- Merge the PR that adds `/api/health` and the deploy workflow, so deploys run on every merge.
- Set up the off-site backup (see [Backups and restoring](#backups-and-restoring)).
- `sudo cue-cutover check` must end with `== ready`.

### Stage 1 only (app on the VM, data still on Supabase)

`sudo cue-cutover dns vm`. Within a few minutes, all traffic, cron calls and webhooks reach the VM.
To go back: `sudo cue-cutover dns vercel`. Both hosts use the same database, so nothing is lost
either way.

### Stage 2 (everything on the VM): `sudo cue-cutover stage2`

Downtime is about 10 minutes; the site shows "Cue is moving to its new server". Pick a time with
no posts scheduled in the next 15 minutes. The script stops at the first error.

1. Maintenance page on (sign-in stays up).
2. DNS to the VM, if it isn't there already.
3. The Supabase pg_cron `cue-*` jobs are paused (`active = false`; nothing is deleted).
4. Waits 5 minutes, so DNS caches expire and in-flight jobs finish. Writes that still arrive through
   Vercel in this window are included in the next step.
5. `cue-db-sync final`: a fresh copy of the database and the sign-in users from Supabase. Every
   table's row count is compared, and the script stops if any differ.
6. Backup.
7. The environment is swapped to `.env.stage2`, and `main` is rebuilt. If the build fails, it
   switches back to Supabase on its own.
8. The VM's cron timers are switched on.
9. Smoke test: the sign-in server, home, login, health, and one publish run.

Then:
- Sign in at https://trycue.space/login and **check that the email code arrives**.
- Open the calendar, upload a file, and watch the next `cue-cron-publish` run
  (`journalctl -u cue-cron-publish -f`).
- Merge the privacy page PR. Supabase and Vercel come off its processor list.
- Everyone signs in once more. Sessions aren't copied, because the new server signs them with
  new keys. Accounts, workspaces and connected social accounts are unchanged.

**Rollback**: `sudo cue-cutover rollback`. It turns the maintenance page and the VM timers off,
backs up the VM database, rebuilds on the stage 1 env, and turns Supabase pg_cron back on.
DNS stays on the VM (stage 1). **Anything written on the VM after the switch isn't copied back to
Supabase.** It's in the backup the rollback takes, so roll back soon or not at all.

**After stage 2**:
- Leave Supabase as it is for a couple of weeks, as a fallback. On the free plan it pauses itself
  after 7 days without traffic. A rollback after that needs it resumed first, in the Supabase dashboard.
- Vercel still builds every merge, and its `*.vercel.app` URLs still write to Supabase. Once
  stage 2 has settled, disconnect the Git repository in Vercel (Project → Settings → Git), or
  delete the project.
- The keepalive workflow's "keep Supabase warm" step no longer matters; its token refresh still does.

## Later: Cloudflare proxy in front (optional hardening)

Once the VM has run stably for a few days:

1. Cloudflare → Security → WAF → custom rule "Machine callers", action **Skip**
   (skip Security Level, Browser Integrity Check and the remaining custom rules):
   ```
   starts_with(http.request.uri.path, "/api/cron/") or starts_with(http.request.uri.path, "/api/v1/") or starts_with(http.request.uri.path, "/api/webhooks/") or starts_with(http.request.uri.path, "/api/mcp") or starts_with(http.request.uri.path, "/api/oauth/") or starts_with(http.request.uri.path, "/.well-known/")
   ```
2. Keep **Bot Fight Mode off**: it can't skip paths and would block publishing.
3. In the Caddyfile, trust Cloudflare's ranges so logs and rate limits see real
   visitor IPs (`trusted_proxies` + `client_ip_headers CF-Connecting-IP`). Do this **before**
   step 4: otherwise everyone behind one Cloudflare address shares one sign-in limit. The app
   reads the visitor's address from the last `X-Forwarded-For` value, which would be Cloudflare's:
   make `cue-deploy` write `reverse_proxy … { header_up X-Forwarded-For {client_ip} }`.
   In Cloudflare → Network, set **Pseudo IPv4** to "Overwrite Headers". Behind Cloudflare the site
   also gets IPv6 visitors, and one of those can use a new address for every try.
4. Turn the `@` and `www` records orange (proxied). SSL mode is already Full (strict),
   and Caddy's Let's Encrypt certificate keeps working behind the proxy.
5. Then limit ports 80/443 to Cloudflare's IP ranges in both firewalls.

Limits behind the proxy: 100 s per request and 100 MB request bodies. The scheduled jobs call
the app on 127.0.0.1, so the proxy never sees them.
