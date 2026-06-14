#!/usr/bin/env node
// mithril — CLI for fiduciaries doing bookkeeping in Claude Code.
//
// The whole design in one breath: each client's books live in their own git repo
// (getmithril/client-<slug>). A fiduciary logs in ONCE with a Mithril personal
// access token; this CLI then (a) lists the clients they own, (b) clones/pulls
// those repos into a local workspace, and (c) installs a git credential helper
// so `git push` mints a short-lived, repo-scoped GitHub token on demand. The
// fiduciary never holds a GitHub account, never holds a long-lived git secret,
// and can only ever touch repos they own — the backend enforces that on every
// token mint. Claude Code then does the actual bookkeeping with its native
// Read/Edit/Bash/git on the local checkouts.
//
// Zero dependencies — runs on Node 18+ or Bun, no build step.
//
//   mithril login                 store API url + token (validates against backend)
//   mithril whoami                show who you're logged in as
//   mithril clients [--json]      list the clients you own
//   mithril setup                 configure git (credential helper for the org)
//   mithril sync [slug...]        clone/pull your client repos into the workspace
//   mithril token <slug> [--write]  print a one-off repo token (debug)
//   mithril git-credential <op>   git credential helper (invoked by git, not you)
//   mithril help

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

const DEFAULT_API_URL = process.env.MITHRIL_API_URL || "https://clear-swan-336.convex.site";
const DEFAULT_ORG = process.env.MITHRIL_GITHUB_ORG || "getmithril";
const CONFIG_DIR = path.join(os.homedir(), ".mithril");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

// Seeded into the workspace by `mithril setup` so a Claude Code session opened
// here is primed with the commands and the per-client repo layout.
const WORKSPACE_CLAUDE_MD = `# Mithril workspace — bookkeeping across clients

This folder is your Mithril workspace. Each client's books are a git repo checked
out under \`clients/<slug>/\`. You (Claude Code) do bookkeeping by editing those
files directly, then committing and pushing — git is the system of record.

## Commands (run via the shell)
- \`mithril clients\` — list the clients you own
- \`mithril sync [slug...]\` — clone/pull client repos into \`clients/\`
- \`mithril whoami\` — current identity

Pushing needs no extra steps: a git credential helper mints a short-lived,
repo-scoped token automatically on \`git push\`. Commits are authored as you.

## Per-client repo layout (\`clients/<slug>/\`)
- \`client.md\` — profile (YAML frontmatter + narrative)
- \`policy.md\` — booking policy (MWST method, FY end, activation threshold) — read-only input
- \`tasks.json\` — \`{id,title,dueDate,status}\` array
- \`documents/\` — source Belege
- \`facts/\` — immutable, keyed booking inputs (invoices/<sha256>.json, bank/<YYYY-MM>.*). See \`SCHEMA.md\`.
- \`ledger/main.beancount\` — the booking system; cites facts by key (\`invoice:\` sha256 / \`txn:\` externalId)
- \`memories/\` — your notes about this client

## Rules
- **Writes go to the filesystem**: edit the file, \`git add\`, \`git commit\`, \`git push\`. No write API.
- **Facts are immutable and keyed**; the ledger cites them by key. Never rewrite a fact.
- **Ledger edits are reversing entries** (Swiss OR 957a), not in-place rewrites.
- Read \`clients/<slug>/SCHEMA.md\` before touching booking data, if present.
- Only the clients \`mithril clients\` lists are yours — you cannot access others.
`;

const WORKSPACE_SETTINGS = JSON.stringify(
  {
    permissions: {
      allow: ["Bash(mithril:*)", "Bash(git:*)", "Bash(bean-check:*)"],
    },
  },
  null,
  2,
) + "\n";

// ── config ────────────────────────────────────────────────────────────────────

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(CONFIG_PATH, 0o600);
}

function requireAuth(cfg) {
  if (!cfg.token || !cfg.apiUrl) {
    die("Not logged in. Run `mithril login` first.");
  }
}

function workspaceDir(cfg) {
  return process.env.MITHRIL_WORKSPACE || cfg.workspace || path.join(os.homedir(), "mithril");
}

function org(cfg) {
  return cfg.org || DEFAULT_ORG;
}

// ── small utils ─────────────────────────────────────────────────────────────

function die(msg, code = 1) {
  process.stderr.write(`mithril: ${msg}\n`);
  process.exit(code);
}

function info(msg) {
  process.stderr.write(`${msg}\n`);
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (const a of argv) {
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      flags[k] = v === undefined ? true : v;
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

async function api(cfg, method, route, body) {
  const res = await fetch(cfg.apiUrl.replace(/\/+$/, "") + route, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const msg = data && data.error ? data.error : `${res.status} ${res.statusText}`;
    throw new Error(msg);
  }
  return data;
}

function git(args, opts = {}) {
  const res = spawnSync("git", args, { encoding: "utf8", ...opts });
  if (res.error) throw res.error;
  return res;
}

// Read a line from the terminal without echoing (for the token).
function readHidden(prompt) {
  return new Promise((resolve) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      // Non-interactive: read one line from stdin plainly.
      let buf = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (d) => (buf += d));
      stdin.on("end", () => resolve(buf.trim()));
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const onData = (ch) => {
      if (ch === "\r" || ch === "\n") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stderr.write("\n");
        resolve(buf.trim());
      } else if (ch === "") {
        // Ctrl-C
        process.stderr.write("\n");
        process.exit(130);
      } else if (ch === "" || ch === "\b") {
        buf = buf.slice(0, -1);
      } else {
        buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function readLine(prompt) {
  return new Promise((resolve) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    let buf = "";
    stdin.setEncoding("utf8");
    stdin.resume();
    const onData = (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        stdin.pause();
        stdin.removeListener("data", onData);
        resolve(buf.slice(0, nl).trim());
      }
    };
    stdin.on("data", onData);
  });
}

// ── repo <-> slug helpers ─────────────────────────────────────────────────────

function repoNameForSlug(slug) {
  return `client-${slug}`;
}

// Derive a client slug from a git path like "getmithril/client-acme-ag.git".
function slugFromGitPath(p, orgName) {
  if (!p) return null;
  let s = p.replace(/^\/+/, "").replace(/\.git$/, "");
  const parts = s.split("/");
  let repo;
  if (parts.length >= 2) {
    if (parts[0] !== orgName) return null;
    repo = parts[1];
  } else {
    repo = parts[0];
  }
  if (!repo.startsWith("client-")) return null;
  return repo.slice("client-".length);
}

// ── commands ──────────────────────────────────────────────────────────────────

async function cmdLogin(argv) {
  const { flags } = parseFlags(argv);
  const cfg = loadConfig();
  const apiUrl =
    flags["api-url"] ||
    (await readLine(`API URL [${cfg.apiUrl || DEFAULT_API_URL}]: `)) ||
    cfg.apiUrl ||
    DEFAULT_API_URL;
  let token = flags.token || process.env.MITHRIL_TOKEN;
  if (!token) {
    info("Paste a Mithril personal access token (create one in the dashboard → Settings).");
    token = await readHidden("Token: ");
  }
  if (!token) die("No token provided.");

  const probe = { ...cfg, apiUrl, token, org: flags.org || cfg.org || DEFAULT_ORG };
  let who;
  try {
    who = await api(probe, "GET", "/cli/whoami");
  } catch (e) {
    die(`Login failed: ${e.message}`);
  }
  const next = {
    ...cfg,
    apiUrl,
    token,
    org: probe.org,
    workspace: cfg.workspace || workspaceDir(cfg),
    user: who.user,
  };
  saveConfig(next);
  const label = who.user.name || who.user.email || "(unnamed)";
  info(`Logged in as ${label}. Workspace: ${next.workspace}`);
  info("Next: `mithril setup` (configure git), then `mithril sync` (clone your clients).");
}

async function cmdWhoami(argv) {
  const { flags } = parseFlags(argv);
  const cfg = loadConfig();
  requireAuth(cfg);
  const { user } = await api(cfg, "GET", "/cli/whoami");
  if (flags.json) {
    process.stdout.write(JSON.stringify(user, null, 2) + "\n");
    return;
  }
  const roles = [user.isAdmin && "admin", user.isTeamMember && "team"].filter(Boolean);
  process.stdout.write(
    `${user.name || "(unnamed)"} <${user.email || "?"}>` +
      (roles.length ? `  [${roles.join(", ")}]` : "") +
      "\n",
  );
}

async function cmdClients(argv) {
  const { flags } = parseFlags(argv);
  const cfg = loadConfig();
  requireAuth(cfg);
  const { clients } = await api(cfg, "GET", "/cli/clients");
  if (flags.json) {
    process.stdout.write(JSON.stringify(clients, null, 2) + "\n");
    return;
  }
  if (!clients.length) {
    info("No clients. (Ask an admin to assign you as owner of a client.)");
    return;
  }
  const w = Math.max(...clients.map((c) => c.slug.length));
  for (const c of clients) {
    process.stdout.write(`${c.slug.padEnd(w)}  ${c.name}\n`);
  }
}

// Configure a git credential helper scoped to the org's repos only, so we never
// interfere with the fiduciary's auth for any other github.com repo. useHttpPath
// makes git pass the repo path to the helper, which is how we know the slug.
function cmdSetup() {
  const cfg = loadConfig();
  requireAuth(cfg);
  const o = org(cfg);
  const scope = `credential.https://github.com/${o}`;

  const self = selfInvocation();
  const helper = `!${self} git-credential`;

  // Reset any inherited helpers (e.g. the macOS osxkeychain helper from system
  // config) for THIS org's URLs before adding ours: an empty helper value clears
  // the list accumulated from earlier-read config. Without this, osxkeychain also
  // runs — popping a "Keychain Not Found" dialog on `store` and racing our helper
  // on `get`. Scoped to github.com/<org>, so the fiduciary's other repos are
  // untouched. Re-running setup stays idempotent (collapses to ["", ours]).
  git(["config", "--global", `${scope}.helper`, ""]);
  git(["config", "--global", "--add", `${scope}.helper`, helper]);
  git(["config", "--global", `${scope}.useHttpPath`, "true"]);

  const ws = workspaceDir(cfg);
  fs.mkdirSync(path.join(ws, "clients"), { recursive: true });
  scaffoldWorkspace(ws);

  info(`Configured git credential helper for github.com/${o}.`);
  info(`Workspace ready at ${ws}.`);
}

// Drop a CLAUDE.md + an allowlist into the workspace (only if absent) so a
// Claude Code session opened here knows the commands and repo layout, and isn't
// permission-prompted on every `mithril`/`git` call.
function scaffoldWorkspace(ws) {
  const claudeMd = path.join(ws, "CLAUDE.md");
  if (!fs.existsSync(claudeMd)) fs.writeFileSync(claudeMd, WORKSPACE_CLAUDE_MD);
  const settingsDir = path.join(ws, ".claude");
  const settings = path.join(settingsDir, "settings.json");
  if (!fs.existsSync(settings)) {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(settings, WORKSPACE_SETTINGS);
  }
}

// How git should re-invoke THIS program. Quote for the shell (helper runs via sh
// because it starts with `!`).
function selfInvocation() {
  const script = path.resolve(process.argv[1]);
  // If launched through a runtime (node/bun) keep it explicit; if it's a direct
  // executable shebang it still works because argv[0] is that runtime.
  const runtime = process.argv[0];
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `${q(runtime)} ${q(script)}`;
}

async function cmdSync(argv) {
  const { positional } = parseFlags(argv);
  const cfg = loadConfig();
  requireAuth(cfg);
  ensureGitConfigured(cfg);

  const { clients } = await api(cfg, "GET", "/cli/clients");
  const want = positional.length
    ? clients.filter((c) => positional.includes(c.slug))
    : clients;
  if (positional.length) {
    const known = new Set(clients.map((c) => c.slug));
    for (const s of positional) if (!known.has(s)) info(`! skipping "${s}" — not one of your clients`);
  }
  if (!want.length) {
    info("Nothing to sync.");
    return;
  }

  const root = path.join(workspaceDir(cfg), "clients");
  fs.mkdirSync(root, { recursive: true });
  const o = org(cfg);

  for (const c of want) {
    const dir = path.join(root, c.slug);
    const url = `https://github.com/${o}/${repoNameForSlug(c.slug)}.git`;
    if (fs.existsSync(path.join(dir, ".git"))) {
      info(`↻ ${c.slug}: pull`);
      const r = git(["-C", dir, "pull", "--ff-only"], { stdio: "inherit" });
      if (r.status !== 0) info(`  ! pull failed for ${c.slug}`);
    } else {
      info(`⬇ ${c.slug}: clone`);
      const r = git(["clone", url, dir], { stdio: "inherit" });
      if (r.status !== 0) {
        info(`  ! clone failed for ${c.slug}`);
        continue;
      }
    }
    // Commits are authored by the real fiduciary (audit trail); the App token
    // only authorizes the push.
    if (cfg.user?.name) git(["-C", dir, "config", "user.name", cfg.user.name]);
    if (cfg.user?.email) git(["-C", dir, "config", "user.email", cfg.user.email]);
  }
  info(`Synced ${want.length} client(s) into ${root}.`);
}

function ensureGitConfigured(cfg) {
  const o = org(cfg);
  const scope = `credential.https://github.com/${o}`;
  const r = git(["config", "--global", "--get", `${scope}.helper`]);
  if (r.status !== 0 || !r.stdout.trim()) {
    info("git credential helper not configured — running setup…");
    cmdSetup();
  }
}

async function cmdToken(argv) {
  const { flags, positional } = parseFlags(argv);
  const cfg = loadConfig();
  requireAuth(cfg);
  const slug = positional[0];
  if (!slug) die("Usage: mithril token <slug> [--write]");
  const out = await api(cfg, "POST", "/cli/repo-token", { slug, write: !!flags.write });
  if (flags.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  } else {
    process.stdout.write(out.token + "\n");
    info(`repo ${out.repoFullName}, expires ${out.expiresAt}`);
  }
}

// git credential helper protocol. git pipes key=value lines on stdin terminated
// by a blank line. For `get` we mint a repo-scoped token and print credentials;
// `store`/`erase` are no-ops (we mint fresh every time, nothing to cache).
async function cmdGitCredential(argv) {
  const op = argv[0];
  const input = await readStdinAll();
  if (op !== "get") process.exit(0); // store / erase: nothing to do

  const attrs = {};
  for (const line of input.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) attrs[line.slice(0, i)] = line.slice(i + 1);
  }
  const cfg = loadConfig();
  if (!cfg.token || !cfg.apiUrl) {
    // Not logged in — stay silent so git can try other helpers.
    info("mithril: not logged in; run `mithril login`");
    process.exit(0);
  }
  if ((attrs.protocol || "").toLowerCase() !== "https" || attrs.host !== "github.com") {
    process.exit(0);
  }
  const slug = slugFromGitPath(attrs.path, org(cfg));
  if (!slug) process.exit(0); // not one of our client repos

  let out;
  try {
    out = await api(cfg, "POST", "/cli/repo-token", { slug, write: true });
  } catch (e) {
    info(`mithril: could not mint token for ${slug}: ${e.message}`);
    process.exit(0);
  }
  const lines = [
    "protocol=https",
    "host=github.com",
    "username=x-access-token",
    `password=${out.token}`,
  ];
  const exp = Date.parse(out.expiresAt);
  if (!Number.isNaN(exp)) lines.push(`password_expiry_utc=${Math.floor(exp / 1000)}`);
  process.stdout.write(lines.join("\n") + "\n");
}

function readStdinAll() {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => resolve(buf));
    // If nothing is piped, resolve promptly.
    if (!process.stdin.isTTY) process.stdin.resume();
    else resolve("");
  });
}

function cmdHelp() {
  process.stdout.write(
    `mithril — bookkeeping across your clients, from Claude Code

Usage:
  mithril login                   Log in with a Mithril access token
  mithril whoami [--json]         Show the logged-in user
  mithril clients [--json]        List the clients you own
  mithril setup                   Configure git (credential helper for the org)
  mithril sync [slug...]          Clone/pull your client repos into the workspace
  mithril token <slug> [--write]  Print a one-off repo token (debug)
  mithril git-credential <op>     git credential helper (git calls this, not you)
  mithril help

First run:
  mithril login  →  mithril setup  →  mithril sync

Then open Claude Code in your workspace (~/mithril by default) and work across
clients/<slug>/ directly: edit the ledger, commit, and push — the credential
helper mints a short-lived, repo-scoped token for each push automatically.

Env overrides: MITHRIL_API_URL, MITHRIL_WORKSPACE, MITHRIL_GITHUB_ORG, MITHRIL_TOKEN
`,
  );
}

// ── dispatch ──────────────────────────────────────────────────────────────────

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    switch (cmd) {
      case "login":
        return await cmdLogin(rest);
      case "whoami":
        return await cmdWhoami(rest);
      case "clients":
        return await cmdClients(rest);
      case "setup":
        return cmdSetup();
      case "sync":
        return await cmdSync(rest);
      case "token":
        return await cmdToken(rest);
      case "git-credential":
        return await cmdGitCredential(rest);
      case "help":
      case "--help":
      case "-h":
      case undefined:
        return cmdHelp();
      default:
        die(`Unknown command "${cmd}". Run \`mithril help\`.`);
    }
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  }
}

main();
