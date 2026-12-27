# Tests

Every pull request runs all of these on GitHub ([tests.yml](../.github/workflows/tests.yml)). A merge to
`main` runs them again, and [deploy-vm](../.github/workflows/deploy-vm.yml) only deploys once they pass.

| Command | What it checks | Takes |
|---|---|---|
| `pnpm lint` | Code rules (ESLint) | 20 s |
| `pnpm typecheck` | Types (TypeScript) | 40 s |
| `pnpm test` | 27 suites, about 1,370 checks: publishing, "Post now", approvals, the Queue, billing, automations, the API and connector, request limits, time limits, the mobile API, alerts, response times, the server's log, media clean-up, the help guides, the deploy script, the server's watcher and its backup | 1 min |
| `pnpm test:browser` | The production build in Chromium: public pages, signing in, every page of the app and admin panel on a computer and a phone, connecting accounts, writing and publishing a post, a Queue with many posts, an automation whose post is gone | 4 min |

## What you need

- **Postgres** on your own computer, for `pnpm test` and `pnpm test:browser`. Say where it is with
  `CUE_TEST_PG`; the default is `postgresql://postgres@127.0.0.1:5432`. Each run drops and makes again the
  databases named `cue_t_test_*` and touches no others, so only one run at a time can use a server. An
  address that isn't this computer is refused.
- **Python with Playwright**, only for `pnpm test:browser`:
  `pip install playwright`, then `playwright install chromium`.

No keys and no `.env`. The tests run with an almost empty environment: names found in a `.env` file are set
to nothing, and any connection to another computer is blocked and written to the log
([no-network.mjs](../scripts/test/no-network.mjs)). The social platforms, Razorpay, Resend and the sign-in
server are stand-ins.

## Useful while working

```bash
pnpm test approval bio            # only these suites (pnpm test --list names them all)
pnpm test:browser --no-build      # check the build of the last run again
pnpm test:browser -- compose      # only the checks with this in their name
pnpm test:browser --serve         # no checks: opens the demo site to look around in
```

Everything a run printed, and a screenshot of each failed browser check, is in `.test-results/`. On GitHub
it's attached to the failed run as an artifact.

## Adding a check

- **A suite:** a script in `scripts/` that prints `ok …` or `FAIL …` per check and ends with
  `process.exit(1)` when one failed, or `process.exit(0)`. Add it to `SUITES` in
  [run-tests.mjs](../scripts/run-tests.mjs). It gets an empty database with the current schema in
  `DATABASE_URL`. A suite that prints no checks, or stops without `process.exit`, counts as failed.
- **A browser check:** a function in [browser.py](../scripts/test/browser.py), listed in `all_checks`. A new
  page only needs its path in `APP_PAGES`, `ADMIN_PAGES` or `PUBLIC_PAGES`.

`PUBLIC_PAGES` and `CONNECT` in browser.py hold what the reviewers at Meta, Google, LinkedIn and Razorpay
look for: the policy links on every public page, and the exact permissions each Connect button asks for. If
one of those fails, the change needs a decision, not a new expectation.

A call from the server to another service needs a time limit. A `fetch` gets its own,
`signal: AbortSignal.timeout(…)`; a library's client (storage, the sign-in server, the AI) gets one where it
is created. The `timeouts` suite fails when a `fetch` in `src/` has none, or one of the clients it knows. A
new library has to be added to its list, `makesClient` in [e2e-timeouts.ts](../scripts/e2e-timeouts.ts).

While the sign-in server doesn't answer, `getAuth` says `unreachable` instead of who someone is. The types
make its caller deal with that. Never take it for "signed out": that person is signed in, and may be paying.
A new page or action that asks `getAuth` itself also belongs in that suite, in `screens` or `actions`.

## Not covered

- `scripts/e2e-media-disk.ts` needs the media server itself; run it on the server.
- The platforms' real answers. A stand-in says what we believe a platform says.
- The server's own setup in `ops/oracle-vm/` (Caddy, the sign-in server), apart from its own three programs:
  [deploy-script.sh](../scripts/test/deploy-script.sh) and [backup-script.sh](../scripts/test/backup-script.sh)
  run `cue-deploy` and `cue-backup` with stand-ins, on Linux, and
  [e2e-watch.ts](../scripts/e2e-watch.ts) gives `cue-watch` a pretend server.
