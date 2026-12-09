# MultiBrand Agents — Consensus Command Center

A localhost AI agent command center for **Claude Code**, **Codex**, and **Antigravity (`agy`)**. Run multi-model peer reviews in parallel, arbitrate disagreements, and loop automatically until every model marks **SETTLED** — producing a **Final Settled Plan** and a **Consolidated Per-Model Findings Report**.

**Usage guide with screenshots:** [English](docs/guide.md) | [မြန်မာ](docs/guide.my.md)

> **Safety first:** with **Tool restrictions** turned off, agents can edit or delete files in the folders you link and run any command, including network commands. Use it only with folders that are backed up or under git. Prompts, plans and the files agents read are sent to each agent's model provider (Anthropic, OpenAI, Google, or the API host you confirm).

**Prerequisites:** Node.js 24+, and at least one of: Claude Code, Codex or Antigravity installed and signed in, or an API key (set it in **⚙ Settings → API providers**, stored in the OS keychain or read from an environment variable). git 2.40+ is needed for implementation runs and the git history panel. The in-app **Setup & sign-in** panel checks all of this.

## Quick Start

Requires Node.js 24+ (no `npm install` needed: MBA has no dependencies).

```sh
./start.sh        # macOS / Linux; on Windows double-click start.cmd
# or: npm start   (same server, never opens a browser)
```

The first time in a browser, open the one-time sign-in link printed in your terminal (`http://127.0.0.1:4310/#ticket=...`). After that, `http://127.0.0.1:4310` is enough, also after restarts.

The sign-in step keeps other programs on your computer (scripts, other apps, other user accounts) from using the app, and with it your logged-in Claude/Codex/Antigravity accounts and your plans. Cross-site requests from web pages are blocked separately by Host/Origin/CSRF checks. To sign out every browser, stop the server and delete `~/.multi-brand-agents/session.json`.

**Launchers:** `./start.sh` (macOS) or double-click `start.cmd` (Windows) check for Node.js 24+, warn if git is missing (only implementation runs and the git history panel need it), start the server, and open the one-time sign-in link in your default browser. Set `MBA_NO_BROWSER=1` to skip the browser. The launchers pass `MBA_OPEN_BROWSER=1` to the server, which hands the link straight to `open` / `start` / `xdg-open` and never writes it to a file. On Windows, manual planning and the Claude Code CLI (scratch mode, inside a Job Object) work; Codex, Antigravity and custom agent CLIs stay off until each passes the Windows containment gate, and API providers work with a DPAPI-stored key or an environment variable (for example `ANTHROPIC_API_KEY` set with `scripts\set-api-key.cmd`). Settings → Platform shows the capability matrix with the reason for each feature that is off.

## Platform support

macOS is the fully verified platform. On native Windows (10 22H2+ / 11, x64, Node 24): the UI, manual planning, API providers and the Claude Code CLI work (Claude runs inside a Windows Job Object); Codex, Antigravity and custom CLIs, live repository access, implementation, checks and delivery stay off until each passes its Windows check. Linux and WSL run the UI and manual planning only. See **⚙ Settings → Platform** and the guide's *Known limitations* section.

The startup and sign-in smoke test passed on a native Windows homeserver with Node 24.14.1. This test uses a temporary data directory and exercises provider discovery without running a model.

The macOS CI job runs the full suite on Node 24. The Windows CI job runs the same smoke test on a random loopback port. To run that check on a Windows machine with Node 24 installed, open PowerShell in the repository and run:

```powershell
node --test test/platform-startup.test.js
```

**⚙ Settings → Platform** lists the reason for each feature that is still off on Windows.

## Workflow Modes

### 1. Consensus Settlement Loop *(Default & Recommended)*
- **Start from a Task** (Lead Author drafts `Plan v1`) or **Start from an Existing Plan** (paste Markdown or link a `.md` file from your repository).
- **Parallel Multi-Model Peer Review**: Select 1–4 peer reviewers (`Claude`, `Codex`, `Antigravity`, or `Manual`). All selected reviewers evaluate the current plan version simultaneously.
- **Disagreement Arbitration & Re-Verification Loop**:
  - If all reviewers report `VERDICT: SETTLED` (`0` blocking findings), the run settles immediately.
  - If any reviewer reports `NEEDS_REVISION` or disagrees on architecture/tradeoffs, the **Lead Author** consolidates all reviews, arbitrates disagreements in explicit `Resolution Notes`, produces `Plan v(k+1)`, and submits `Plan v(k+1)` back to all peer reviewers to verify settlement (up to `Max rounds`, default `3`).
  - If `Max rounds` is reached before unanimity, the run pauses in `UNSETTLED` so you can inspect the remaining disagreement, trigger **`+1 Settlement Round`**, or **`Accept Current Plan as Final`**.
- **Final Deliverables**:
  1. **Final Settled Plan** (`Rendered` / `Markdown Source` / `Copy` / `Download` / `Save to Project Folder`)
  2. **Findings & Settlement Report** (Round-by-round convergence table across models, each model's findings & disagreements, resolution log, and token/time telemetry)
  3. **Plan Diff Viewer** (Line-by-line diff comparing `Initial Plan v1` ↔ `Final Settled Plan vK` or any intermediate versions)

### 2. Single-Pass Pipeline
- Classic `Plan → Review → Revise`, `Review & Revise`, or `Review Only` without multi-round re-verification, with upstream retry branching.

## Codebase Access & Safety

Link any local project folder to inspect it in either of two modes:
- **Live Read-Only Repo Access**: Agents explore your repository directly inside read-only sandboxes (`claude --restricted --strict-mcp-config --tools Read,Glob,Grep`, `codex --sandbox read-only --ignore-user-config`, `agy --sandbox --settings` denying `write_file(*)`, `command(*)`, `mcp(*)`, and URL actions). Workspace `.agents/hooks.json` is scanned beforehand and gated behind explicit trust.
- **Selected Reference Files Only**: Agents run inside an empty temporary scratch directory and receive only your checked reference files (up to 25 files / 256 KiB) via `stdin`.

**Several study folders**: "+ Add another folder" links up to 5 folders, each with its own access mode and reference files (the first folder drives prompt suggestions and the linked plan file). Reference file count and context size are totals across all folders. The run stores `project` (primary) plus `projects` (all, primary first). Live folders: `claude` runs in the first live folder and gets the rest via `--add-dir` (still `--restricted`, `Read,Glob,Grep`); `agy` likewise via `--add-dir` after the `.agents/hooks.json` trust gate runs for every live folder; `codex` never gets `--add-dir` (it would make folders writable), so the extra folders' absolute paths are listed in its prompt and its read-only sandbox reads them. If the primary folder is reference-only but another is live, the first live folder becomes the working directory. API providers and custom agents see every folder as reference files only.

**Run settings** (run form): max rounds, clarify turns, model call budget, per-call timeout (1-60 min, all providers), live repo access on/off, and reference file/context limits for this run only, prefilled from Settings and bounded by the Settings -> Limits ceilings. They are sent as `overrides` (`timeoutMinutes`, `liveRepo`, `referenceFilesMax`, `referenceContextKiB`) and stored on the run. "Save as default" writes the values back through `PUT /api/settings`; "Reset to defaults" reloads them.

Run data and content-addressed Markdown artifacts are stored locally under `~/.multi-brand-agents/` (override via `COMMAND_CENTER_DATA`; override port via `COMMAND_CENTER_PORT`; override CLI paths via `COMMAND_CENTER_CLAUDE_PATH`, `COMMAND_CENTER_CODEX_PATH`, `COMMAND_CENTER_AGY_PATH`).

## Call MBA from another AI agent (MCP server and CLI)

Any agent that speaks MCP (Claude Code, Codex, Antigravity, …) can ask a running MBA for a settled plan, then the user decides whether to implement it in that agent or in MBA. MBA must be running (`npm start`); the bridge talks only to `127.0.0.1` and authenticates with the session secrets in `<data dir>/session.json` (same user, mode 0600).

Register the MCP server (stdio, no dependencies):

```sh
claude mcp add mba -- node /path/to/multiBrandAgents/src/mcp-server.mjs
agy mcp add mba node /path/to/multiBrandAgents/src/mcp-server.mjs
```

For Codex, add to `~/.codex/config.toml`:

```toml
[mcp_servers.mba]
command = "node"
args = ["/path/to/multiBrandAgents/src/mcp-server.mjs"]
tool_timeout_sec = 900
```

Tools: `plan_start` (task, optional folder, author, reviewers, maxRounds, maxModelCalls, title, existingPlan; omitted roster = every ready CLI), `plan_result` (waits up to `waitSeconds`, max 900, and returns the final plan Markdown once the run is settled or unsettled), `plan_accept` (accept an unsettled plan as final), `mba_agents` (ready providers and models). Only one MBA run can be active at a time. Give the client a long tool timeout (Claude Code: `MCP_TOOL_TIMEOUT`, in ms).

Command line for scripts:

```sh
node scripts/mba.mjs plan "Add a health endpoint" --folder "$PWD" --rounds 2 --wait --out plan.md
node scripts/mba.mjs result <runId> --wait
```

## Settings, custom agents, and API providers

Open **⚙ Settings** in the header. Settings live in `<data dir>/settings.json` (mode 0600, validated server-side).

- **Built-in agents**: enable/disable, CLI path (overrides the `COMMAND_CENTER_<P>_PATH` env var), default model/effort, timeout (1-60 min), whether live read-only repo access is allowed, and auth mode. `login` keeps the minimal environment; `apiKey` passes the stored key only to that CLI's process (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`, plus `*_BASE_URL` when set; the Codex base URL is best-effort). `agy` is login-only.
- **Custom CLI agents (Unverified)**: an absolute executable plus `args`. `{model}` and `{effort}` must each be a whole argument; when the value is empty that argument and the one before it (the flag) are dropped. Input is `stdin-text` or `stdin-json` (`{"prompt": "..."}`); output is `stdout-text` or `jsonl` with `finalField` (dot path read from the last JSON line that has it). They always run in an empty scratch folder with the minimal environment, never in your repository. The exact resolved command must be confirmed in the UI before first use and again whenever it changes.
- **API providers**: direct HTTP (OpenAI-compatible or Anthropic format) from vendor presets or a custom base URL (https only; http for localhost). Keys are stored in the macOS Keychain (via `security -i`, never in argv); on other platforms, or if the Keychain fails, `<data dir>/secrets.json` (0600) is used and the UI warns. Before first use you must confirm that plan content will be sent to the host. API providers have no repository access: in live-repo mode they receive only the pinned reference files, like scratch mode.
- The run form shows **Up to N model calls** and flags providers billed per token (API providers and `apiKey` auth mode); starting such a run asks for confirmation.

## Limits

Run limits are adjustable in **Settings → Limits** (stored in `settings.json`; defaults equal the built-in values, so nothing changes unless you edit them): max-rounds ceiling (1–20) and total-rounds ceiling including "+1 settlement round" (1–30), max reviewers (1–8), clarify turns (1–15), an optional per-run **model call budget** (0 = no cap, up to 500), reference files (1–200) and reference context (16–4096 KiB), Project notes size (16–4096 KiB) and artifact size (64–8192 KiB). Each has a hard maximum in code, so a bad settings file can never remove all bounds. The run form can lower max rounds and clarify turns, and set a budget for that run (blank = settings default). When a budget is set, only real provider calls are counted (pasted Markdown is free); if the next step would exceed it, the run pauses as `budget-reached` and you can raise the budget by N and continue, or accept the current plan. A round's reviewers run in parallel, so a round only starts if all its reviewer calls fit. Classic single-pass runs are not budgeted.

## Tests

```sh
npm test
```

## Security

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

## Trademarks

MultiBrand Agents is an independent project. It is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI or Google. Claude, Claude Code, Codex, ChatGPT, Gemini and Antigravity are trademarks of their respective owners; they are named here only to describe which tools MBA can run.
