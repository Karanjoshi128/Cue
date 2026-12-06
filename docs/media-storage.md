# Media storage

Cue keeps uploaded images, videos and documents in two stores of its own. Since
4 Dec 2026, new uploads go to a disk on Cue's server. Cloudflare R2 holds the
older uploads and takes new ones whenever the disk can't.

| | Server disk | R2 |
|---|---|---|
| What | [Garage](https://garagehq.deuxfleurs.fr) v2.6.0, an S3-compatible server, on the 100 GB block volume `cue-media` attached to `cue-prod-01` | Cloudflare R2 bucket (the `R2_*` env vars) |
| Public URL | `https://files.trycue.space/<key>` | `https://media.trycue.space/<key>` (older rows: `pub-….r2.dev`) |
| Free space | about 97 GB (Oracle Always Free block storage) | 10 GB free tier |
| Gets new uploads | yes, while it answers and has 15 GB free | only as the fallback |
| Email images (admin mailer) | no | always |

A media row's URL says which store its file is in, so reads, deletes, video
retention and plan usage all follow the URL (`cueMediaLocation` in
[src/lib/storage.ts](../src/lib/storage.ts)). Nothing is copied between stores.

## How an upload picks a store

`uploadStorage()` checks the disk at most every 30 seconds:

1. The S3 API answers a bucket check within 3 seconds.
2. With `MEDIA_DISK_PATH` set, the disk has at least `MEDIA_DISK_MIN_FREE_GB` (default 15) free.

If both pass, the upload goes to the disk, otherwise to R2. The disk's own quota is 85 GiB, which leaves room for Garage's database. With 15 GB free required, uploads move to R2 at about 82 GiB used, before that quota is reached. **Admin → Platform → Media storage** shows where uploads are going now, how full the disk is, and how much each store holds. A second bar shows how much of Cloudflare's free R2 storage the R2 bucket takes (`R2_FREE_TIER_GB`, default 10). It lists the bucket at most every 10 minutes, so the count can be up to 10 minutes old.

## On the server

Everything is in [ops/oracle-vm/09-garage.sh](../ops/oracle-vm/09-garage.sh), installed as
`/usr/local/sbin/cue-garage-setup`:

- **The volume** is ext4, label `cue-media`, mounted at `/srv/garage` by UUID with `nofail`. If it's ever missing, the VM still boots. Garage then stays down (`RequiresMountsFor`), and uploads go to R2.
- **Garage** runs as the `garage` systemd service, user `garage`. It has a single node with one copy, and fsync is on for data and metadata. The config is `/etc/garage.toml` (it holds secrets: root:garage 0640) and is in the nightly encrypted backup. It listens on loopback only:

  | Port | What |
  |---|---|
  | 3900 | S3 API |
  | 3901 | RPC |
  | 3902 | website (public reads) |
  | 3903 | admin API |

- **Bucket `cue-media`**, quota 85 GiB, website access on. CORS allows `PUT`/`GET`/`HEAD` from `https://trycue.space` with the `content-type` header.
- **Key `cue-app`**: read and write on `cue-media`, nothing else. Its ID and secret are in `/srv/cue/shared/.env` (`cue-garage-setup app-env`).
- **Caddy** serves `files.trycue.space` (Caddyfile). The DNS record is an A record to the VM, DNS only, because Cloudflare's proxy terms restrict serving video:
  - `GET`/`HEAD` without credentials go to the website endpoint. It serves objects only, never listings. A found file is cached for a year (`immutable`); keys never change.
  - A presigned `PUT`, and the CORS preflight, go to the S3 API. The Host header passes through unchanged, because it is signed.
  - Anything else from outside gets 403. Cue's server talks to the S3 API on `127.0.0.1:3900` directly.

App env (`/srv/cue/shared/.env`):

```
MEDIA_DISK_ENDPOINT=https://files.trycue.space        # browsers upload here (presigned URLs)
MEDIA_DISK_INTERNAL_ENDPOINT=http://127.0.0.1:3900    # Cue's server uses this
MEDIA_DISK_REGION=garage
MEDIA_DISK_BUCKET=cue-media
MEDIA_DISK_ACCESS_KEY_ID=...
MEDIA_DISK_SECRET_ACCESS_KEY=...
MEDIA_DISK_PUBLIC_URL=https://files.trycue.space
MEDIA_DISK_PATH=/srv/garage                            # for the free-space check
# MEDIA_DISK_MIN_FREE_GB=15
```

Without `MEDIA_DISK_*`, uploads go to R2 as before. Removing the lines and restarting
the app (`sudo cue-deploy deploy <sha>`) is the way back. Files already on the disk
stay readable as long as Garage and Caddy run.

Measured on 4 Dec 2026, from the server:

| | Server disk | R2 |
|---|---|---|
| Upload (200 MB) | 49 MB/s | 30–40 MB/s |
| Metadata check (HEAD), median | 3 ms | 415 ms |
| Public read | 59–76 MB/s | 32 MB/s cold, faster once Cloudflare caches it |

## Everyday commands (on the server)

```bash
sudo garage status                 # node up, disk space
sudo garage bucket info cue-media  # size, object count, quota
systemctl status garage
sudo journalctl -u garage -n 50
df -h /srv/garage
```

## Backups

The disk holds the only copy of what's on it. Oracle keeps block volumes replicated
inside the data centre. That doesn't cover deleting the wrong thing, or the volume
itself being lost. Keep a block volume backup policy on `cue-media` in the Oracle
console. Always Free allows 5 volume backups in total, so a weekly backup kept for
4 weeks fits. Videos are deleted 7 days after they go live anyway
([media-retention.md](media-retention.md)).

## Testing

[scripts/e2e-media-disk.ts](../scripts/e2e-media-disk.ts) runs Cue's own code against
the real disk from a PC. It covers:

- the upload choice;
- the presigned upload through `files.trycue.space`;
- public reads and range requests;
- the size check and plan usage;
- deleting unused files;
- the retention job;
- the fallback to R2 when the disk is down, nearly full, or not set up.

It needs a local test database and a throwaway Garage key, and it deletes what it uploads. Setup:

```bash
# on the server: a temporary key (delete it afterwards: garage key delete --yes cue-localtest)
sudo garage key create cue-localtest && sudo garage bucket allow --read --write cue-media --key cue-localtest
# on the PC: the disk's S3 API through a tunnel
ssh -N -L 13900:127.0.0.1:3900 ubuntu@130.210.64.74
```

Then run it with the env shown at the top of the script. To test browser uploads from
a local dev server, add its origin to the bucket's CORS for the duration. Then run
`cue-garage-setup cors` to put CORS back.
