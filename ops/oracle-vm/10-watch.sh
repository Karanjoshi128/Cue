#!/usr/bin/env bash
# The watcher on cue-prod-01: every 5 minutes cue-watch.mjs looks at the
# services, the disks and the scheduled jobs, and emails the platform admins
# (PLATFORM_ADMIN_EMAILS, through Resend) when one stops and when it is back.
# See "Alerts" in docs/oracle-vm-runbook.md. Safe to re-run.
#
# Run it last, when Cue runs and a backup was made with the cue-backup of
# 07-backup.sh (`sudo cue-backup`): a job that never ran is a problem to it.
#
# It installs the cue-watch.mjs that lies next to it:
#   scp ops/oracle-vm/{10-watch.sh,cue-watch.mjs} VM:/tmp/ && ssh VM sudo bash /tmp/10-watch.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
node --check "$here/cue-watch.mjs"
install -m 644 "$here/cue-watch.mjs" /usr/local/lib/cue-watch.mjs

cat > /etc/systemd/system/cue-watch.service <<'EOF'
[Unit]
Description=Cue watcher: emails the admins when something stops
After=network-online.target

[Service]
Type=oneshot
User=cue
Group=cue
# It remembers in /run/cue-watch/state.json, which works on a full disk, and
# keeps a copy in /var/lib/cue-watch for after a restart of the server.
RuntimeDirectory=cue-watch
RuntimeDirectoryPreserve=yes
StateDirectory=cue-watch
ExecStart=/usr/bin/node /usr/local/lib/cue-watch.mjs
TimeoutStartSec=120
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
EOF
cat > /etc/systemd/system/cue-watch.timer <<'EOF'
[Unit]
Description=Cue watcher, every 5 minutes

[Timer]
OnCalendar=*:4/5
AccuracySec=1s
Persistent=false

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now cue-watch.timer >/dev/null
systemctl start cue-watch.service
journalctl -u cue-watch -n 3 --no-pager -o cat
systemctl list-timers cue-watch.timer --no-pager --no-legend
echo "== done"
