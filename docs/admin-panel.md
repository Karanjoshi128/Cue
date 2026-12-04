# Platform admin panel

`/admin` is for whoever runs Cue. It covers every workspace at once. It is
separate from a workspace's own "Admin" role, which only manages that one
workspace.

## Who can open it

- The emails in `PLATFORM_ADMIN_EMAILS` (comma-separated). When that variable is
  not set, the default is `joshikaran0008@gmail.com` (`src/lib/platform-admin.ts`).
  Setting it to an empty value switches the panel off for everyone.
- You sign in the normal way (email code). The panel checks the signed-in email
  on every page, every data loader and every action, not just in the layout.
- Everyone else gets the ordinary 404, so the panel doesn't advertise itself.
  It is also `noindex`.
- Platform admins see an **Admin panel** item in the account menu.

## What's in it

| Page | What you can do |
| --- | --- |
| Overview | **Needs attention** first: failed, stuck and overdue posts, accounts that need a reconnect, a paused or silent publisher, videos the clean-up couldn't delete. Each line links to where it's fixed. Then totals, new signups (7 days, against the week before), posts published / failed / scheduled, each with a 14-day trend line (hover a day for its count), publisher health, success rate per platform, newest workspaces, recent admin actions. |
| Workspaces | Search by name, member email or ID (anyone with access, not only people working in it now); filter active / suspended / being deleted and by plan; sort by name, members, clients or created; export CSV. |
| Workspace detail | Plan and usage against limits; feature switches; **notes**; members (change role in this workspace, ban, remove); clients and connected accounts with token health; API keys (revoke); own storage (re-test, disconnect); recent posts; an **Activity** timeline (admin actions alongside the workspace's own: people joining, clients and accounts added, API keys made or revoked, posts published and failed per day). **View as admin** and **Suspend / Unsuspend** (or **Restore** while it waits to be deleted) at the top; **Delete** and **Delete now** in the Danger zone at the bottom. Copy buttons for the ID and emails. |
| Users | Everyone, with workspace and plan, role, early access, last active, ban state. Ban, unban, change role, remove; export CSV. |
| Accounts | Every connected LinkedIn / Instagram / YouTube account. "Needs attention" lists expired, expiring and failing ones. |
| Posts | Failed (retry), stuck mid-publish (release), overdue with the reason each is held, next 24 hours (cancel). Tick rows (or the header box for the whole page) to retry, release or cancel up to 100 at once; ones that can't be done are skipped and counted. |
| API keys | Every key, how often it's used, revoke. |
| Storage | Workspaces using their own bucket: re-test, disconnect. Hidden while own storage is off for everyone (see below). |
| Audit log | Every action taken in the panel, in plain words ("Changed plan: Free → Pro"), with who, when and why; the raw action key stays under it for searching. Filter by area and by admin; search also finds names and emails kept in the details (a deleted workspace's name). Export CSV. Never edited; survives deletions. |
| Themes | Pick the site theme for every page at once. Only the everyday look is left since Diwali was removed on 28 Nov 2026. |
| Mailer | Marketing email to contacts you add or import: campaigns, templates, contacts, Resend sending accounts, the do-not-email list. See `docs/mailer.md`. |
| Platform | Pause all publishing; the announcement banner; the publisher, automations and clean-up heartbeats; media storage (where new uploads go, disk space, what each store holds; see `docs/media-storage.md`); who the platform admins are. |

**Search everything:** press **Ctrl K** (⌘K on a Mac) or **/** anywhere in the
panel, or click the search box in the header. Type a workspace name, an email,
an account name, an API key prefix, or paste any ID (a workspace, user,
account, key, post or post-target ID) and press Enter to open the workspace it
belongs to. It also jumps between the panel's pages.

## What the switches actually do

- **Suspend a workspace.** Members land on a "workspace suspended" page with
  your reason. Its API keys get `403`. Its scheduled posts don't publish. On
  unsuspend, posts that came due in the meantime go out on the next run.
- **Ban a user.** They land on an "access paused" page. API keys that act as
  them get `403`. Their posts and data stay.
- **Pause publishing.** The every-5-minutes run skips everything and "Post now"
  is refused. Every member sees a notice. On resume, overdue posts go out on the
  next run.
- **Notes.** Free text on a workspace that only platform admins see: deals,
  promises, support history. A note is stored as an audit entry
  (`workspace.note`), so it keeps its author and time and can't be edited or
  deleted.
- **Exports.** Workspaces, Users and the Audit log have **Export CSV**, with
  the page's current search and filters. Exports are platform-admin only, and
  each one is logged (`export.workspaces`, `export.users`, `export.audit`)
  because it takes people's data out of Cue. Cells that a spreadsheet would run
  as a formula are prefixed with `'`.
- **Plans (tiers).** Free, Pro and Agency for customers; Unlimited is internal,
  for Cue's own or comped workspaces (limits in `src/lib/plans.ts`).
  - The plan belongs to the workspace: everyone in it shares the tier.
  - A new workspace starts on **Free** (`SIGNUP_PLAN`). Workspaces that existed
    on 27 Nov 2026 moved from Unlimited to **Pro**
    (`prisma/manual/2026-11-27-plan-tiers.sql`).
  - Change a plan on the **Users** page (the person's current workspace) or on
    the workspace's own page. Either way a dialog asks first, with an optional
    reason (for example the invoice it was paid by). Every change is in the
    audit log with from, to and the reason.
    Moving down past current usage removes nothing; the message lists what's
    over, and adding more is refused until usage comes down.
  - Limits are checked when a member adds a client, invites someone, creates a
    post or an API key, or uploads to Cue's bucket.
  - Storage counts the real file sizes. Each upload link is locked to the size
    that was checked, and sizes are read back from the bucket when a post is
    saved.
  - A workspace's own bucket isn't counted.
  - Members see their plan and usage in Settings, and the plan as a tag next to
    their name in Settings → Account.
- **Roles.** On a workspace's page, the role select changes the person's role
  **in that workspace**. Someone in several workspaces keeps their role
  everywhere else. On the Users page it changes the role in the workspace they
  are working in now.
- **Feature switches.** These are API access, own storage, and connecting
  LinkedIn, Instagram and YouTube.
  - Everything is on by default.
  - Switching off own storage sends uploads back to Cue's bucket.
  - **Own storage is off for everyone since 4 Dec 2026** (`OWN_STORAGE_ENABLED`
    in `src/lib/own-storage.ts`). Settings doesn't offer it, its help guide is
    hidden, the server actions refuse it, and its switch isn't shown here. No
    workspace had connected a bucket. Set the flag to `true` to bring it back.
  - Switching off a platform stops new connections. Accounts already connected
    keep publishing.
- **View as admin.**
  - It opens the app exactly as that workspace's admin sees it, **read-only**,
    for 30 minutes, with a banner and an **Exit view** button.
  - It's a signed, httpOnly cookie tied to your email.
  - Every Server Action and every write route refuses it, so nothing can be
    changed by accident.
  - Starting and stopping it are logged.
- **Delete a workspace.**
  - You must type its exact name and give a reason.
  - It isn't deleted straight away. It's suspended at once (members locked
    out with "This workspace is scheduled for deletion.", API keys refused,
    nothing publishes) and deleted for good **30 days** later.
  - Until then **Restore** puts it back as it was: active, or still suspended
    with its old reason if it was suspended before.
  - The hourly clean-up job (`/api/cron/media-retention`, the VM's
    `cue-cron-media-retention` timer) deletes due workspaces, a few per run.
    The audit log names the admin as `system`.
  - **Delete now** deletes a waiting workspace at once, for an owner who wants
    their data gone. It needs a sign-in in the last 15 minutes (like GitHub's
    sudo mode); otherwise the dialog offers "Sign in again" and brings you
    back. The time comes from the session token's `amr` claim.
  - Deleting removes the workspace and its members, clients, accounts, posts,
    API keys, storage settings and history, and the media it kept in Cue's
    bucket. A workspace's own bucket is left alone. People who also belong to
    another workspace keep their account.
  - A workspace that a platform admin belongs to can't be deleted, and the
    clean-up job skips one an admin joined after it was scheduled.
  - The audit log keeps the record.
- **Site theme.**
  - It changes every page at once for everyone: the public site, sign-in and the
    app. Each person keeps their own light or dark setting; the theme restyles
    both.
  - The **Diwali** theme (marigold palette, lamps, rangoli) ran in November 2026
    and was removed on 28 Nov 2026 (PR #22). Only the everyday look is left.
  - The change applies straight away, including the static marketing pages. The
    theme is cached, and the switch clears the cache.
  - Each change is logged as `platform.theme`.
  - To add a theme: add an entry to `src/lib/site-themes.ts`, then add its
    tokens under `:root[data-skin="<key>"]` (and the `.dark` version) in
    `src/app/globals.css`. Any decoration beyond colour goes in
    `src/components/fx/site-theme-decor.tsx`.

## Data and deploy

All schema changes are additive:
- new nullable or defaulted columns on `Workspace`, `User`, `ApiKey`,
  `MediaAsset` and `PostTarget`;
- new tables `AdminAuditLog`, `PlatformSettings` and `CronHeartbeat`.

Run the push **before** deploying the code, because the app reads the new
columns on every request:

```bash
pnpm prisma db push
```

The publisher heartbeat fills in after the first run of the new code. Until
then the overview shows "No runs recorded yet".

**Site themes (added Nov 2026)** add one column, `PlatformSettings.siteTheme`,
which defaults to `"default"`. Run `pnpm prisma db push` before deploying this
code too: the app and admin layouts read every `PlatformSettings` column. The
root layout falls back to the everyday look if the column can't be read.

**Scheduled deletion (added 4 Dec 2026)** adds one nullable column,
`Workspace.deleteAt`. Run `prisma/manual/2026-12-04-workspace-delete-at.sql`
on the server **before** deploying the code:

```bash
sudo -u postgres psql -d cue -c 'set role cue_app' -f 2026-12-04-workspace-delete-at.sql
```

## Not included

- **Payments.** Plans are assigned by hand here. Charging for them would need a
  billing provider (Stripe or similar) wired to `Workspace.plan`.
- **Emailing workspaces** (for example, "reconnect your account"). The panel
  shows who needs it; tell them directly or use the announcement banner.
- **Storage usage before this release.** File sizes are recorded from this
  release on, so older uploads aren't counted.
- **Uploads never attached to a post.** They're stored but not counted, since
  sizes are recorded when a post is saved.
