# Hosting the API on Supabase

The hosted API is one Supabase Edge Function (`flpc`) plus one Postgres schema
(`flpc`) inside an existing Supabase project, which it may share with other apps. It
cannot touch their tables: the function connects as its own database login,
`flpc_app`, which owns nothing: it may read `flpc`'s data and load new data through one
fixed function, and has no rights anywhere else.

Which project it lives in is chosen when the set-up script is run (`-ProjectRef`).

You need to do this once. Afterwards, adding a quarter is just committing the
workbook to GitHub.

| What it adds to the project | Size |
|---|---|
| Schema `flpc`: data tables, API tokens, load history | about 3 MB of the 500 MB database |
| Role `flpc_app`: the function's own login. Owns nothing; reads `flpc`, loads through `flpc.load_bundle` | — |
| Role `flpc_reader`: read-only login used only by the `run_sql` tool | — |
| Edge Function `flpc` | 1 function; each call returns 2–8 KB |

The `flpc` schema is not added to the project's exposed API schemas, so the
project's anon/authenticated keys cannot see it. Only the function, which connects to
Postgres directly, can read it.

**The function never uses the project's own database login.** Supabase gives every
function a connection as `postgres`, which can read and write every schema in the
project. This code is public, so it does not use it: it needs the secret
`FLPC_DB_URL` (the connection of `flpc_app`) and refuses to start without it, or with
any other login's connection. `supabase/verify-roles.sql` lists anything `flpc_app` or
`flpc_reader` can do outside `flpc`; the right answer is no rows, and the set-up script
stops if there are any.

## Quick setup: one script

On a PC with `gh` (logged in), Node and Docker Desktop, run this from the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\connect-supabase.ps1 -ProjectRef <project reference>
```

It asks for one Supabase personal access token
(https://supabase.com/dashboard/account/tokens) and then does steps 1–4 below. The
token is used only while the script runs and is stored nowhere: it can administer
every project on the account, so it is never put in this (public) repository's
secrets. Delete it in the dashboard when the script has finished. It
also sets up this PC: the `flpc` CLI, the OpenClaw skill, the Docker MCP Toolkit server
(profile `nithin_mantena`) and Claude Code. At the end it prints the connector URL
for claude.ai and ChatGPT. It is safe to re-run. `-RotateTokens` replaces the read
tokens, and `-Skip*` switches leave out parts. The manual steps below do the same thing.

---

## 1. Create the database objects (SQL Editor)

1. Open the project in the Supabase dashboard → **SQL Editor** → **New query**.
2. Paste the whole of [`supabase/flpc.sql`](../supabase/flpc.sql) and press **Run**.
   It is idempotent. Re-run it whenever a newer version of the file is pulled; the
   data and tokens survive.

## 1b. Give the function its own login

`flpc.sql` creates the role `flpc_app` with no password, so it cannot log in yet.

1. In the SQL Editor, give it a long random password (letters and digits only):
   ```sql
   alter role flpc_app login password '<a long random password>';
   ```
2. Dashboard → **Edge Functions → Secrets** → add `FLPC_DB_URL`:
   `postgresql://flpc_app:<that password>@db.<project-ref>.supabase.co:5432/postgres`
   (through the connection pooler the user is `flpc_app.<project-ref>` and the host and
   port are the pooler's, from **Connect** in the dashboard).
3. Run [`supabase/verify-roles.sql`](../supabase/verify-roles.sql) in the SQL Editor. It
   must return **no rows**.

The set-up script does all three, and never shows the password.

## 2. Create two API tokens (same SQL Editor)

Each token is shown **once**. Copy it somewhere safe right away. Only a hash is stored.

```sql
select * from flpc.create_token('github-loader', 3650, '{load}');  -- uploads data; used by GitHub
select * from flpc.create_token('chatbots', 365);                   -- read-only; for Claude, ChatGPT, OpenClaw
```

You can make one read token per channel (e.g. `claude`, `chatgpt`, `openclaw`) so each
can be revoked separately. Manage them later with:

```sql
select * from flpc.tokens;                 -- names, scopes, expiry, last used
select flpc.revoke_token('chatbots');      -- takes effect within a minute
```

## 3. Add the GitHub secrets

GitHub → this repository → **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
|---|---|
| `SUPABASE_PROJECT_REF` | The project's reference ID: the `xxxx` in `https://supabase.com/dashboard/project/xxxx` (also under Project Settings → General) |
| `FLPC_LOAD_TOKEN` | The `github-loader` token from step 2 |

Do **not** add a Supabase access token here. It can administer every project on the
account, and this repository is public. If an earlier set-up left a
`SUPABASE_ACCESS_TOKEN` secret, delete the secret and delete that token in the
dashboard. The load token can do one thing: replace this public dataset.

## 4. Deploy and load

**Deploying the function** is done from your PC, after a change to anything under
`supabase/functions/`:

```powershell
npx supabase login
npx -y supabase@2.118.0 functions deploy flpc --project-ref <project-ref> --no-verify-jwt --use-api
```

**Loading the data** is GitHub's job: **Actions → supabase → Run workflow** (on `main`)
rebuilds the dataset from every `.xlsx` in the repo and uploads it
(`python etl/ingest.py --push`). It does not deploy anything.

Check it: open `https://<project-ref>.supabase.co/functions/v1/flpc/health`. You should
see `"ok": true` and the latest quarter.

After that the workflow runs by itself on every push to `main` that changes a
workbook, the ETL or the carrier groups. A change to the function's code is deployed
from the PC, as above.

## 5. Connect your chatbots

See **[INTEGRATIONS.md](INTEGRATIONS.md)**. The base URL is
`https://<project-ref>.supabase.co/functions/v1/flpc`.

---

## Adding a new quarter

1. Download the FLOIR workbook(s) and put them in the repo root (the same folder as the
   other `.xlsx` files).
2. Optional: double-click `update.bat` to refresh the local explorer and read
   `validation_report.txt`.
3. Commit and push to `main`:
   ```powershell
   git add *.xlsx web/data.js
   git commit -m "Add 2026Q2 FLOIR workbooks"
   git push
   ```
   The **supabase** workflow reloads the hosted data. The workflow run also stores
   `validation_report.txt`.

The upload replaces all data tables in one transaction. Readers see the old data until
it commits, and a broken or empty bundle is rejected without touching the loaded
data. A new metric column in a future workbook is added to the table automatically.

## Without GitHub Actions (from your PC)

```powershell
$env:FLPC_URL = "https://<project-ref>.supabase.co/functions/v1/flpc"
$env:FLPC_LOAD_TOKEN = "<github-loader token>"
python etl\ingest.py --push
```

`update.bat` also uploads whenever `FLPC_URL` and `FLPC_LOAD_TOKEN` are set.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `/health` says `no data loaded yet` | Run the workflow (or `python etl\ingest.py --push`). |
| `401 unauthorized` | Wrong, revoked or expired token. Check `select * from flpc.tokens;`. |
| `403 ... lacks the 'read' scope` | You used the loader token for queries. Use a read token. |
| `401` with a message about JWT | The function was deployed without `--no-verify-jwt`. Redeploy with it (the workflow does). |
| Deploy step fails on `--use-api` | Old CLI. Remove the flag in `.github/workflows/supabase.yml`, since GitHub runners also have Docker. |
| `run_sql` says it is not available | Re-run `supabase/flpc.sql`. It (re)creates the `flpc_reader` role and its password. |
| Project paused | Free projects can be paused after long inactivity. Restore it in the dashboard; nothing is lost. |

Function logs (Dashboard → Edge Functions → flpc → Logs) have one line per request:
path, tool, token name, channel (`mcp-remote`, `mcp-stdio`, `openclaw`, `rest`),
status and milliseconds. Token values are never logged.

## Moving to another Supabase project

Nothing is copied between projects: the data is rebuilt from the workbooks.

1. Run the set-up script with the new project's reference
   (`-ProjectRef <new>`). It builds the schema and the two logins there, checks
   that they hold nothing outside `flpc`, deploys the function, points GitHub's
   load at the new project and loads the data. `-SkipDocker -SkipOpenClaw
   -SkipClaudeCode` leave this PC's clients on the old address until you have
   compared the two.
2. Compare the two: `/health` on both addresses (same latest quarter and counts),
   then one or two questions through `get_catalog` and `market_overview`.
3. Point the clients at the new address: re-run the script without the `-Skip`
   switches (it rewrites this PC's settings and prints the new connector address
   for claude.ai and ChatGPT), and replace the connector address in those apps.
4. Only then, in the **old** project: `select flpc.revoke_token(name) from flpc.tokens;`,
   delete the `flpc` function and its `FLPC_DB_URL` secret, and, when you are sure,
   `drop schema flpc cascade; drop role flpc_reader; drop role flpc_app;`.
   Dropping is permanent, though everything in it can be rebuilt from this repository.
