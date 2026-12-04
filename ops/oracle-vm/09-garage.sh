#!/usr/bin/env bash
# Cue's own media storage on cue-prod-01: Garage (self-hosted, S3-compatible)
# on the 100 GB block volume "cue-media", served at https://files.trycue.space.
# See docs/media-storage.md.
#
# - The volume is formatted ext4 (label cue-media) and mounted at /srv/garage
#   by UUID with nofail: if it's ever missing, the VM still boots and Garage
#   (RequiresMountsFor) stays down instead of writing to the boot disk. The
#   app then sends new uploads to R2.
# - Garage, single node (replication_factor 1), runs as user `garage`. It
#   listens on loopback only: S3 API 127.0.0.1:3900, RPC :3901, public
#   website endpoint :3902, admin API :3903. Caddy fronts it (Caddyfile).
# - Bucket `cue-media`. Key `cue-app` (the app's) may read and write. Website
#   access is on, so objects are public at https://files.trycue.space/<key>.
#   A quota keeps room on the disk for Garage's own database.
#
# Usage, as root:
#   09-garage.sh setup <device>   disk, binary, service, bucket, key (safe to re-run;
#                                 never formats a disk that has anything on it)
#   09-garage.sh cors             browser uploads from https://trycue.space
#   09-garage.sh app-env          adds the MEDIA_DISK_* lines to the app's .env
#                                 (then `cue-deploy deploy <sha>` to restart it)
set -euo pipefail

VERSION=v2.6.0
# From https://garagehq.deuxfleurs.fr/_releases.json; the same binary is in the
# official Docker image dxflrs/garage:v2.6.0 (linux/arm64), checked 4 Dec 2026.
SIZE=67091096
SHA256=529903efab83da4a0284e66891edcec6491af26e2dacca148f860245d39e7ff4
MNT=/srv/garage
BUCKET=cue-media
KEY=cue-app
QUOTA=85GiB
APP_ENV=/srv/cue/shared/.env
PUBLIC=https://files.trycue.space
ORIGIN=https://trycue.space

g() { /usr/local/bin/garage -c /etc/garage.toml "$@"; }

setup() {
  local dev=${1:?usage: 09-garage.sh setup <block device of the cue-media volume>}
  dev=$(readlink -f "$dev")

  # 1. The disk
  if [ -z "$(blkid -s TYPE -o value "$dev" || true)" ]; then
    [ "$(lsblk -nro NAME "$dev" | wc -l)" = 1 ] || { echo "$dev has partitions; not formatting it"; exit 1; }
    [ -z "$(wipefs -n "$dev")" ] || { echo "$dev has data signatures; not formatting it"; exit 1; }
    mkfs.ext4 -q -L cue-media -m 1 "$dev"
  fi
  [ "$(blkid -s TYPE -o value "$dev")" = ext4 ] || { echo "$dev isn't ext4; stopping"; exit 1; }
  local uuid; uuid=$(blkid -s UUID -o value "$dev")
  install -d -m 755 "$MNT"
  grep -q "UUID=$uuid" /etc/fstab || echo "UUID=$uuid $MNT ext4 defaults,_netdev,nofail,noatime 0 2" >> /etc/fstab
  systemctl daemon-reload
  mountpoint -q "$MNT" || mount "$MNT"
  mountpoint -q "$MNT" || { echo "$MNT didn't mount"; exit 1; }

  # 2. The binary, checked against the pinned size and hash
  if ! /usr/local/bin/garage --version 2>/dev/null | grep -q "garage $VERSION "; then
    local tmp; tmp=$(mktemp -d)
    curl -fsSL -o "$tmp/garage" "https://garagehq.deuxfleurs.fr/_releases/$VERSION/aarch64-unknown-linux-musl/garage"
    [ "$(stat -c %s "$tmp/garage")" = "$SIZE" ] || { echo "garage download has the wrong size"; exit 1; }
    echo "$SHA256  $tmp/garage" | sha256sum -c --quiet -
    install -m 755 "$tmp/garage" /usr/local/bin/garage
    rm -rf "$tmp"
  fi

  # 3. User, folders, config (secrets generated once, never printed)
  id garage >/dev/null 2>&1 || useradd --system --home-dir "$MNT" --no-create-home --shell /usr/sbin/nologin garage
  install -d -o garage -g garage -m 750 "$MNT/meta" "$MNT/data"
  if [ ! -s /etc/garage.toml ]; then
    ( umask 027
      cat > /etc/garage.toml <<EOF
# Written by ops/oracle-vm/09-garage.sh. Holds secrets: root:garage 0640.
metadata_dir = "$MNT/meta"
data_dir = "$MNT/data"
db_engine = "lmdb"
# One node, one copy: write to disk before saying "stored".
metadata_fsync = true
data_fsync = true
metadata_auto_snapshot_interval = "6h"
replication_factor = 1
# Photos and videos are already compressed.
compression_level = "none"

rpc_bind_addr = "127.0.0.1:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"

[s3_api]
s3_region = "garage"
api_bind_addr = "127.0.0.1:3900"
root_domain = ".s3.garage.internal"

[s3_web]
bind_addr = "127.0.0.1:3902"
root_domain = ".web.garage.internal"
index = "index.html"

[admin]
api_bind_addr = "127.0.0.1:3903"
admin_token = "$(openssl rand -hex 32)"
EOF
    )
    chown root:garage /etc/garage.toml
    chmod 640 /etc/garage.toml
  fi

  cat > /etc/systemd/system/garage.service <<EOF
# Written by ops/oracle-vm/09-garage.sh
[Unit]
Description=Garage, Cue's media storage (S3 API, files.trycue.space)
After=network-online.target
Wants=network-online.target
RequiresMountsFor=$MNT

[Service]
User=garage
Group=garage
Environment=RUST_LOG=garage=info
ExecStart=/usr/local/bin/garage -c /etc/garage.toml server
Restart=always
RestartSec=5
LimitNOFILE=42000
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$MNT
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now garage
  systemctl restart garage
  for _ in $(seq 30); do g status >/dev/null 2>&1 && break; sleep 1; done
  g status >/dev/null

  # 4. Cluster layout: this one node holds everything
  if g layout show | grep -q "NO ROLE ASSIGNED\|No nodes currently have a role"; then
    local node; node=$(g node id -q | cut -d@ -f1)
    g layout assign -z mumbai -c 90G "$node"
    g layout apply --version "$(( $(g layout show | sed -n 's/.*[Cc]urrent cluster layout version: \([0-9]*\).*/\1/p') + 1 ))"
  fi

  # 5. Bucket and the app's key
  g bucket info "$BUCKET" >/dev/null 2>&1 || g bucket create "$BUCKET"
  g key info "$KEY" >/dev/null 2>&1 || g key create "$KEY" >/dev/null
  g bucket allow --read --write "$BUCKET" --key "$KEY" >/dev/null
  g bucket website --allow "$BUCKET" >/dev/null
  g bucket set-quotas "$BUCKET" --max-size "$QUOTA" >/dev/null
  g status
  g bucket info "$BUCKET" | grep -iE "bucket|size|quota|website|$KEY" || true
}

# PutBucketCors goes through the S3 API, with the key made bucket owner just
# for this call. Uses the app's own AWS SDK.
cors() {
  g bucket allow --owner "$BUCKET" --key "$KEY" >/dev/null
  trap 'g bucket deny --owner "$BUCKET" --key "$KEY" >/dev/null' EXIT
  local info; info=$(g key info --show-secret "$KEY")
  KEY_ID=$(awk -F': *' '/Key ID/ {print $2; exit}' <<<"$info") \
  KEY_SECRET=$(awk -F': *' '/Secret key/ {print $2; exit}' <<<"$info") \
  BUCKET=$BUCKET ORIGIN=$ORIGIN NODE_PATH=/srv/cue/current/node_modules \
  node -e '
    const { S3Client, PutBucketCorsCommand, GetBucketCorsCommand } = require("@aws-sdk/client-s3");
    const s3 = new S3Client({ region: "garage", endpoint: "http://127.0.0.1:3900", forcePathStyle: true,
      credentials: { accessKeyId: process.env.KEY_ID, secretAccessKey: process.env.KEY_SECRET } });
    (async () => {
      await s3.send(new PutBucketCorsCommand({ Bucket: process.env.BUCKET, CORSConfiguration: { CORSRules: [{
        AllowedOrigins: [process.env.ORIGIN], AllowedMethods: ["PUT", "GET", "HEAD"],
        AllowedHeaders: ["content-type"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 }] } }));
      const r = await s3.send(new GetBucketCorsCommand({ Bucket: process.env.BUCKET }));
      console.log(JSON.stringify(r.CORSRules));
    })().catch((e) => { console.error(e.name, e.message); process.exit(1); });'
}

app_env() {
  grep -q '^MEDIA_DISK_BUCKET=' "$APP_ENV" && { echo "MEDIA_DISK_* already in $APP_ENV"; return; }
  local info; info=$(g key info --show-secret "$KEY")
  {
    echo ""
    echo "# Cue's own media storage: Garage on the cue-media volume (ops/oracle-vm/09-garage.sh)"
    echo "MEDIA_DISK_ENDPOINT=$PUBLIC"
    echo "MEDIA_DISK_INTERNAL_ENDPOINT=http://127.0.0.1:3900"
    echo "MEDIA_DISK_REGION=garage"
    echo "MEDIA_DISK_BUCKET=$BUCKET"
    echo "MEDIA_DISK_ACCESS_KEY_ID=$(awk -F': *' '/Key ID/ {print $2; exit}' <<<"$info")"
    echo "MEDIA_DISK_SECRET_ACCESS_KEY=$(awk -F': *' '/Secret key/ {print $2; exit}' <<<"$info")"
    echo "MEDIA_DISK_PUBLIC_URL=$PUBLIC"
    echo "MEDIA_DISK_PATH=$MNT"
  } >> "$APP_ENV"
  echo "added MEDIA_DISK_* to $APP_ENV; restart the app with: cue-deploy deploy <sha>"
}

case "${1:-}" in
  setup) setup "${2:-}" ;;
  cors) cors ;;
  app-env) app_env ;;
  *) sed -n '2,22p' "$0"; exit 1 ;;
esac
