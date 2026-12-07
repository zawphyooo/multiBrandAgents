# MultiBrand Agents — Consensus Command Center

A localhost AI agent command center for **Claude Code**, **Codex**, and **Antigravity (`agy`)**. Run multi-model peer reviews in parallel, arbitrate disagreements, and loop automatically until every model marks **SETTLED** — producing a **Final Settled Plan** and a **Consolidated Per-Model Findings Report**.

## Quick Start

Requires Node.js 24+.

```sh
npm start
```

Open the launch URL printed in your terminal (`http://127.0.0.1:4310/#ticket=...`).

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

Run data and content-addressed Markdown artifacts are stored locally under `~/.multi-brand-agents/` (override via `COMMAND_CENTER_DATA`; override port via `COMMAND_CENTER_PORT`; override CLI paths via `COMMAND_CENTER_CLAUDE_PATH`, `COMMAND_CENTER_CODEX_PATH`, `COMMAND_CENTER_AGY_PATH`).

## Tests

```sh
npm test
```

See [codex-plan.md](codex-plan.md) and [agent-handoff.md](agent-handoff.md) for architecture and CLI handoff details.
