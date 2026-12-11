**English** | [မြန်မာ](guide.my.md)

# MultiBrand Agents (MBA) usage guide

[README](../README.md)

MBA is a local web app that runs on your computer. One AI model (the **Lead Author**) writes a plan. Other models
(**Peer Reviewers**) review it at the same time. The author revises the plan until every reviewer marks it
**SETTLED**. You can then implement the settled plan in an isolated copy of your repository.

The screenshots come from a demo data folder with scratch repositories. Your run history will look different.

Contents

1. [Install and first run](#1-install-and-first-run) (and [No AI CLI installed yet?](#no-ai-cli-installed-yet))
2. [Plan a new feature with the consensus loop](#2-plan-a-new-feature-with-the-consensus-loop)
3. [Review an existing plan](#3-review-an-existing-plan)
4. [Discuss requirements first](#4-discuss-requirements-first)
5. [Study folders and live read-only access](#5-study-folders-and-live-read-only-access)
6. [Run settings and tooltips](#6-run-settings-and-tooltips)
7. [Git history panel](#7-git-history-panel)
8. [Implement a settled plan](#8-implement-a-settled-plan)
9. [Call MBA from another agent (MCP and CLI)](#9-call-mba-from-another-agent-mcp-and-cli)
10. [Platform notes (Windows and Linux)](#10-platform-notes-windows-and-linux)
11. [Safety notes](#11-safety-notes)
12. [Known limitations](#12-known-limitations)

---

## 1. Install and first run

### Prerequisites

You can try MBA with nothing but Node.js: **manual planning** (you paste Markdown between the steps) needs no agent CLI
and no API key. macOS runs every feature. Native Windows runs the UI, manual planning, API providers and the Claude Code
CLI (see [section 10](#10-platform-notes-windows-and-linux)); Linux and WSL run the UI and manual planning only.

| What | Needed for | Notes |
|---|---|---|
| **Node.js 24 or newer** | everything | MBA has no npm dependencies, so there is no `npm install` step. |
| **git** | implementation runs and the git history panel | Planning works without git. The launchers warn if git is missing. |
| At least one agent | model calls | **Claude Code** (`claude`), **Codex** (`codex`), **Antigravity** (`agy`), or an API key. Without any of them you can still plan manually by pasting Markdown. |

**Installing Node.js 24+ and git.** Run `node -v` first; if it prints `v24` or higher, Node is ready.

| OS | Node.js 24+ | git (optional) |
|---|---|---|
| macOS | `brew install node`, or the LTS installer from [nodejs.org](https://nodejs.org/en/download) | `xcode-select --install` or `brew install git` |
| Windows | `winget install OpenJS.NodeJS.LTS` (PowerShell), or the LTS installer from [nodejs.org](https://nodejs.org/en/download); open a new terminal afterwards | `winget install Git.Git` |
| Linux | your distribution's Node 24+ package, or [nodejs.org](https://nodejs.org/en/download) | your package manager (`apt install git`, `dnf install git`) |

### Start MBA

```sh
git clone https://github.com/zawphyooo/multiBrandAgents.git
cd multiBrandAgents
./start.sh          # macOS / Linux
```

Without git, download and extract the repository archive (ZIP) instead, then open a terminal in that folder.

On Windows, double-click `start.cmd` or run it from a terminal.

The launcher does the following:

1. Checks that Node.js is version 24 or newer. If it is older or missing, the launcher stops and shows the download link.
2. Checks for git. If git is missing, it prints a note and continues.
3. Starts the server on `127.0.0.1` (port 4310, or a free port if 4310 is taken).
4. Opens the sign-in link in your default browser. The link works once and expires after 10 minutes.

The terminal shows something like this:

```text
Command Center is running at http://127.0.0.1:4310
  Sign in: open this link (works once, expires in 10 minutes; every restart needs the new link): http://127.0.0.1:4310/#ticket=…
  Opening the sign-in link in your default browser (set MBA_NO_BROWSER=1 to skip)...
```

- To start without opening a browser, set `MBA_NO_BROWSER=1`: `MBA_NO_BROWSER=1 ./start.sh` (macOS / Linux),
  `set MBA_NO_BROWSER=1` before `start.cmd` (Windows Command Prompt), or `$env:MBA_NO_BROWSER=1; .\start.cmd`
  (Windows PowerShell). Then copy the link from the terminal yourself.
- To stop MBA, press **Ctrl+C** in the terminal where it runs (on Windows you can also close the window).
- `npm start` starts the same server but never opens a browser.
- Use the address the server prints (4310 unless that port was taken). A browser stays signed in until MBA stops.
  Every start makes a new session, so after a restart open the new sign-in link (the launchers open it for you; with
  `npm start`, open the printed link). To sign in another browser, restart MBA and use the new link.
- To sign out every browser, stop MBA.
- The terminal output contains the sign-in link. Do not share terminal captures or logs of a start that is less than
  10 minutes old.
- Useful environment variables: `COMMAND_CENTER_PORT` (port), `COMMAND_CENTER_DATA` (data folder, default
  `~/.multi-brand-agents`, which is `%USERPROFILE%\.multi-brand-agents` on Windows), and `COMMAND_CENTER_CLAUDE_PATH`, `COMMAND_CENTER_CODEX_PATH`, `COMMAND_CENTER_AGY_PATH`
  (CLI locations).

The sign-in link makes it harder for other programs on your computer to use MBA, and with it your signed-in CLI
accounts: the session cookie is specific to the port, and every request also needs a token that only the signed-in MBA
page holds. Both are new on every start, so a program that takes MBA's port while MBA is stopped cannot reuse them. It
does not protect against software running as your own user account. Do not share the link.

### Setup & sign-in panel

The sidebar lists the agent CLIs MBA found under **Providers**. Open **Setup & sign-in** in the sidebar, or go to
**⚙ Settings → Prerequisites & sign-in**, to see the following for each CLI:

- whether it is installed (path and version)
- whether it is signed in
- whether it is allowed on this platform
- **What to do** next

On a first run with no usable agent, the panel opens by itself.

![⚙ Settings → Prerequisites & sign-in: Claude Code ready, Codex needs sign-in](images/settings-prerequisites.png)

### No AI CLI installed yet?

If no agent CLI is installed, the sidebar shows **setup required** for Claude, Codex and Antigravity, with the message
**No usable agents found**. The **Setup & sign-in** panel opens by itself, and each CLI is marked **Not installed** with
its install and sign-in commands under **What to do**.

![First run with no agent CLI: the Setup & sign-in panel opens in the sidebar](images/nocli-sidebar.png)

![The sidebar panel's What to do steps for each CLI](images/nocli-sidebar-steps.png)

**⚙ Settings → Prerequisites & sign-in** shows the same steps on a wider page:

![⚙ Settings → Prerequisites & sign-in with all three CLIs not installed](images/nocli-settings.png)

You have two ways forward.

**Option A: install a CLI and sign in**

1. Run the install command shown for one CLI, for example `curl -fsSL https://claude.ai/install.sh | bash` (macOS /
   Linux), `irm https://claude.ai/install.ps1 | iex` (Windows PowerShell) or `npm install -g @anthropic-ai/claude-code`
   (any platform) for Claude Code, or `npm install -g @openai/codex` for Codex. For
   Antigravity, install the CLI (Windows: `irm https://antigravity.google/cli/install.ps1 | iex`); the app alone is not enough.
2. Sign in once in a terminal: `claude auth login` or `codex login`. For Antigravity, run `agy` once and sign in in the
   browser (Windows: `& "$env:LOCALAPPDATA\agy\bin\agy.exe"`), then type `/quit`.
3. Press **Re-check** in the panel (or **↻** next to **Providers**); no restart is needed. The CLI turns **Ready**, and you can pick it in the
   run form.

If a CLI is installed but not signed in, the panel marks it **Sign in needed** and shows only the sign-in step:

![Codex installed but Sign in needed; Claude Code and Antigravity not installed](images/nocli-signin-needed.png)

**Option B: use an API key from an environment variable (macOS and Windows)**

API providers work on macOS and Windows (not yet on Linux/WSL; see [section 10](#10-platform-notes-windows-and-linux)).

1. Quit MBA (**Ctrl+C**). Store the key in an environment variable, for example with `./scripts/set-api-key.sh`
   (macOS) or `scripts\set-api-key.cmd` (Windows, sets `ANTHROPIC_API_KEY`); see
   [below](#use-an-api-key-from-an-environment-variable-instead). Start MBA again from a new terminal.
2. Go to **⚙ Settings → API providers → + Add API provider**, pick the vendor, set **Key source** to
   **Environment variable** (the variable name is filled in), and press **Save settings**. Confirm the destination host
   when MBA asks.
3. If you later install Claude Code or Codex, you can also switch it to API-key mode (see
   [below](#use-an-api-key-from-an-environment-variable-instead)).

Until then you can still plan yourself: **Paste Markdown** works as a manual author or reviewer.

### Sign in to the CLIs

MBA cannot sign in for you. Each CLI uses its own web sign-in. Antigravity supports its own sign-in only (no API-key
mode). You complete it once in a terminal or in the vendor's app,
and MBA then checks the result. These checks never make a paid call.

| CLI | Install | Sign in |
|---|---|---|
| Claude Code | `curl -fsSL https://claude.ai/install.sh \| bash` (macOS / Linux), `irm https://claude.ai/install.ps1 \| iex` (Windows PowerShell), or `npm install -g @anthropic-ai/claude-code` (any platform) | `claude auth login` (or run `claude` and log in) |
| Codex | `npm install -g @openai/codex` | `codex login` |
| Antigravity | download the app from antigravity.google | sign in inside the Antigravity app |

After signing in, press **Re-check** in the panel or **↻** next to **Providers**. MBA does not need a restart: it looks
for the CLIs again (including `%APPDATA%\npm` and `%LOCALAPPDATA%\agy\bin` on Windows, even when they are not on PATH).

### Use an API key from an environment variable instead

You can use an API key instead of a subscription sign-in. Calls are then billed per token.

1. Store the key in an environment variable. The helper scripts ask for the key with hidden input, so it never appears
   on screen, in shell history or in MBA's files:
   - **macOS:** run `./scripts/set-api-key.sh`. It saves `MBA_ANTHROPIC_API_KEY` in `~/.zshenv`. The script refuses
     `ANTHROPIC_API_KEY`, because Claude Code in your own terminals would then bill that key instead of your claude.ai
     login. Pass another name as the first argument if you need one.
   - **Windows:** double-click `scripts\set-api-key.cmd`. It saves `ANTHROPIC_API_KEY` in your user environment.
   - Or set it by hand for one session: `export NAME=…` (macOS / Linux), `set NAME=…` (Windows Command Prompt), or
     `$env:NAME="…"` (Windows PowerShell).
2. Start MBA again from a **new** terminal (or a new double-click on `start.cmd`), so that it sees the variable.
3. Go to **⚙ Settings → Built-in agents**. For Claude Code or Codex, set **Authentication** to
   **API key (billed per token)** and **Key source** to **Environment variable**. **Variable name** is filled in with
   `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`; change it to `MBA_ANTHROPIC_API_KEY` if you used the macOS script.
4. Press **Save settings**. The panel shows whether the variable is set in MBA's environment.

MBA stores only the variable name. It reads the value when a call starts and passes it only to that one call. The value
is never written to settings, logs or run records, and it is never shown in the UI. If you change the variable, restart
MBA.

![Built-in agent in API-key mode, reading ANTHROPIC_API_KEY from the environment](images/settings-api-key-env.png)

**API providers** (**⚙ Settings → API providers → + Add API provider**; macOS and Windows) call a vendor's HTTP API
directly, with no CLI. They can use **Key source → Environment variable** in the same way, or a stored key (macOS
Keychain, DPAPI on Windows; `secrets.json` with mode 0600 where neither is available). Before first use,
MBA asks you to confirm the host your plan content is sent to. API providers have no repository access. They only get
the reference files you pin.

![Adding an API provider whose key comes from OPENAI_API_KEY](images/settings-api-provider.png)

---

## 2. Plan a new feature with the consensus loop

1. Press **+ New run**.
2. Keep **Consensus Settlement Loop** (recommended) and **Draft a new plan from task**.
3. Describe the feature in **Task & goals**.
4. In **Consensus participants & loop bounds**, pick the **Lead Author & Consolidator** and 1–4 **Peer Reviewers** (the maximum can be raised to 8 in **⚙ Settings → Limits**).
   For each one you can choose a model and an effort level. **Paste Markdown** is a manual reviewer: you paste its
   review yourself.
5. Press **Draft, peer-review & settle plan across models →**.

![New workflow form with a task, the lead author and three peer reviewers](images/composer-new.png)

Before you start, look at **What will run** at the bottom of the form (or press **View run preview**). It shows each
step and the maximum number of model calls. Runs that use billed providers ask for confirmation first.

![Run preview: clarify, brief, Plan v1, then up to 3 review rounds, at most 18 model calls](images/composer-run-preview.png)

### How a run proceeds

- **Round 1:** the author writes **Plan v1**. All reviewers review it in parallel. Each reviewer returns
  `SETTLED` or `NEEDS_REVISION` with blocking findings.
- If any reviewer asks for revisions, the author consolidates the reviews, decides disagreements in **Resolution
  Notes**, and writes **Plan v2**. All reviewers then check v2. This repeats up to **Max rounds** (default 3).
- When every reviewer marks SETTLED, the run is **Settled** and the last version becomes the **Final Settled Plan**.

### Flow view and List view

Use the **List / Flow** switch at the top right to change views.

**Flow** shows the run as a map: request, plan versions, each reviewer per round, revisions and the outcome. Each node
shows the model, time, tokens and cost, and the verdict (**Revise (2)**, **Settled ✓**). Use **Fit**, **Follow**,
**R1/R2** and **Fold completed rounds** to move around the map, and **⤢ Full screen** for more space.
**Run overview** summarises calls, time and cost.

![Flow view of a settled two-round run with the Run overview panel](images/flow-settled.png)

Click a node to open its details: the reviewer's verdict, its findings and the full review document.

![A reviewer node opened: NEEDS_REVISION with two blocking findings](images/flow-node-details.png)

**List** shows the same run as tabs:

- **Settled Plan (vN) ✓** — the final plan. You can view it **Rendered** or as **Markdown Source**, use **Copy**,
  **Download .md** or **Save to folder…**, or press **Show in Burmese**, which costs one extra model call (the
  translating agent is set in **⚙ Settings → Defaults**; by default the run's lead author).
- **Findings & Settlement Report** — a convergence matrix across rounds, each model's findings and disagreements, the
  resolution log, and token/time usage.
- **Round Timeline** — every round with each reviewer's verdict.
- **Plan Diff** — a line-by-line diff between plan versions (for example v1 ↔ final).
- **Implement** — shown when implementation is enabled (section 8).

![List view: the Final Settled Plan with Copy, Download and Save to folder](images/list-final-plan.png)

![List view: Findings & Settlement Report](images/list-findings.png)

![Plan Diff between Plan v1 and the settled Plan v2](images/list-plan-diff.png)

### Findings, accepting, +1 round and the budget

If **Max rounds** is reached before every reviewer agrees, the run stops as **UNSETTLED · MAX ROUNDS**. The
**Unresolved points** panel lists each reviewer's remaining blocking findings.

![Unsettled run with the unresolved blocking finding](images/unsettled.png)

Press **↓ Go to the decision** and choose one of these:

- **+1 Settlement Round (Revise & Re-verify)** — the author revises once more and all reviewers check again. The total
  number of rounds is capped in ⚙ Settings → Limits.
- **Accept Current Plan as Final** — keep the latest version as the final plan, even though not every reviewer agreed.
  The plan is then marked as accepted by you.

![The decision: +1 settlement round or accept the current plan](images/unsettled-decision.png)

**Model call budget.** A run can have a cap on model calls (set in **Run settings** or **⚙ Settings → Limits**; 0 = no
cap). Only real provider calls count; pasted Markdown is free. If the next step would go over the cap, the run pauses as
**Model call budget reached**. You can then set **Raise by** N and press **Raise budget & continue**, or accept the
current plan. A round starts only if all of its reviewer calls fit in the budget.

**Single-Pass Pipeline** is the other workflow mode: one fixed pass (Plan → Review → Revise, Review & Revise, or Review
only), with no re-verification loop. Single-pass runs are not subject to the model call budget.

---

## 3. Review an existing plan

If you already have a plan (written by you or by another agent):

1. Press **+ New run** and choose **Start from an existing plan (.md)**.
2. Under **Existing plan source**, choose **Paste Markdown**, or choose **Link file from project folder** and pick a
   `.md` file from the study folder (section 5).
3. Optionally, add a **Review focus / criteria** under **Focus instructions & project constraints**, for example
   "security boundaries and crash recovery".
4. Pick the reviewers and start. Round 1 reviews your plan as **Plan v1**. The loop then continues as in section 2.

![Starting from an existing plan pasted as Markdown](images/composer-existing-plan.png)

---

## 4. Discuss requirements first

**Discuss requirements first** is on by default. Before drafting, the Lead Author asks you a few clarifying questions.
You answer them in the panel that appears at the top of the run. After that, the author writes a **Requirements Brief**
that the reviewers also check.

- **Clarify turns** in Run settings limits how many question-and-answer turns the author can use.
- After you confirm, the brief and the full question-and-answer transcript appear in the **Requirements Brief** tab.
- Turn the option off when the task is already fully specified. This saves model calls.

![Discuss requirements: the author's understanding, assumptions and clarifying questions](images/clarify-questions.png)

Type your answers and press **Send answer** for another turn, or **Skip & draft plan now** to draft from the current brief.
Open **Requirements brief (edit, then confirm early if you like)** to edit the brief before you confirm it.

![Answering the questions; Send answer or Skip & draft plan now](images/clarify-answer.png)

---

## 5. Study folders and live read-only access

Open **Study folders & codebase access (optional)** in the form, type a folder path and press **Inspect folder**. MBA
shows how many files it indexed and the git state (for example `git:main@b9aceda · clean`). It may also suggest tasks
taken from the folder; these suggestions are free and make no model call.

![A study folder inspected, with Live Read-Only Repo Access and its git history](images/composer-study-folders.png)

Under **How should agents inspect this codebase?**, choose one of these:

- **Live Read-Only Repo Access** — agents open files in the folder themselves. This gives the best results but uses
  more tokens. With tool restrictions on:
  - **Claude** gets `Read,Glob,Grep,Bash`. Bash is there so read-only commands can run: MBA relies on Claude Code's own
    read-only command classifier, and a command it does not class as read-only needs approval, which is denied (or held
    for you with **Ask me before blocked tools**).
  - **Codex** runs with `--sandbox read-only`.
  - **Antigravity** has file writes, MCP and URL actions denied, and may run only a fixed list of read-only command
    prefixes (such as `git status`, `git log`, `git diff`, `ls`, `cat`, `grep`, `rg`); every other command is denied.
  - git commands can run helpers that the repository's git configuration names (for example a diff driver or
    `core.fsmonitor`). Use live access only with repositories whose git configuration you trust.
  - If a live folder contains `.agents/hooks.json`, MBA scans it and asks you to trust it explicitly before Antigravity
    runs there.
- **Selected Reference Files Only** — agents run in an empty scratch folder and get the files you tick under
  **Pinned reference files** (25 files / 256 KiB by default, adjustable). Claude and Antigravity have no file-reading
  tool there. Codex still runs under its read-only sandbox, which can read other files your user account can read, so
  for Codex the scratch folder is not a read barrier.

Other options:

- **+ Add another folder** links up to 5 folders, each with its own access mode. The first folder drives suggestions and
  the linked plan file.
- **Plan output folder (optional)** sets where **Save to folder…** writes the final plan. It can be a new folder; MBA creates it
  after you confirm.
- **Focus instructions & project constraints** holds extra context such as the tech stack, non-goals and limits.

API providers and custom CLI agents always see folders as reference files only.

---

## 6. Run settings and tooltips

Open **Run settings** on the right side of the form. The values are prefilled from Settings and apply to this run only:

| Setting | Meaning |
|---|---|
| **Max rounds** | review → revise rounds before the run stops (you can add rounds afterwards) |
| **Clarify turns** | question turns for Discuss requirements first |
| **Model call budget** | cap for this run (blank = Settings default, 0 = no cap) |
| **Timeout per call (minutes)** | a call that runs longer than this is stopped (1–60) |
| **Reference files / Reference context KiB** | how many pinned files, and how much of them, are sent with each prompt |
| **Allow live read-only repo access** | off = agents see only the reference files |
| **Allow tools for this run** | extra tools, for example `WebFetch`; only matters while tool restrictions are on |
| **Ask me before blocked tools (Claude)** | show an Allow/Deny prompt instead of denying a blocked tool |
| **Tool restrictions** | on = read-only sandboxes; off = full access (see section 11) |

**Save as default** writes these values back to Settings. **Reset to defaults** reloads the values from Settings. The ranges shown next to
each label come from **⚙ Settings → Limits**.

**Tooltips:** a label with **ⓘ** has a tooltip. Hold the mouse over the label to read what the setting does. This works
in the run form and in every Settings section.

![Run settings next to the study folder section](images/composer-run-settings.png)

---

## 7. Git history panel

When a run's folder is a git repository, the **Git history** panel shows its recent commits next to the run. In the form
it appears under the study folder. Use **Git history ▸** / **Hide git history** to show or hide it.

For implementation runs, the panel labels the commits with what the run did:

- **run base** — the commit the run started from
- **R1 / R2** — the candidate commit of each round, with the reviewers' verdicts
- **landed (squash)** / **landed (merge)** — the commit that delivery added to your branch
- **kept as `mba/…`** — the branch created by Keep as branch

Click a commit to see its SHA, subject, author and time.

![Implementation run: Code diff with the git history panel (run base → R2 → landed squash)](images/impl-diff.png)

![Settled plan with its kept implementation branch in the git history](images/git-history.png)

---

## 8. Implement a settled plan

Implementation is **experimental** and **off by default**. It is available on **macOS only**, because it relies on
macOS sandboxing (see [section 10](#10-platform-notes-windows-and-linux)).

### Turn it on

Go to **⚙ Settings → Implementation**, tick **Enable implementation runs (experimental)**, and press **Save settings**.
In the same section you can set:

- **Workspace folder** (empty = `impl/` inside the data folder)
- **Branch prefix** (default `mba/`)
- **Default check network**
- baseline checks, and the round and timeout limits
- **Storage** — lists and removes workspace folders that are no longer used

![⚙ Settings → Implementation](images/settings-implementation.png)

### Record canaries (for the Confined agent and CLI reviewers)

A fresh install has no recorded canaries, so the **Confined agent** implementer and the CLI code reviewers start out
unavailable ("No passing … canary is recorded"). Record a canary once per CLI and CLI version from the MBA folder, with
a cheap model, pointing `--data` at your data folder (`~/.multi-brand-agents` unless you set `COMMAND_CENTER_DATA`).
Each canary makes a few real model calls:

```sh
# CLI code reviewers (enclosed diff review):
node scripts/implement-canary.mjs --cli claude --model <cheap model> --record --data ~/.multi-brand-agents
# Confined agent implementer:
node scripts/provider-spike.mjs --cli claude --profile write --model <cheap model> --record --data ~/.multi-brand-agents
# Reviewers with folder access (read-only export):
node scripts/provider-spike.mjs --cli claude --profile folder-review --model <cheap model> --record --data ~/.multi-brand-agents
```

Use `--cli codex` or `--cli agy` for the other CLIs. Only a passing result is recorded, bound to the installed CLI
version; after a CLI update, record it again. Then reopen **Implement this plan…**.

### Start an implementation

Open a settled planning run. Go to the **Implement** tab (List view) or the outcome node (Flow view), then press
**Implement this plan…**.

![Implement this plan: target folder, implementer, reviewers and checks](images/impl-start.png)

- **Target folder** — a git repository, by default the plan's first study folder. MBA works in a private copy (a
  workspace), never in your working tree.
- **Set up git here** — if the folder has no git repository, or no commits yet, MBA offers to run `git init -b main` and
  make one initial commit of the current files (`.gitignore` is respected). It asks you to confirm first.
- **Implementer**:
  - **Manual** — you edit the files yourself. When the badge says **YOUR TURN TO EDIT**, copy the workspace path,
    edit the files there, add notes, then press **Snapshot and test**.
  - **Confined agent** — a CLI agent edits the workspace inside a write sandbox. It is offered only for a CLI whose
    write canary passed for the installed version. (A canary is a small recorded self-test that proves the CLI's
    sandbox blocks what it should.)
  - **Lead author agent** — the planning run's lead-author CLI edits the workspace **unconfined** (inside the workspace
    copy only). It is offered only when the planning run had tool restrictions off, and you must tick
    **I understand that the agent runs unconfined inside the workspace copy**.
- **Reviewers** — API providers, eligible CLIs, or **Manual paste**. They review the diff. **folder access (read-only
  export)** also gives a reviewer a read-only copy of the tree, where its canary allows it.
- **Setup commands** and **Checks** — one per line, as `name: command`, for example `install: npm ci` and
  `test: npm test`. Click a suggestion from `package.json` to add it. **Run checks** sets where checks run:
  **in the app jail**, **by me (user-run)**, or **unjailed**. **Network** sets their network access:
  **loopback**, **none** or **full**.
- **Rounds**, **Gate fixes per round**, **Model call budget**, and **Run the checks on the base commit first**
  (baseline).
- **When the run settles** — **Wait for me**, **Merge automatically (squash)**, or **Apply as uncommitted changes
  automatically**. Automatic delivery happens only with complete evidence and no warning to acknowledge. A run that ends
  unsettled is never delivered automatically.
- **Who receives your code** lists every recipient. **Check** runs the preflight (it checks the repository, the base commit, uncommitted changes and the check
  settings); then press **Start implementation**.

![Checks, limits, auto-delivery and the disclosure summary](images/impl-start-checks.png)

If the target folder is not a git repository yet, the form says so and offers **Set up git here**:

![Set up git here for a folder without a repository](images/impl-setup-git.png)

### Follow the run, read the checks and review the diff

An implementation run moves through these stages: workspace → implement → checks (the gate) → diff review. If checks
fail, a fix pass follows. If a reviewer says NEEDS_REVISION, a fix round follows.

- The **Progress** tab shows each round, its check results with full logs, and the review batches.
- The **Code diff** tab shows the diff per round, either **Cumulative** or **Since last review**.

![Implementation flow: workspace, implement, checks, two review rounds, merged](images/impl-flow.png)

![Progress tab: the merged card with Undo, the workspace facts and each round](images/impl-progress.png)

### Deliver

At **READY TO MERGE**, choose one of these:

- **Keep as branch** — copies the reviewed commit into your repository as a new branch (`mba/<slug>-<id>`). Nothing is
  merged, pushed or checked out. MBA shows the commands to land the branch yourself, for example
  `git merge --squash --no-overwrite-ignore mba/…` followed by `git commit`.
- **Check merge and other options → Merge into main** — an in-app merge: **Squash into one commit** or **Keep
  history**. MBA first runs a preflight. It shows **Undo** afterwards. Your hooks are not run and nothing is pushed.
- **Apply as uncommitted changes** — runs `git apply` on your working tree. Nothing is committed.
- **Download patch** — saves the change as a patch file.
- **Update onto latest** — offered when your branch got new commits during the run. MBA merges them into the
  candidate, runs the checks again and asks for an integration review. If there is a conflict, you resolve it first.

![A delivered run kept as a branch, with the commands to land it](images/impl-kept-branch.png)

---

## 9. Call MBA from another agent (MCP and CLI)

Other agents can ask a running MBA for a settled plan. You then decide whether to implement it in that agent or in MBA.
MBA must be running. The bridge talks only to `127.0.0.1`. It finds MBA's port in `<data dir>/server.json` (written by
the running server, removed on shutdown; `COMMAND_CENTER_PORT` overrides it). For every request it opens one
connection, checks on that connection that the listener really is that MBA instance, and only then sends the secrets
from `<data dir>/session.json` over the same connection. It never follows redirects. Only your user account can read
both files.

### MCP server

Use the absolute path of your clone:

```sh
# Claude Code
claude mcp add mba -- node /path/to/multiBrandAgents/src/mcp-server.mjs
# Antigravity
agy mcp add mba node /path/to/multiBrandAgents/src/mcp-server.mjs
```

For Codex, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.mba]
command = "node"
args = ["/path/to/multiBrandAgents/src/mcp-server.mjs"]
tool_timeout_sec = 900
```

For **Claude Desktop**, add an `mcpServers` entry to `claude_desktop_config.json` (macOS:
`~/Library/Application Support/Claude/claude_desktop_config.json`; Windows: `%APPDATA%\Claude\claude_desktop_config.json`;
on Windows write the path as `C:\\path\\to\\multiBrandAgents\\src\\mcp-server.mjs`), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "mba": {
      "command": "node",
      "args": ["/path/to/multiBrandAgents/src/mcp-server.mjs"]
    }
  }
}
```

| Tool | What it does |
|---|---|
| `plan_start` | starts a consensus run: `task`, optional `folder`, `author`, `reviewers`, `maxRounds` (1–6), `maxModelCalls`, `title`, `existingPlan`. If you omit the roster, MBA uses every ready CLI. |
| `plan_result` | waits up to `waitSeconds` (default 240, max 900) and returns the final plan Markdown once the run is settled or unsettled. While the run is still going, call it again. |
| `plan_accept` | accepts an unsettled plan as final (only when the user agrees) |
| `mba_agents` | lists the ready providers and their models |

**Example prompt** to give the agent:

```text
Use the mba MCP tools to plan <task> for this folder, wait for the settled plan, then show it to me before implementing.
```

The agent calls `plan_start` (with the folder), then `plan_result` until the run is settled or unsettled, and shows you
the plan. If the run ends unsettled, it asks you before it calls `plan_accept`.

Only one MBA run can be active at a time, and a run often takes 10–60 minutes. Give the client a long tool timeout
(Claude Code: `MCP_TOOL_TIMEOUT=900000`, in ms). Most clients need a new session after you register the server. If MBA
uses a non-default data folder or port, start the MCP server with the same `COMMAND_CENTER_DATA` /
`COMMAND_CENTER_PORT`.

### Command line

```sh
node scripts/mba.mjs plan "Add a health endpoint" --folder . --rounds 2 --wait --out plan.md
node scripts/mba.mjs result <runId> --wait
```

`plan` also takes `--title`. Without `--out`, the plan is printed to standard output. `--folder .` is the current folder (relative paths are resolved). `COMMAND_CENTER_DATA` / `COMMAND_CENTER_PORT` apply here too.

The run also appears in MBA's run history, where you can follow it in Flow view.

---

## 10. Platform notes (Windows and Linux)

macOS is the verified platform: everything works there. Native Windows support is being added in stages; the features
that are on show as **On (unverified)** in Settings → Platform until they have the same coverage as on macOS. **⚙ Settings → Platform** shows what is on, with the reason for each
feature that is off.

![⚙ Settings → Platform capability matrix (macOS: everything on)](images/settings-platform.png)

What works on Windows now:

- `start.cmd` — checks Node.js and git, starts the server, and opens the sign-in link (`MBA_NO_BROWSER=1` skips the
  browser). Tested on Windows 11 with Node 24.
- The localhost UI, run history, Settings, the Setup & sign-in panel, and **manual planning** (Paste Markdown).
- **Claude Code**, **Codex** and **Antigravity** as planning agents, in scratch mode (reference files only), started inside a
  Windows Job Object. Codex comes from `npm install -g @openai/codex`; the Antigravity **CLI** must be installed separately from
  the Antigravity app with `irm https://antigravity.google/cli/install.ps1 | iex` (it lands in `%LOCALAPPDATA%\agy\bin`, where MBA
  finds it), then signed in once by running `agy`.
  MBA compiles the job launcher once with the .NET Framework compiler (`csc.exe`) that ships with Windows. If that
  compiler is missing, turn on .NET Framework 4.8 in Windows Features.
- **API providers** (API planning) and Claude Code in API-key mode, with a key stored by MBA (encrypted with DPAPI in
  `%LOCALAPPDATA%\MBA`) or from an environment variable (read case-insensitively), for example `ANTHROPIC_API_KEY` set
  with `scripts\set-api-key.cmd`. Verified with a real end-to-end run on Windows 11.

Still off on Windows: custom CLI agents, live read-only repository access,
implementation, checks and delivery. **⚙ Settings → Platform** shows the reason for each feature that is off.

**Linux** (and WSL): `start.sh` runs, and the UI and manual planning (Paste Markdown) work, unverified. Agent CLIs, API
providers, live repository access and implementation are off.

---

## 11. Safety notes

### Tool restrictions

**Tool restrictions** is a per-run switch (default in **⚙ Settings → Defaults**). When a run has them off, it shows a red
**TOOL RESTRICTIONS: OFF** badge.

- **On** — agents are sandboxed. With live access they can only read your folders. Write, command and network tools are
  blocked, or held for your Allow/Deny when **Ask me before blocked tools** is on.
- **Off** — agents get full tool access, with no blocks and no holds. They can **edit or delete files in your study
  folders and run any command, including network access**. Use this only with folders that are backed up or under git.
  The **Lead author agent** implementer requires this setting, and then runs unconfined inside the workspace copy.

### What stays local

- MBA accepts connections on `127.0.0.1` only. Every request needs the sign-in cookie and the page's request token.
  Requests from other websites are blocked by Host, Origin and CSRF checks.
- Runs, plans, reviews, settings and artifacts are stored in your data folder (`~/.multi-brand-agents` by default, `%USERPROFILE%\.multi-brand-agents` on
  Windows).
  MBA itself sends no usage data anywhere.
- Stored API keys are kept in the macOS Keychain, in DPAPI on Windows, or in a `secrets.json` file (mode 0600) with a
  warning in the UI. For environment-variable keys, only the variable name is stored.
- Implementation works in a private workspace copy. Your repository changes only when you choose Keep as branch, Merge,
  or Apply (or auto-delivery does it for you).

### Security boundaries

The sandboxes limit what agents can do; they are not full isolation. On macOS, the app jail denies reads of your home
folder and `/Volumes` (except the folders a run needs), but other system paths stay readable. So that the agent CLIs can
use their sign-in and caches, the jail also allows reading and writing `~/Library/Caches` and reading
`~/Library/Keychains`, plus each CLI's own state folder. The jail alone therefore does not hide the macOS Keychain
(where MBA stores API keys) from a jailed CLI. The confined implementer
keeps general outbound network access (so its CLI can reach its vendor); only MBA's own port is blocked. Custom CLI
agents run with your normal user permissions in an empty scratch folder, so confirm only commands you trust. On Windows,
the Job Object controls process lifetime (child processes end with the run); it is not a security sandbox.

### What leaves your computer

- Prompts, plans and the files that agents read go to the model provider behind each agent: Anthropic for Claude,
  OpenAI for Codex, Google for Antigravity, or the API provider host you confirmed.
- For implementation runs, **Who receives your code** lists every recipient before you start.
- **Show in Burmese** sends the document to the translation agent (one extra model call). That agent is set in
  **⚙ Settings → Defaults**; by default it is the run's lead author.

## 12. Known limitations

As of December 2026 (agy 1.5.27, codex 0.173.0, Claude Code 2.1.337):

| Area | Limitation | What you can do |
| --- | --- | --- |
| Antigravity tools in code review | agy cannot remove its tools, only refuse them. During a diff review it may try to read files; every attempt is denied and nothing leaves the sandbox. | Nothing; the attempts show as denied in the run. |
| Implementation on Windows and Linux | Off (macOS only): it needs a verified sandbox, git and worktree behaviour on those systems. | Plan on Windows; implement on a Mac. |
| Custom CLIs on Windows | Off until each passes the Windows containment check; Claude Code, Codex and Antigravity are on. | Use a built-in CLI or an API provider on Windows. |
| Linux and WSL | UI and manual planning only. | Use macOS or Windows for agent runs. |
| Sign-in checks | The Setup & sign-in panel's checks are best effort. A state shown as "unknown" is not an error. | Run the CLI once yourself to sign in, then press **Re-check**. |
| One active run at a time | MBA runs one workflow at a time (implementation runs that wait for you do not block others). | Queue the next run after the current one finishes. |
| Cost | Every reviewer call is a full model call; long plans and many rounds add up. | Set a **Model call budget** in Run settings and keep the plan target size small. |
| Sign-in for subscription CLIs | MBA cannot sign in to Claude Code, Codex or Antigravity for you. | Sign in with each CLI, or use an API key from an environment variable. |
