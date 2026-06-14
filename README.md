# `mithril` CLI

Lets a **fiduciary do bookkeeping across their clients from Claude Code** (the
desktop CLI). Each client's books live in their own git repo
(`getmithril/client-<slug>`); this tool logs the fiduciary in, clones the repos
they own into a local workspace, and wires up git so `git push` works — then
Claude Code does the actual work with its native file/git tooling.

## How it works (the one-paragraph version)

The fiduciary authenticates **once** to Mithril with a personal access token —
**no GitHub account, no org membership, no git secret on disk**. When git needs
credentials, a credential helper asks the Mithril backend for a **short-lived
(~1h), single-repo** GitHub App token, minted on demand only after the backend
re-checks that this user owns that client. Commits are authored as the real
fiduciary (audit trail); the token only authorizes the push. The fiduciary can
never obtain a credential for a client they don't own.

```
Claude Code (desktop) ──native git/edit──▶ ~/mithril/clients/<slug>/   (local checkout)
        │                                              │
        │ git push                                     │ mithril git-credential (helper)
        ▼                                              ▼
   git ──────────────▶ POST /cli/repo-token ──▶ Convex: ownership gate → GitHub App
                          (Bearer fdpat_…)              → per-repo ~1h token
```

No E2B sandbox, no hosted agent — everything runs on the fiduciary's machine.

## Install

Requires **git** and **Node 18+** (or Bun).

```bash
npm install -g @mithril/cli      # or run directly: node cli/mithril.mjs <cmd>
```

## First run

```bash
mithril login     # paste a Mithril access token (Dashboard → Settings → tokens)
mithril setup     # configure git credential helper + scaffold the workspace
mithril sync      # clone/pull every client you own into ~/mithril/clients/
```

Then open Claude Code in `~/mithril` and work across `clients/<slug>/` directly.
`mithril setup` drops a `CLAUDE.md` (repo layout + rules) and a `.claude/settings.json`
(allowlist for `mithril`/`git`/`bean-check`, so you aren't permission-prompted)
into the workspace.

## Commands

| Command | What it does |
|---|---|
| `mithril login` | Store API URL + token; validates against the backend |
| `mithril whoami [--json]` | Show the logged-in user |
| `mithril clients [--json]` | List the clients you own |
| `mithril setup` | Configure git (org-scoped credential helper) + scaffold workspace |
| `mithril sync [slug...]` | Clone/pull your client repos (all, or the named ones) |
| `mithril token <slug> [--write]` | Print a one-off repo token (debugging) |
| `mithril git-credential <op>` | git credential helper — git calls this, not you |
| `mithril help` | Usage |

## Configuration

State lives in `~/.mithril/config.json` (mode `0600`): API URL, token, workspace
path, and cached identity. Overrides via env:

- `MITHRIL_API_URL` — backend base URL (default the prod Convex `.convex.site`)
- `MITHRIL_WORKSPACE` — where repos are cloned (default `~/mithril`)
- `MITHRIL_GITHUB_ORG` — GitHub org (default `getmithril`)
- `MITHRIL_TOKEN` — token for non-interactive `login`

## Backend

The CLI talks to three Convex HTTP endpoints (`convex/cli.ts`, routed in
`convex/http.ts`), all authenticated by the same `fdpat_` personal-access-token
scheme as the MCP endpoints:

- `GET  /cli/whoami` — identity
- `GET  /cli/clients` — clients owned by the caller
- `POST /cli/repo-token` `{slug, write?}` — ownership check → per-repo App token

Token minting (`convex/cliNode.ts`) requires the GitHub App env on the Convex
deployment: `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`.

## Security notes

- The git credential helper is scoped to `github.com/<org>` only — it never
  intercepts auth for the fiduciary's other GitHub repos.
- `setup` resets inherited helpers (e.g. macOS `osxkeychain`) for the org URL, so
  the short-lived token is never cached to disk/keychain and no "Keychain Not
  Found" dialog appears. Our helper mints fresh on every call.
- The credential helper falls through silently (exit 0, no output) when not
  logged in or for non-client repos, so it never breaks other git operations.
- A token scoped to one client (PAT with a `clientId`) cannot mint for another.
