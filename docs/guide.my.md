[English](guide.md) | **မြန်မာ**

# MultiBrand Agents (MBA) အသုံးပြုနည်း လမ်းညွှန်

[README](../README.md)

MBA သည် သင့်ကွန်ပျူတာပေါ်တွင်သာ run သော web app တစ်ခုဖြစ်သည်။ AI model တစ်ခု (**Lead Author**) က plan ကို ရေးသည်။ အခြား
model များ (**Peer Reviewers**) က ထို plan ကို တစ်ပြိုင်နက် review လုပ်သည်။ reviewer အားလုံးက **SETTLED** ဟု မှတ်သည်အထိ
author က plan ကို ပြင်ရေးသည်။ ထို့နောက် အတည်ဖြစ်သော plan ကို သင့် repository ၏ သီးခြားမိတ္တူ (copy) တစ်ခုထဲတွင်
အကောင်အထည်ဖော်နိုင်သည်။

ဤလမ်းညွှန်တွင် UI ခလုတ်နှင့် အကွက်အမည်များကို English အတိုင်း ရေးထားသည်။ app ၏ ညာဘက်အပေါ်ရှိ **မြန်မာ** ခလုတ်ကို နှိပ်လျှင်
interface ကို မြန်မာလို ပြောင်းနိုင်သည်။ model များ ရေးသော plan နှင့် review များကမူ မူရင်းဘာသာအတိုင်း ကျန်နေမည်ဖြစ်ပြီး
**Show in Burmese** ဖြင့် ဘာသာပြန်ခိုင်းနိုင်သည်။

ပုံများသည် scratch repository များပါသော demo data folder မှ ဖြစ်သည်။ သင့် run history သည် ပုံနှင့် တူမည်မဟုတ်ပါ။

မာတိကာ

1. [ထည့်သွင်းခြင်းနှင့် ပထမဆုံး စတင်ခြင်း](#1-ထည့်သွင်းခြင်းနှင့်-ပထမဆုံး-စတင်ခြင်း) ([AI CLI တစ်ခုမှ မထည့်သွင်းရသေးပါသလား](#ai-cli-တစ်ခုမှ-မထည့်သွင်းရသေးပါသလား))
2. [Consensus loop ဖြင့် feature အသစ်အတွက် plan ရေးခြင်း](#2-consensus-loop-ဖြင့်-feature-အသစ်အတွက်-plan-ရေးခြင်း)
3. [ရှိပြီးသား plan ကို review လုပ်ခြင်း](#3-ရှိပြီးသား-plan-ကို-review-လုပ်ခြင်း)
4. [လိုအပ်ချက်များကို ဦးစွာ ဆွေးနွေးခြင်း (Discuss requirements first)](#4-လိုအပ်ချက်များကို-ဦးစွာ-ဆွေးနွေးခြင်း-discuss-requirements-first)
5. [Study folder များနှင့် live read-only access](#5-study-folder-များနှင့်-live-read-only-access)
6. [Run settings နှင့် tooltip များ](#6-run-settings-နှင့်-tooltip-များ)
7. [Git history panel](#7-git-history-panel)
8. [Settled plan ကို အကောင်အထည်ဖော်ခြင်း](#8-settled-plan-ကို-အကောင်အထည်ဖော်ခြင်း)
9. [အခြား agent မှ MBA ကို ခေါ်သုံးခြင်း (MCP နှင့် CLI)](#9-အခြား-agent-မှ-mba-ကို-ခေါ်သုံးခြင်း-mcp-နှင့်-cli)
10. [Platform မှတ်စု (Windows နှင့် Linux)](#10-platform-မှတ်စု-windows-နှင့်-linux)
11. [လုံခြုံရေး မှတ်စု](#11-လုံခြုံရေး-မှတ်စု)
12. [သိထားရမည့် ကန့်သတ်ချက်များ](#12-သိထားရမည့်-ကန့်သတ်ချက်များ)

---

## 1. ထည့်သွင်းခြင်းနှင့် ပထမဆုံး စတင်ခြင်း

### လိုအပ်ချက်များ

Node.js တစ်ခုတည်းဖြင့် MBA ကို စမ်းကြည့်နိုင်သည်- **manual planning** (အဆင့်တစ်ခုချင်းကြားတွင် Markdown ကို ကိုယ်တိုင်
paste လုပ်ခြင်း) အတွက် agent CLI (သို့) API key မလိုပါ။ macOS တွင် feature အားလုံး အလုပ်လုပ်သည်။ Native Windows တွင် UI၊
manual planning၊ API provider များနှင့် Claude Code CLI အလုပ်လုပ်သည် ([အပိုင်း ၁၀](#10-platform-မှတ်စု-windows-နှင့်-linux) ကို ကြည့်ပါ)။
Linux နှင့် WSL တွင် UI နှင့် manual planning သာ အလုပ်လုပ်သည်။

| အရာ | ဘာအတွက် လိုအပ်သနည်း | မှတ်ချက် |
|---|---|---|
| **Node.js 24 နှင့်အထက်** | အားလုံး | MBA တွင် npm dependency မရှိသဖြင့် `npm install` လုပ်ရန် မလိုပါ။ |
| **git** | implementation run များနှင့် git history panel | git မပါဘဲ plan ရေးနိုင်သည်။ git မရှိလျှင် launcher က သတိပေးချက် ပြသည်။ |
| agent အနည်းဆုံး တစ်ခု | model ခေါ်ဆိုမှုများ | **Claude Code** (`claude`)၊ **Codex** (`codex`)၊ **Antigravity** (`agy`) သို့မဟုတ် API key။ တစ်ခုမှ မရှိသော်လည်း Markdown ကို ကိုယ်တိုင် paste လုပ်၍ manual plan ရေးနိုင်သည်။ |

**Node.js 24+ နှင့် git ထည့်သွင်းနည်း။** ဦးစွာ `node -v` ကို run ပါ။ `v24` (သို့) အထက် ပြလျှင် Node အဆင်သင့် ဖြစ်ပြီးသားပါ။

| OS | Node.js 24+ | git (မဖြစ်မနေ မဟုတ်) |
|---|---|---|
| macOS | `brew install node` (သို့) [nodejs.org](https://nodejs.org/en/download) မှ LTS installer | `xcode-select --install` (သို့) `brew install git` |
| Windows | PowerShell တွင် `winget install OpenJS.NodeJS.LTS` (သို့) [nodejs.org](https://nodejs.org/en/download) မှ LTS installer၊ ပြီးလျှင် terminal အသစ် ဖွင့်ပါ | `winget install Git.Git` |
| Linux | distribution ၏ Node 24+ package (သို့) [nodejs.org](https://nodejs.org/en/download) | package manager (`apt install git`၊ `dnf install git`) |

### MBA ကို စတင်ခြင်း

```sh
git clone https://github.com/zawphyooo/multiBrandAgents.git
cd multiBrandAgents
./start.sh          # macOS / Linux
```

`git` မရှိပါက repository archive (ZIP) ကို download ချပြီး ဖြည်ကာ ထို folder ထဲတွင် terminal ဖွင့်ပါ။

Windows တွင် `start.cmd` ကို double-click လုပ်ပါ (သို့) terminal မှ run ပါ။

Launcher သည် အောက်ပါအတိုင်း လုပ်ဆောင်သည်။

1. Node.js version 24 နှင့်အထက် ဟုတ်မဟုတ် စစ်သည်။ မရှိလျှင် (သို့) version နိမ့်လျှင် download link ကိုပြ၍ ရပ်သည်။
2. git ရှိမရှိ စစ်သည်။ မရှိလျှင် မှတ်ချက်တစ်ကြောင်း ပြပြီး ဆက်လုပ်သည်။
3. Server ကို `127.0.0.1` ပေါ်တွင် စတင်သည် (port 4310၊ အသုံးပြုနေပါက လွတ်နေသော port တစ်ခု)။
4. Sign-in link ကို default browser တွင် ဖွင့်ပေးသည်။ ထို link ကို တစ်ကြိမ်သာ သုံးနိုင်ပြီး ၁၀ မိနစ်အကြာတွင် သက်တမ်းကုန်သည်။

Terminal တွင် အောက်ပါကဲ့သို့ မြင်ရမည်။

```text
Command Center is running at http://127.0.0.1:4310
  Sign in: open this link (works once, expires in 10 minutes; every restart needs the new link): http://127.0.0.1:4310/#ticket=…
  Opening the sign-in link in your default browser (set MBA_NO_BROWSER=1 to skip)...
```

- Browser မဖွင့်စေလိုလျှင် `MBA_NO_BROWSER=1` ကို သတ်မှတ်ပါ: `MBA_NO_BROWSER=1 ./start.sh` (macOS / Linux)၊
  `start.cmd` မ run မီ `set MBA_NO_BROWSER=1` (Windows Command Prompt) (သို့) `$env:MBA_NO_BROWSER=1; .\start.cmd`
  (Windows PowerShell)။ ထို့နောက် terminal ထဲမှ link ကို ကိုယ်တိုင် copy ယူပါ။
- MBA ကို ရပ်ရန် ၎င်း run နေသော terminal တွင် **Ctrl+C** ကို နှိပ်ပါ (Windows တွင် window ကို ပိတ်လည်း ရသည်)။
- `npm start` သည် ထို server ကိုပင် စတင်သော်လည်း browser ကို ဘယ်တော့မှ မဖွင့်ပါ။
- Server ပြသော address ကို သုံးပါ (port 4310 ကို အခြားတစ်ခုက သုံးနေမှသာ ပြောင်းသည်)။ Browser သည် MBA ရပ်သည်အထိ
  sign in ဝင်ထားဆဲ ဖြစ်သည်။ စတင်တိုင်း session အသစ် ဖြစ်သဖြင့် restart ပြီးနောက် sign-in link အသစ်ကို ဖွင့်ပါ (launcher
  များက ဖွင့်ပေးသည်၊ `npm start` ဖြင့်ဆိုလျှင် ပြထားသော link ကို ကိုယ်တိုင် ဖွင့်ပါ)။ အခြား browser တွင် sign in လုပ်ရန် MBA
  ကို restart လုပ်ပြီး link အသစ်ကို သုံးပါ။
- Browser အားလုံးကို sign out လုပ်လိုလျှင် MBA ကို ရပ်ပါ။
- Terminal output ထဲတွင် sign-in link ပါသည်။ စတင်ပြီး ၁၀ မိနစ် မပြည့်သေးသော terminal capture (သို့) log များကို
  အခြားသူနှင့် မမျှဝေပါနှင့်။
- အသုံးဝင်သော environment variable များ: `COMMAND_CENTER_PORT` (port)၊ `COMMAND_CENTER_DATA` (data folder၊ မူလ
  `~/.multi-brand-agents`၊ Windows တွင် `%USERPROFILE%\.multi-brand-agents`)၊ `COMMAND_CENTER_CLAUDE_PATH`၊
  `COMMAND_CENTER_CODEX_PATH`၊ `COMMAND_CENTER_AGY_PATH` (CLI တည်နေရာ)။

Sign-in link သည် သင့်ကွန်ပျူတာပေါ်ရှိ အခြား program များ MBA ကို (ထို့ကြောင့် sign in ပြီးသား CLI account များကို)
သုံးရန် ခက်ခဲစေသည်- session cookie သည် port အလိုက် သီးခြားဖြစ်ပြီး request တိုင်းတွင် sign in ပြီးသား MBA စာမျက်နှာသာ
ကိုင်ထားသော token လည်း လိုသည်။ ၎င်းနှစ်ခုလုံး စတင်တိုင်း အသစ်ဖြစ်သဖြင့် MBA ရပ်ထားစဉ် ၎င်း၏ port ကို ယူသော program
က ၎င်းတို့ကို ပြန်သုံး၍ မရပါ။ သင့်ကိုယ်ပိုင် user account ဖြင့် run နေသော software များကိုမူ မကာကွယ်ပါ။ ထို link ကို
အခြားသူကို မပေးပါနှင့်။

### Setup & sign-in panel

MBA က တွေ့ရှိသော agent CLI များကို sidebar ရှိ **Providers** အောက်တွင် ပြသည်။ Sidebar ရှိ **Setup & sign-in** (သို့)
**⚙ Settings → Prerequisites & sign-in** ကို ဖွင့်လျှင် CLI တစ်ခုချင်းအတွက် အောက်ပါတို့ကို မြင်ရမည်။

- ထည့်သွင်းထားခြင်း ရှိမရှိ (path နှင့် version)
- sign in ဝင်ထားခြင်း ရှိမရှိ
- ဤ platform တွင် ခွင့်ပြုထားခြင်း ရှိမရှိ
- **What to do** (ဆက်လုပ်ရမည့်အရာ)

အသုံးပြုနိုင်သော agent မရှိသေးသည့် ပထမဆုံး run တွင် ဤ panel ကို အလိုအလျောက် ဖွင့်ပေးသည်။

![⚙ Settings → Prerequisites & sign-in (မြန်မာ interface)](images/my-prerequisites.png)

### AI CLI တစ်ခုမှ မထည့်သွင်းရသေးပါသလား

Agent CLI တစ်ခုမှ မထည့်သွင်းရသေးလျှင် sidebar တွင် Claude၊ Codex၊ Antigravity အတွက် **setup required** နှင့်
**No usable agents found** စာကို ပြသည်။ **Setup & sign-in** panel ကို အလိုအလျောက် ဖွင့်ပေးပြီး CLI တစ်ခုစီကို
**Not installed** ဟု မှတ်ကာ **What to do** အောက်တွင် ထည့်သွင်းရန်နှင့် sign in ဝင်ရန် command များကို ပြသည်။

![Agent CLI မရှိသော ပထမဆုံး run: sidebar တွင် Setup & sign-in panel ပွင့်လာပုံ](images/nocli-sidebar.png)

![Sidebar panel ရှိ CLI တစ်ခုချင်း၏ What to do အဆင့်များ](images/nocli-sidebar-steps.png)

**⚙ Settings → Prerequisites & sign-in** တွင် တူညီသော အဆင့်များကို ပိုကျယ်သော စာမျက်နှာဖြင့် ပြသည် (မြန်မာ interface):

![CLI သုံးခုလုံး မထည့်သွင်းရသေးသော ⚙ Settings → Prerequisites & sign-in (မြန်မာ)](images/my-nocli-settings.png)

ရှေ့ဆက်ရန် နည်းလမ်း နှစ်ခု ရှိသည်။

**နည်းလမ်း A: CLI တစ်ခု ထည့်သွင်းပြီး sign in ဝင်ခြင်း**

1. CLI တစ်ခုအတွက် ပြထားသော install command ကို run ပါ။ ဥပမာ Claude Code အတွက်
   `curl -fsSL https://claude.ai/install.sh | bash` (macOS / Linux)၊ `irm https://claude.ai/install.ps1 | iex`
   (Windows PowerShell) (သို့) `npm install -g @anthropic-ai/claude-code` (platform အားလုံး)၊ Codex အတွက်
   `npm install -g @openai/codex`။ Antigravity အတွက် CLI ကို ထည့်သွင်းပါ (Windows: `irm https://antigravity.google/cli/install.ps1 | iex`)။
2. Terminal တွင် တစ်ကြိမ် sign in ဝင်ပါ: Claude Code အတွက် `claude auth login`၊ Codex အတွက် `codex login`။
   Antigravity အတွက် `agy` ကို တစ်ကြိမ် run ၍ browser တွင် sign in ဝင်ပါ (Windows: `& "$env:LOCALAPPDATA\agy\bin\agy.exe"`)။
3. Panel ရှိ **Re-check** (သို့) **Providers** ဘေးရှိ **↻** ကို နှိပ်ပါ။ CLI သည် **Ready** ဖြစ်လာပြီး run form တွင်
   ရွေးချယ်နိုင်ပြီ ဖြစ်သည်။
   MBA ကို ပြန်စရန် မလိုပါ (Windows တွင် PATH ထဲ မရှိသော်လည်း `%APPDATA%\npm` နှင့် `%LOCALAPPDATA%\agy\bin` ကိုပါ ရှာသည်)။

CLI ကို ထည့်သွင်းပြီးသော်လည်း sign in မဝင်ရသေးလျှင် panel က **Sign in needed** ဟု မှတ်ပြီး sign-in အဆင့်ကိုသာ ပြသည်။

![Codex ထည့်သွင်းပြီးသော်လည်း Sign in needed၊ Claude Code နှင့် Antigravity မထည့်သွင်းရသေး](images/nocli-signin-needed.png)

**နည်းလမ်း B: Environment variable မှ API key ကို သုံးခြင်း (macOS နှင့် Windows)**

API provider များသည် macOS နှင့် Windows တွင် အလုပ်လုပ်သည် (Linux/WSL တွင် မရသေးပါ၊
[အပိုင်း ၁၀](#10-platform-မှတ်စု-windows-နှင့်-linux) ကို ကြည့်ပါ)။

1. MBA ကို ပိတ်ပါ (**Ctrl+C**)။ Key ကို environment variable တွင် သိမ်းပါ၊ ဥပမာ `./scripts/set-api-key.sh` (macOS) (သို့)
   `scripts\set-api-key.cmd` (Windows၊ `ANTHROPIC_API_KEY` ကို သတ်မှတ်သည်)
   ([Environment variable ထဲမှ API key ကို သုံးခြင်း](#environment-variable-ထဲမှ-api-key-ကို-သုံးခြင်း) ကို ကြည့်ပါ)။
   Terminal အသစ်မှ MBA ကို ပြန်စတင်ပါ။
2. **⚙ Settings → API providers → + Add API provider** သို့သွားပြီး vendor ကို ရွေးကာ **Key source** ကို
   **Environment variable** ဟု ထားပါ (variable အမည်ကို ဖြည့်ပေးထားသည်)၊ **Save settings** ကို နှိပ်ပါ။ MBA က မေးလျှင်
   ပို့မည့် host ကို အတည်ပြုပါ။
3. နောက်ပိုင်း Claude Code (သို့) Codex ကို ထည့်သွင်းလျှင် ၎င်းကိုလည်း API-key mode သို့ ပြောင်းနိုင်သည်
   ([Environment variable ထဲမှ API key ကို သုံးခြင်း](#environment-variable-ထဲမှ-api-key-ကို-သုံးခြင်း) ကို ကြည့်ပါ)။

ထိုမတိုင်မီ **Paste Markdown** ကို manual author (သို့) reviewer အဖြစ် သုံး၍ ကိုယ်တိုင် plan ရေးနိုင်သေးသည်။

### CLI များသို့ sign in ဝင်ခြင်း

MBA က သင့်ကိုယ်စား sign in မဝင်ပေးနိုင်ပါ။ CLI တစ်ခုစီတွင် ကိုယ်ပိုင် web sign-in ရှိသည်။ Antigravity သည် ကိုယ်ပိုင်
sign-in ကိုသာ ထောက်ပံ့သည် (API-key mode မရှိပါ)။ terminal (သို့) vendor ၏ app ထဲတွင် တစ်ကြိမ် ကိုယ်တိုင်
ပြီးအောင်လုပ်ပြီးနောက် MBA က ရလဒ်ကို စစ်ပေးသည်။ ဤစစ်ဆေးမှုများသည် အခကြေးငွေကျသင့်သော call များကို ဘယ်တော့မှ မပြုလုပ်ပါ။

| CLI | ထည့်သွင်းရန် | Sign in |
|---|---|---|
| Claude Code | `curl -fsSL https://claude.ai/install.sh \| bash` (macOS / Linux)၊ `irm https://claude.ai/install.ps1 \| iex` (Windows PowerShell) (သို့) `npm install -g @anthropic-ai/claude-code` (platform အားလုံး) | `claude auth login` (သို့) `claude` ကို run ပြီး log in |
| Codex | `npm install -g @openai/codex` | `codex login` |
| Antigravity | antigravity.google မှ app ကို download | Antigravity app ထဲတွင် sign in |

Sign in ပြီးလျှင် panel ရှိ **Re-check** (သို့) **Providers** ဘေးရှိ **↻** ကို နှိပ်ပါ။

### Environment variable ထဲမှ API key ကို သုံးခြင်း

Subscription sign-in အစား API key ကို သုံးနိုင်သည်။ ထိုအခါ token အလိုက် ငွေကောက်ခံသည်။

1. Key ကို environment variable တစ်ခုတွင် သိမ်းပါ။ Helper script များသည် key ကို မမြင်ရအောင် (hidden input) မေးသဖြင့်
   မျက်နှာပြင်၊ shell history နှင့် MBA ဖိုင်များတွင် ဘယ်တော့မှ မပေါ်ပါ:
   - **macOS:** `./scripts/set-api-key.sh` ကို run ပါ။ ၎င်းက `MBA_ANTHROPIC_API_KEY` ကို `~/.zshenv` တွင် သိမ်းသည်။
     `ANTHROPIC_API_KEY` ကို script က လက်မခံပါ၊ အကြောင်းမှာ သင့် terminal များရှိ Claude Code က claude.ai login အစား ထို
     key ကို အခကြေးငွေ ကောက်ခံသွားမည် ဖြစ်သောကြောင့်ဖြစ်သည်။ အခြားအမည် လိုလျှင် ပထမ argument အဖြစ် ပေးပါ။
   - **Windows:** `scripts\set-api-key.cmd` ကို double-click လုပ်ပါ။ ၎င်းက `ANTHROPIC_API_KEY` ကို သင့် user environment
     တွင် သိမ်းသည်။
   - (သို့) session တစ်ခုအတွက် ကိုယ်တိုင် သတ်မှတ်ပါ: `export NAME=…` (macOS / Linux)၊ `set NAME=…` (Windows Command
     Prompt) (သို့) `$env:NAME="…"` (Windows PowerShell)။
2. Variable ကို MBA မြင်ရစေရန် terminal **အသစ်** မှ (သို့) `start.cmd` ကို ထပ်မံ double-click လုပ်၍ MBA ကို ပြန်စတင်ပါ။
3. **⚙ Settings → Built-in agents** သို့ သွားပါ။ Claude Code (သို့) Codex အတွက် **Authentication** ကို
   **API key (billed per token)**၊ **Key source** ကို **Environment variable** ဟု ရွေးပါ။ **Variable name** တွင်
   `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` ကို ဖြည့်ပေးထားသည်။ macOS script ကို သုံးခဲ့လျှင် `MBA_ANTHROPIC_API_KEY` ဟု ပြောင်းပါ။
4. **Save settings** ကို နှိပ်ပါ။ Variable ကို MBA ၏ environment ထဲတွင် သတ်မှတ်ထားခြင်း ရှိမရှိကို panel က ပြမည်။

MBA သည် variable အမည်ကိုသာ သိမ်းသည်။ Call တစ်ခု စတင်ချိန်တွင် တန်ဖိုးကို ဖတ်ပြီး ထို call တစ်ခုတည်းကိုသာ ပေးသည်။ တန်ဖိုးကို
settings၊ log၊ run record တို့တွင် ဘယ်တော့မှ မရေးပါ၊ UI တွင်လည်း မပြပါ။ Variable ကို ပြောင်းလျှင် MBA ကို restart လုပ်ပါ။

![Built-in agent ကို API key mode ဖြင့် ANTHROPIC_API_KEY မှ ဖတ်ခြင်း](images/settings-api-key-env.png)

**API providers** (**⚙ Settings → API providers → + Add API provider**၊ macOS နှင့် Windows) သည် CLI မပါဘဲ vendor ၏
HTTP API ကို တိုက်ရိုက် ခေါ်သည်။ ၎င်းတို့လည်း **Key source → Environment variable** ကို အလားတူ သုံးနိုင်သည်၊ (သို့)
key ကို macOS Keychain (Windows တွင် DPAPI) တွင် သိမ်းနိုင်သည် (နှစ်ခုလုံး မရလျှင် mode 0600 ဖြင့် `secrets.json`)။ ပထမဆုံး မသုံးမီ သင့် plan
အကြောင်းအရာကို ပို့မည့် host ကို အတည်ပြုခိုင်းမည်။ API provider များသည် repository ကို မဖတ်နိုင်ပါ။ သင် pin လုပ်ထားသော
reference file များကိုသာ ရရှိသည်။

![OPENAI_API_KEY မှ key ကိုဖတ်သော API provider အသစ်](images/settings-api-provider.png)

---

## 2. Consensus loop ဖြင့် feature အသစ်အတွက် plan ရေးခြင်း

1. **+ New run** ကို နှိပ်ပါ။
2. **Consensus Settlement Loop** (အကြံပြုထားသည်) နှင့် **Draft a new plan from task** ကို ရွေးထားသည့်အတိုင်း ထားပါ။
3. **Task & goals** တွင် လိုချင်သော feature ကို ရေးပါ။
4. **Consensus participants & loop bounds** တွင် **Lead Author & Consolidator** တစ်ခုနှင့် **Peer Reviewers** ၁ ခုမှ ၄ ခုအထိ
   ရွေးပါ (အများဆုံး အရေအတွက်ကို **⚙ Settings → Limits** တွင် ၈ ခုအထိ တိုးနိုင်သည်)။ တစ်ခုချင်းစီအတွက် model နှင့် effort ကို ရွေးနိုင်သည်။ **Paste Markdown** သည် manual reviewer ဖြစ်ပြီး review ကို
   သင်ကိုယ်တိုင် paste လုပ်ရသည်။
5. **Draft, peer-review & settle plan across models →** ကို နှိပ်ပါ။

![New workflow form (မြန်မာ interface)](images/my-composer.png)

မစတင်မီ form ၏ အောက်ခြေရှိ **What will run** ကို ကြည့်ပါ (သို့) **View run preview** ကို နှိပ်ပါ။ အဆင့်တိုင်းနှင့် model call
အများဆုံး အရေအတွက်ကို ပြသည်။ ငွေကုန်သော provider များ ပါဝင်လျှင် မစတင်မီ အတည်ပြုခိုင်းမည်။

![Run preview: clarify၊ brief၊ Plan v1၊ ထို့နောက် review round ၃ ကြိမ်အထိ၊ model call အများဆုံး ၁၈ ကြိမ်](images/composer-run-preview.png)

### Run တစ်ခု လုပ်ဆောင်ပုံ

- **Round 1:** author က **Plan v1** ကို ရေးသည်။ Reviewer အားလုံးက တစ်ပြိုင်နက် review လုပ်ပြီး `SETTLED` (သို့)
  blocking finding များပါသော `NEEDS_REVISION` ကို ပြန်ပေးသည်။
- Reviewer တစ်ခုခုက ပြင်ခိုင်းလျှင် author က review များကို စုစည်းပြီး သဘောထားကွဲလွဲချက်များကို
  **Resolution Notes** တွင် ဆုံးဖြတ်ကာ **Plan v2** ကို ရေးသည်။ ထို့နောက် reviewer အားလုံးက v2 ကို ထပ်စစ်သည်။ ဤသို့
  **Max rounds** (မူလ ၃) အထိ ထပ်ခါထပ်ခါ လုပ်သည်။
- Reviewer အားလုံးက SETTLED ဟု မှတ်လျှင် run သည် **Settled** ဖြစ်ပြီး နောက်ဆုံး version သည် **Final Settled Plan**
  ဖြစ်လာသည်။

### Flow view နှင့် List view

ညာဘက်အပေါ်ရှိ **List / Flow** ခလုတ်ဖြင့် view ကို ပြောင်းနိုင်သည်။

**Flow** သည် run ကို မြေပုံပုံစံဖြင့် ပြသည်: request၊ plan version များ၊ round တစ်ခုစီရှိ reviewer တစ်ခုချင်း၊ revision များ
နှင့် ရလဒ်။ Node တစ်ခုစီတွင် model၊ ကြာချိန်၊ token၊ ကုန်ကျစရိတ်နှင့် ဆုံးဖြတ်ချက် (**Revise (2)**၊ **Settled ✓**) ကို
ပြသည်။ မြေပုံပေါ်တွင် သွားလာရန် **Fit**၊ **Follow**၊ **R1/R2**၊ **Fold completed rounds** ကို သုံးပါ။ နေရာပိုလိုလျှင်
**⤢ Full screen** ကို သုံးပါ။ **Run overview** သည် call အရေအတွက်၊ ကြာချိန်နှင့် ကုန်ကျစရိတ်ကို အကျဉ်းချုပ်ပြသည်။

![Round ၂ ကြိမ်ဖြင့် settle ဖြစ်သော run ၏ Flow view](images/flow-settled.png)

Node တစ်ခုကို နှိပ်လျှင် ၎င်း၏ အသေးစိတ်ကို ဖွင့်ပြသည်: reviewer ၏ ဆုံးဖြတ်ချက်၊ finding များနှင့် review document အပြည့်အစုံ။

![မြန်မာ interface ဖြင့် reviewer node ကို ဖွင့်ထားပုံ](images/my-flow.png)

**List** သည် တူညီသော run ကို tab များဖြင့် ပြသည်။

- **Settled Plan (vN) ✓** — နောက်ဆုံး plan။ **Rendered** (သို့) **Markdown Source** အဖြစ် ကြည့်နိုင်ပြီး **Copy**၊
  **Download .md**၊ **Save to folder…** ကို သုံးနိုင်သည်၊ သို့မဟုတ် မြန်မာလို ဖတ်ရန် **Show in Burmese** ကို နှိပ်နိုင်ပြီး
  model call တစ်ခု ပိုကုန်သည် (ဘာသာပြန်မည့် agent ကို **⚙ Settings → Defaults** တွင် သတ်မှတ်သည်၊ မူလအားဖြင့် run ၏ lead author)။
- **Findings & Settlement Report** — round အလိုက် သဘောတူညီမှု ရောက်ရှိလာပုံ ဇယား (convergence matrix)၊ model တစ်ခုချင်း၏ finding နှင့် သဘောထားကွဲလွဲချက်များ၊
  ဖြေရှင်းချက် မှတ်တမ်းနှင့် token/အချိန် သုံးစွဲမှု။
- **Round Timeline** — round တိုင်းနှင့် reviewer တစ်ခုချင်း၏ ဆုံးဖြတ်ချက်။
- **Plan Diff** — plan version များအကြား စာကြောင်းအလိုက် ကွာခြားချက် (ဥပမာ v1 ↔ final)။
- **Implement** — implementation ကို ဖွင့်ထားမှသာ ပေါ်သည် (အပိုင်း ၈)။

![List view: Copy၊ Download၊ Save to folder ပါသော Final Settled Plan](images/list-final-plan.png)

![List view: Findings & Settlement Report](images/list-findings.png)

![Plan v1 နှင့် settle ဖြစ်သော Plan v2 အကြား Plan Diff](images/list-plan-diff.png)

### Finding များ၊ လက်ခံခြင်း၊ +1 round နှင့် budget

Reviewer အားလုံး သဘောမတူမီ **Max rounds** ပြည့်သွားလျှင် run သည် **UNSETTLED · MAX ROUNDS** အဖြစ် ရပ်သည်။
**Unresolved points** panel တွင် reviewer တစ်ခုချင်း၏ ကျန်နေသေးသော blocking finding များကို ပြသည်။

![မဖြေရှင်းရသေးသော blocking finding ပါသည့် unsettled run](images/unsettled.png)

**↓ Go to the decision** ကို နှိပ်ပြီး အောက်ပါတို့မှ တစ်ခုကို ရွေးပါ။

- **+1 Settlement Round (Revise & Re-verify)** — author က တစ်ကြိမ် ထပ်ပြင်ပြီး reviewer အားလုံး ထပ်စစ်သည်။ Round
  စုစုပေါင်းကို ⚙ Settings → Limits တွင် ကန့်သတ်ထားသည်။
- **Accept Current Plan as Final** — reviewer အားလုံး သဘောမတူသေးသော်လည်း နောက်ဆုံး version ကို final plan အဖြစ် ယူသည်။
  ထို plan ကို သင်ကိုယ်တိုင် လက်ခံထားသည်ဟု မှတ်သားထားမည်။

![ဆုံးဖြတ်ချက်: +1 settlement round (သို့) လက်ရှိ plan ကို လက်ခံ](images/unsettled-decision.png)

**Model call budget။** Run တစ်ခုတွင် model call အရေအတွက်ကို ကန့်သတ်နိုင်သည် (**Run settings** (သို့)
**⚙ Settings → Limits** တွင်၊ 0 = ကန့်သတ်ချက်မရှိ)။ တကယ့် provider call များကိုသာ ရေတွက်ပြီး paste လုပ်သော Markdown သည်
အခမဲ့ဖြစ်သည်။ နောက်အဆင့်က ကန့်သတ်ချက်ကို ကျော်မည်ဆိုလျှင် run သည် **Model call budget reached** အဖြစ် ခဏရပ်သည်။ ထိုအခါ
**Raise by** တွင် N ထည့်ပြီး **Raise budget & continue** ကို နှိပ်နိုင်သည်၊ (သို့) လက်ရှိ plan ကို လက်ခံနိုင်သည်။ Round
တစ်ခု၏ reviewer call အားလုံး budget ထဲ ဆံ့မှသာ ထို round ကို စတင်သည်။

**Single-Pass Pipeline** သည် အခြား workflow mode ဖြစ်သည်: တစ်ကြိမ်တည်း သတ်မှတ်ထားသော အဆင့်များ (Plan → Review → Revise၊
Review & Revise (သို့) Review only)၊ ထပ်စစ်သည့် loop မပါ။ Single-pass run များကို model call budget ဖြင့် မကန့်သတ်ပါ။

---

## 3. ရှိပြီးသား plan ကို review လုပ်ခြင်း

Plan တစ်ခု (သင်ရေးထားသည် (သို့) အခြား agent ရေးထားသည်) ရှိပြီးသားဆိုလျှင်:

1. **+ New run** ကို နှိပ်ပြီး **Start from an existing plan (.md)** ကို ရွေးပါ။
2. **Existing plan source** တွင် **Paste Markdown** ကို ရွေးပါ၊ (သို့) **Link file from project folder** ကို ရွေးပြီး study
   folder (အပိုင်း ၅) ထဲမှ `.md` ဖိုင်ကို ရွေးပါ။
3. လိုလျှင် **Focus instructions & project constraints** အောက်ရှိ **Review focus / criteria** တွင် ဥပမာ
   "security boundaries and crash recovery" ဟု ထည့်ပါ။
4. Reviewer များကို ရွေးပြီး စတင်ပါ။ Round 1 သည် သင့် plan ကို **Plan v1** အဖြစ် review လုပ်သည်။ ထို့နောက် အပိုင်း ၂
   အတိုင်း loop ဆက်သွားသည်။

![Markdown ကို paste လုပ်၍ ရှိပြီးသား plan မှ စတင်ခြင်း](images/composer-existing-plan.png)

---

## 4. လိုအပ်ချက်များကို ဦးစွာ ဆွေးနွေးခြင်း (Discuss requirements first)

**Discuss requirements first** ကို မူလအားဖြင့် ဖွင့်ထားသည်။ Plan မရေးမီ Lead Author က ရှင်းလင်းရန် မေးခွန်းအနည်းငယ်
မေးမည်။ Run ၏ အပေါ်ပိုင်းတွင် ပေါ်လာသော panel တွင် ဖြေပါ။ ထို့နောက် author က reviewer များပါ စစ်ဆေးမည့်
**Requirements Brief** ကို ရေးသည်။

- Run settings ရှိ **Clarify turns** သည် author မေးနိုင်သော အမေးအဖြေ အကြိမ်ရေကို ကန့်သတ်သည်။
- အတည်ပြုပြီးနောက် brief နှင့် အမေးအဖြေ မှတ်တမ်း အပြည့်အစုံသည် **Requirements Brief** tab တွင် ရှိသည်။
- Task ကို အပြည့်အစုံ ရေးပြီးသားဆိုလျှင် ဤ option ကို ပိတ်ပါ။ Model call သက်သာစေသည်။

![Discuss requirements: author ၏ နားလည်ချက်၊ ယူဆချက်များနှင့် မေးခွန်းများ](images/clarify-questions.png)

အဖြေများကို ရိုက်ပြီး နောက်တစ်ကြိမ်အတွက် **Send answer** ကို နှိပ်ပါ၊ (သို့) လက်ရှိ brief ဖြင့် plan ရေးစေရန်
**Skip & draft plan now** ကို နှိပ်ပါ။ အတည်မပြုမီ brief ကို ပြင်လိုလျှင် **Requirements brief (edit, then confirm early if you like)** ကို ဖွင့်ပါ။

![မေးခွန်းများကို ဖြေခြင်း: Send answer (သို့) Skip & draft plan now](images/clarify-answer.png)

---

## 5. Study folder များနှင့် live read-only access

Form ရှိ **Study folders & codebase access (optional)** ကို ဖွင့်ပြီး folder path ကို ရိုက်ထည့်ကာ **Inspect folder** ကို
နှိပ်ပါ။ MBA က index လုပ်ထားသော ဖိုင်အရေအတွက်နှင့် git အခြေအနေ (ဥပမာ `git:main@b9aceda · clean`) ကို ပြသည်။ Folder ထဲမှ
task အကြံပြုချက်များကိုလည်း ပြနိုင်သည်။ ထိုအကြံပြုချက်များသည် အခမဲ့ဖြစ်ပြီး model call မခေါ်ပါ။

![Study folder ကို inspect လုပ်ပြီး Live Read-Only Repo Access နှင့် git history ကို ပြထားပုံ](images/composer-study-folders.png)

**How should agents inspect this codebase?** တွင် အောက်ပါတို့မှ တစ်ခုကို ရွေးပါ။

- **Live Read-Only Repo Access** — agent များက folder ထဲမှ ဖိုင်များကို ကိုယ်တိုင် ဖွင့်ဖတ်သည်။ ရလဒ် အကောင်းဆုံးဖြစ်သော်လည်း
  token ပိုကုန်သည်။ Tool restrictions ဖွင့်ထားလျှင်:
  - **Claude** သည် `Read,Glob,Grep,Bash` ကို ရသည်။ Read-only command များ run နိုင်ရန် Bash ပါသည်- MBA သည် Claude Code
    ၏ ကိုယ်ပိုင် read-only command ခွဲခြားစနစ်ကို အားကိုးပြီး read-only ဟု မသတ်မှတ်သော command သည် ခွင့်ပြုချက် လိုသဖြင့်
    ငြင်းပယ်ခံရသည် (သို့) **Ask me before blocked tools** ဖြင့် သင့်ထံ စောင့်ဆိုင်းသည်။
  - **Codex** သည် `--sandbox read-only` ဖြင့် run သည်။
  - **Antigravity** တွင် ဖိုင်ရေးခြင်း၊ MCP နှင့် URL action များကို ပိတ်ထားပြီး read-only command prefix စာရင်း သတ်မှတ်ချက်
    (ဥပမာ `git status`၊ `git log`၊ `git diff`၊ `ls`၊ `cat`၊ `grep`၊ `rg`) ကိုသာ run ခွင့်ရှိသည်။ အခြား command များကို ပိတ်သည်။
  - git command များသည် repository ၏ git configuration တွင် သတ်မှတ်ထားသော helper များ (ဥပမာ diff driver (သို့)
    `core.fsmonitor`) ကို run နိုင်သည်။ git configuration ကို ယုံကြည်ရသော repository များနှင့်သာ live access ကို သုံးပါ။
  - Live folder တွင် `.agents/hooks.json` ပါလျှင် MBA က ၎င်းကို စစ်ဆေးပြီး ထိုနေရာတွင် Antigravity မ run မီ ယုံကြည်ကြောင်း
    သီးခြား အတည်ပြုခိုင်းသည်။
- **Selected Reference Files Only** — agent များသည် scratch folder အလွတ် ထဲတွင် run ပြီး **Pinned reference files** တွင်
  သင် အမှန်ခြစ်ထားသော ဖိုင်များကို ရသည် (မူလ ဖိုင် ၂၅ ခု / 256 KiB၊ ပြောင်းနိုင်သည်)။ ထိုနေရာတွင် Claude နှင့် Antigravity
  ၌ ဖိုင်ဖတ်သော tool မရှိပါ။ Codex မူ ၎င်း၏ read-only sandbox အောက်တွင် run ဆဲဖြစ်ပြီး သင့် user account ဖတ်နိုင်သော
  အခြားဖိုင်များကို ဖတ်နိုင်သဖြင့် Codex အတွက် scratch folder သည် ဖတ်ခြင်းကို တားဆီးသော နယ်နိမိတ် မဟုတ်ပါ။

အခြား option များ:

- **+ Add another folder** ဖြင့် folder ၅ ခုအထိ ချိတ်နိုင်ပြီး တစ်ခုချင်းစီတွင် ကိုယ်ပိုင် access mode ရှိသည်။ ပထမ folder က
  အကြံပြုချက်များနှင့် ချိတ်ထားသော plan ဖိုင်ကို ဆုံးဖြတ်သည်။
- **Plan output folder (optional)** သည် **Save to folder…** က final plan ကို ရေးမည့်နေရာ ဖြစ်သည်။ Folder အသစ်လည်း ဖြစ်နိုင်ပြီး
  သင် အတည်ပြုပြီးမှ MBA က ဖန်တီးသည်။
- **Focus instructions & project constraints** တွင် tech stack၊ non-goal များ၊ ကန့်သတ်ချက်များကဲ့သို့ context အပိုကို ထည့်ပါ။

API provider များနှင့် custom CLI agent များသည် folder များကို reference file အဖြစ်သာ အမြဲမြင်ရသည်။

---

## 6. Run settings နှင့် tooltip များ

Form ၏ ညာဘက်ရှိ **Run settings** ကို ဖွင့်ပါ။ တန်ဖိုးများကို Settings မှ ကြိုဖြည့်ထားပြီး ဤ run အတွက်သာ သက်ရောက်သည်။

| Setting | အဓိပ္ပာယ် |
|---|---|
| **Max rounds** | Run မရပ်မီ review → revise round အရေအတွက် (နောက်မှ round ထပ်တိုးနိုင်သည်) |
| **Clarify turns** | Discuss requirements first အတွက် မေးခွန်း အကြိမ်ရေ |
| **Model call budget** | ဤ run ၏ ကန့်သတ်ချက် (အလွတ်ထားလျှင် = Settings ၏ မူလတန်ဖိုး၊ 0 = ကန့်သတ်ချက်မရှိ) |
| **Timeout per call (minutes)** | ဤမိနစ်ထက် ကြာသော call ကို ရပ်သည် (1–60) |
| **Reference files / Reference context KiB** | Prompt တစ်ခုစီနှင့်အတူ ပို့မည့် pin ဖိုင် အရေအတွက်နှင့် အရွယ်အစား |
| **Allow live read-only repo access** | ပိတ်ထားလျှင် agent များ reference file များကိုသာ မြင်ရသည် |
| **Allow tools for this run** | Tool အပို (ဥပမာ `WebFetch`)၊ tool restrictions ဖွင့်ထားချိန်တွင်သာ အရေးပါသည် |
| **Ask me before blocked tools (Claude)** | တားမြစ်ထားသော tool ကို အလိုအလျောက် ငြင်းပယ်မည့်အစား Allow/Deny မေးမည် |
| **Tool restrictions** | ဖွင့် = read-only sandbox၊ ပိတ် = အပြည့်အဝ access (အပိုင်း ၁၁ ကိုကြည့်ပါ) |

**Save as default** သည် ဤတန်ဖိုးများကို Settings သို့ ပြန်ရေးသည်။ **Reset to defaults** သည် Settings မှ မူလတန်ဖိုးများကို ပြန်ယူသည်။ Label တစ်ခုစီ
ဘေးရှိ အပိုင်းအခြားများသည် **⚙ Settings → Limits** မှ လာသည်။

**Tooltip များ:** **ⓘ** ပါသော label တိုင်းတွင် tooltip ရှိသည်။ Label ပေါ်တွင် mouse ကို ခဏထားလျှင် ထို setting က ဘာလုပ်သည်ကို
ဖတ်ရမည်။ Run form နှင့် Settings အပိုင်းတိုင်းတွင် အလုပ်လုပ်သည်။

![Study folder အပိုင်းဘေးရှိ Run settings](images/composer-run-settings.png)

---

## 7. Git history panel

Run ၏ folder သည် git repository ဖြစ်လျှင် **Git history** panel က ၎င်း၏ မကြာသေးမီ commit များကို run ဘေးတွင် ပြသည်။ Form
တွင်မူ study folder အောက်၌ ပေါ်သည်။ **Git history ▸** / **Hide git history** ဖြင့် ပြ/ဖျောက် လုပ်နိုင်သည်။

Implementation run များအတွက် panel က run လုပ်ခဲ့သည်များကို commit များပေါ်တွင် label ဖြင့် ပြသည်။

- **run base** — run စတင်ခဲ့သော commit
- **R1 / R2** — round တစ်ခုစီ၏ candidate commit နှင့် reviewer များ၏ ဆုံးဖြတ်ချက်
- **landed (squash)** / **landed (merge)** — delivery က သင့် branch သို့ ထည့်ပေးခဲ့သော commit
- **kept as `mba/…`** — Keep as branch ဖြင့် ဖန်တီးခဲ့သော branch

Commit တစ်ခုကို နှိပ်လျှင် SHA၊ subject၊ author နှင့် အချိန်ကို ပြသည်။

![Implementation run: Code diff နှင့် git history panel (run base → R2 → landed squash)](images/impl-diff.png)

![Settle ဖြစ်သော plan နှင့် ထိန်းထားသော implementation branch ကို git history တွင် ပြထားပုံ](images/git-history.png)

---

## 8. Settled plan ကို အကောင်အထည်ဖော်ခြင်း

Implementation သည် **စမ်းသပ်ဆဲ (experimental)** ဖြစ်ပြီး **မူလအားဖြင့် ပိတ်ထားသည်**။ macOS sandboxing ကို အားကိုးသဖြင့် **macOS တွင်သာ** ရရှိနိုင်သည်
([အပိုင်း ၁၀](#10-platform-မှတ်စု-windows-နှင့်-linux))။

### ဖွင့်ခြင်း

**⚙ Settings → Implementation** သို့သွားပြီး **Enable implementation runs (experimental)** ကို အမှန်ခြစ်ကာ **Save settings**
ကို နှိပ်ပါ။ ထိုအပိုင်းတွင်ပင် အောက်ပါတို့ကို သတ်မှတ်နိုင်သည်။

- **Workspace folder** (အလွတ်ထားလျှင် = data folder ထဲရှိ `impl/`)
- **Branch prefix** (မူလ `mba/`)
- **Default check network**
- baseline check များနှင့် round၊ timeout ကန့်သတ်ချက်များ
- **Storage** — မသုံးတော့သော workspace folder များကို စာရင်းပြပြီး ဖယ်ရှားနိုင်သည်

![⚙ Settings → Implementation](images/settings-implementation.png)

### Canary များ မှတ်တမ်းတင်ခြင်း (Confined agent နှင့် CLI reviewer များအတွက်)

အသစ်ထည့်သွင်းထားသော MBA တွင် မှတ်တမ်းတင်ထားသော canary မရှိသဖြင့် **Confined agent** implementer နှင့် CLI code reviewer
များကို အစတွင် သုံး၍ မရပါ ("No passing … canary is recorded")။ CLI တစ်ခုနှင့် CLI version တစ်ခုစီအတွက် canary ကို MBA
folder မှ စျေးသက်သာသော model ဖြင့် တစ်ကြိမ် မှတ်တမ်းတင်ပါ။ `--data` ကို သင့် data folder (`COMMAND_CENTER_DATA`
မသတ်မှတ်ထားလျှင် `~/.multi-brand-agents`) သို့ ညွှန်ပါ။ Canary တစ်ခုစီသည် model call အစစ် အနည်းငယ် ခေါ်သည်။

```sh
# CLI code reviewer များ (enclosed diff review):
node scripts/implement-canary.mjs --cli claude --model <cheap model> --record --data ~/.multi-brand-agents
# Confined agent implementer:
node scripts/provider-spike.mjs --cli claude --profile write --model <cheap model> --record --data ~/.multi-brand-agents
# Folder access (read-only export) ပါသော reviewer များ:
node scripts/provider-spike.mjs --cli claude --profile folder-review --model <cheap model> --record --data ~/.multi-brand-agents
```

အခြား CLI များအတွက် `--cli codex` (သို့) `--cli agy` ကို သုံးပါ။ အောင်မြင်သော ရလဒ်ကိုသာ ထည့်သွင်းထားသော CLI version နှင့်
ချိတ်၍ မှတ်တမ်းတင်သည်။ CLI ကို update လုပ်ပြီးလျှင် ထပ်မံ မှတ်တမ်းတင်ပါ။ ထို့နောက် **Implement this plan…** ကို ပြန်ဖွင့်ပါ။

### Implementation ကို စတင်ခြင်း

Settle ဖြစ်သော planning run ကို ဖွင့်ပါ။ **Implement** tab (List view) (သို့) outcome node (Flow view) သို့သွားပြီး
**Implement this plan…** ကို နှိပ်ပါ။

![Implement this plan: target folder၊ implementer၊ reviewer နှင့် check များ](images/impl-start.png)

- **Target folder** — git repository တစ်ခု၊ မူလအားဖြင့် plan ၏ ပထမ study folder။ MBA သည် သင့် working tree ထဲတွင် မဟုတ်ဘဲ
  သီးသန့်မိတ္တူ (workspace) ထဲတွင် အလုပ်လုပ်သည်။
- **Set up git here** — folder တွင် git repository မရှိလျှင် (သို့) commit မရှိသေးလျှင် MBA က `git init -b main` လုပ်ပြီး
  လက်ရှိ ဖိုင်များကို ပထမ commit တစ်ခု ပြုလုပ်ပေးရန် ကမ်းလှမ်းသည် (`.gitignore` ကို လိုက်နာသည်)။ မလုပ်မီ အတည်ပြုခိုင်းသည်။
- **Implementer**:
  - **Manual** — ဖိုင်များကို သင်ကိုယ်တိုင် ပြင်သည်။ Badge တွင် **YOUR TURN TO EDIT** ပေါ်လာလျှင် workspace path ကို copy
    ယူပြီး ထိုနေရာတွင် ဖိုင်များကို ပြင်ကာ notes ထည့်ပြီး **Snapshot and test** ကို နှိပ်ပါ။
  - **Confined agent** — CLI agent တစ်ခုက write sandbox ထဲတွင် workspace ကို ပြင်သည်။ ထည့်သွင်းထားသော version အတွက်
    write canary အောင်ထားသော CLI ကိုသာ ရွေးခွင့်ပေးသည်။ (Canary ဆိုသည်မှာ CLI ၏ sandbox က
    တားသင့်သည်များကို တကယ် တားကြောင်း သက်သေပြသော မှတ်တမ်းတင်ထားသည့် self-test အသေးလေး ဖြစ်သည်။)
  - **Lead author agent** — planning run ၏ lead-author CLI က workspace ကို **ကန့်သတ်ချက်မရှိဘဲ (unconfined)** ပြင်သည်
    (workspace မိတ္တူထဲတွင်သာ)။ Planning run တွင် tool restrictions ပိတ်ထားမှသာ ရွေးနိုင်ပြီး
    **I understand that the agent runs unconfined inside the workspace copy** ကို အမှန်ခြစ်ရသည်။
- **Reviewers** — API provider များ၊ သင့်လျော်သော CLI များ (သို့) **Manual paste**။ ၎င်းတို့က diff ကို review လုပ်သည်။
  **folder access (read-only export)** သည် canary ခွင့်ပြုလျှင် reviewer ကို tree ၏ read-only မိတ္တူကိုပါ ပေးသည်။
- **Setup commands** နှင့် **Checks** — တစ်ကြောင်းလျှင် တစ်ခု၊ `name: command` ပုံစံ (ဥပမာ `install: npm ci`၊
  `test: npm test`)။ `package.json` မှ အကြံပြုချက်ကို နှိပ်၍ ထည့်နိုင်သည်။ **Run checks** သည် check များ run မည့်နေရာ
  (**in the app jail**၊ **by me (user-run)**၊ **unjailed**) ဖြစ်ပြီး **Network** သည် ၎င်းတို့၏ network access
  (**loopback**၊ **none**၊ **full**) ဖြစ်သည်။
- **Rounds**၊ **Gate fixes per round**၊ **Model call budget** နှင့် **Run the checks on the base commit first**
  (baseline)။
- **When the run settles** — **Wait for me**၊ **Merge automatically (squash)** (သို့)
  **Apply as uncommitted changes automatically**။ အထောက်အထား ပြည့်စုံပြီး အသိအမှတ်ပြုရန် သတိပေးချက် မရှိမှသာ
  အလိုအလျောက် ထည့်သွင်းသည် (auto-delivery)။ Unsettled ဖြင့် ပြီးဆုံးသော run ကို ဘယ်တော့မှ အလိုအလျောက် မထည့်သွင်းပါ။
- **Who receives your code** သည် သင့် code ကို လက်ခံမည့်သူ အားလုံးကို စာရင်းပြသည်။ **Check** ဖြင့် preflight (repository၊ base commit၊ commit မလုပ်ရသေးသော ပြောင်းလဲမှုများနှင့် check
  settings များကို စစ်ဆေးခြင်း) ကို run ပြီး
  **Start implementation** ကို နှိပ်ပါ။

![Check များ၊ ကန့်သတ်ချက်များ၊ အလိုအလျောက် ထည့်သွင်းခြင်း (auto-delivery) နှင့် disclosure အကျဉ်း](images/impl-start-checks.png)

Target folder သည် git repository မဟုတ်သေးလျှင် form က ထိုအကြောင်း ပြောပြီး **Set up git here** ကို ကမ်းလှမ်းသည်:

![Repository မရှိသော folder အတွက် Set up git here](images/impl-setup-git.png)

### Run ကို စောင့်ကြည့်ခြင်း၊ check များဖတ်ခြင်းနှင့် diff ကို review လုပ်ခြင်း

Implementation run သည် workspace → implement → checks (gate) → diff review အဆင့်များအတိုင်း သွားသည်။ Check များ
မအောင်လျှင် ပြင်ဆင်သည့် pass တစ်ခု ဆက်လာသည်။ Reviewer က NEEDS_REVISION ဟု ဆိုလျှင် ပြင်ဆင်သည့် round တစ်ခု ဆက်လာသည်။

- **Progress** tab တွင် round တစ်ခုစီ၊ ၎င်း၏ check ရလဒ်များ (log အပြည့်အစုံ) နှင့် review batch များကို ပြသည်။
- **Code diff** tab တွင် round အလိုက် diff ကို **Cumulative** (သို့) **Since last review** ဖြင့် ပြသည်။

![Implementation flow: workspace၊ implement၊ checks၊ review round ၂ ကြိမ်၊ merged](images/impl-flow.png)

![Progress tab: Undo ပါသော merged card၊ workspace အချက်အလက်နှင့် round တစ်ခုစီ](images/impl-progress.png)

### သင့် repository သို့ ထည့်သွင်းခြင်း (Deliver)

**READY TO MERGE** ရောက်လျှင် အောက်ပါတို့မှ တစ်ခုကို ရွေးပါ။

- **Keep as branch** — review ပြီးသော commit ကို သင့် repository ထဲသို့ branch အသစ် (`mba/<slug>-<id>`) အဖြစ် copy
  ကူးသည်။ ဘာကိုမှ merge၊ push၊ checkout မလုပ်ပါ။ Branch ကို သင်ကိုယ်တိုင် ပေါင်းရန် command များကို ပြသည်၊ ဥပမာ
  `git merge --squash --no-overwrite-ignore mba/…` ပြီးနောက် `git commit`။
- **Check merge and other options → Merge into main** — app ထဲမှ merge: **Squash into one commit** (သို့)
  **Keep history**။ MBA က preflight ကို အရင် run ပြီး နောက်တွင် **Undo** ကို ပြသည်။ သင့် hook များကို မ run ပါ၊ ဘာကိုမှ
  push မလုပ်ပါ။
- **Apply as uncommitted changes** — သင့် working tree တွင် `git apply` လုပ်သည်။ ဘာကိုမှ commit မလုပ်ပါ။
- **Download patch** — ပြောင်းလဲမှုကို patch ဖိုင်အဖြစ် သိမ်းသည်။
- **Update onto latest** — run လုပ်နေစဉ် သင့် branch တွင် commit အသစ်များ ရောက်လာလျှင် ပေါ်လာသည်။ MBA က ၎င်းတို့ကို
  candidate ထဲသို့ ပေါင်းပြီး check များကို ထပ် run ကာ integration review တောင်းသည်။ Conflict ရှိလျှင် သင် အရင်ဖြေရှင်းရသည်။

![Branch အဖြစ် ထိန်းထားပြီး ပေါင်းရန် command များ ပြထားသော run](images/impl-kept-branch.png)

---

## 9. အခြား agent မှ MBA ကို ခေါ်သုံးခြင်း (MCP နှင့် CLI)

အခြား agent များက run နေသော MBA ထံ settled plan တစ်ခု တောင်းနိုင်သည်။ ထို့နောက် ထို agent ထဲတွင် (သို့) MBA ထဲတွင်
အကောင်အထည်ဖော်မည်ကို သင် ဆုံးဖြတ်သည်။ MBA run နေရမည်။ Bridge သည် `127.0.0.1` နှင့်သာ ဆက်သွယ်သည်။ MBA ၏ port ကို `<data dir>/server.json` (run နေသော
server က ရေးပြီး ပိတ်သည့်အခါ ဖျက်သည်၊ `COMMAND_CENTER_PORT` ဖြင့် ပြောင်းနိုင်သည်) မှ ရှာသည်။ Request တိုင်းအတွက်
connection တစ်ခု ဖွင့်ပြီး ထို connection ပေါ်ရှိ server သည် ထို MBA အမှန်ဖြစ်ကြောင်း စစ်ပြီးမှသာ `<data dir>/session.json`
ထဲမှ secret များကို ထို connection တစ်ခုတည်းဖြင့် ပို့သည်။ Redirect များကို ဘယ်တော့မှ မလိုက်ပါ။ ဖိုင်နှစ်ခုလုံးကို သင့် user
account တစ်ခုတည်းသာ ဖတ်နိုင်သည်။

### MCP server

သင့် clone ၏ absolute path ကို သုံးပါ။

```sh
# Claude Code
claude mcp add mba -- node /path/to/multiBrandAgents/src/mcp-server.mjs
# Antigravity
agy mcp add mba node /path/to/multiBrandAgents/src/mcp-server.mjs
```

Codex အတွက် `~/.codex/config.toml` ထဲသို့ ထည့်ပါ။

```toml
[mcp_servers.mba]
command = "node"
args = ["/path/to/multiBrandAgents/src/mcp-server.mjs"]
tool_timeout_sec = 900
```

**Claude Desktop** အတွက် `claude_desktop_config.json` (macOS:
`~/Library/Application Support/Claude/claude_desktop_config.json`၊ Windows: `%APPDATA%\Claude\claude_desktop_config.json`၊
Windows တွင် path ကို `C:\\path\\to\\multiBrandAgents\\src\\mcp-server.mjs` ဟု ရေးပါ) ထဲသို့ `mcpServers` entry ကို ထည့်ပြီး
Claude Desktop ကို restart လုပ်ပါ။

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

| Tool | လုပ်ဆောင်ချက် |
|---|---|
| `plan_start` | consensus run ကို စတင်သည်: `task`၊ ရွေးချယ်နိုင်သော `folder`၊ `author`၊ `reviewers`၊ `maxRounds` (1–6)၊ `maxModelCalls`၊ `title`၊ `existingPlan`။ Roster မပေးလျှင် အသင့်ဖြစ်နေသော CLI အားလုံးကို သုံးသည်။ |
| `plan_result` | `waitSeconds` (မူလ 240၊ အများဆုံး 900) အထိ စောင့်ပြီး run settle (သို့) unsettled ဖြစ်လျှင် final plan Markdown ကို ပြန်ပေးသည်။ Run မပြီးသေးလျှင် ထပ်ခေါ်ပါ။ |
| `plan_accept` | unsettled plan ကို final အဖြစ် လက်ခံသည် (user သဘောတူမှသာ) |
| `mba_agents` | အသင့်ဖြစ်နေသော provider များနှင့် ၎င်းတို့၏ model များကို စာရင်းပြသည် |

Agent ကို ပေးရန် **ဥပမာ prompt**:

```text
Use the mba MCP tools to plan <task> for this folder, wait for the settled plan, then show it to me before implementing.
```

Agent သည် `plan_start` (folder နှင့်အတူ) ကို ခေါ်ပြီး run settle (သို့) unsettled ဖြစ်သည်အထိ `plan_result` ကို ခေါ်ကာ plan
ကို သင့်အား ပြသည်။ Run unsettled ဖြင့် ပြီးဆုံးလျှင် `plan_accept` မခေါ်မီ သင့်ကို မေးသည်။

တစ်ကြိမ်လျှင် MBA run တစ်ခုသာ active ဖြစ်နိုင်ပြီး run တစ်ခုသည် မကြာခဏ မိနစ် ၁၀–၆၀ ကြာသည်။ Client ကို tool timeout
ရှည်ရှည် ပေးပါ (Claude Code: `MCP_TOOL_TIMEOUT=900000`၊ ms ဖြင့်)။ Server ကို register လုပ်ပြီးနောက် client အများစုတွင်
session အသစ် လိုသည်။ MBA သည် မူလမဟုတ်သော data folder (သို့) port ကို သုံးနေလျှင် MCP server ကိုလည်း တူညီသော
`COMMAND_CENTER_DATA` / `COMMAND_CENTER_PORT` ဖြင့် စတင်ပါ။

### Command line

```sh
node scripts/mba.mjs plan "Add a health endpoint" --folder . --rounds 2 --wait --out plan.md
node scripts/mba.mjs result <runId> --wait
```

`plan` တွင် `--title` ကိုလည်း ပေးနိုင်သည်။ `--out` မပေးလျှင် plan ကို standard output သို့ ထုတ်ပေးသည်။ `--folder .` သည် လက်ရှိ
folder ဖြစ်သည် (relative path များကို absolute သို့ ပြောင်းသည်)။ `COMMAND_CENTER_DATA` / `COMMAND_CENTER_PORT`
သည် ဤနေရာတွင်လည်း သက်ရောက်သည်။

Run သည် MBA ၏ run history တွင်လည်း ပေါ်လာပြီး Flow view ဖြင့် စောင့်ကြည့်နိုင်သည်။

---

## 10. Platform မှတ်စု (Windows နှင့် Linux)

macOS သည် စစ်ဆေးအတည်ပြုထားသော platform ဖြစ်ပြီး အားလုံး အလုပ်လုပ်သည်။ Native Windows support ကို အဆင့်လိုက်
ထည့်နေဆဲ ဖြစ်ပြီး ဖွင့်ထားသော feature များကို macOS နှင့် တူညီသော စစ်ဆေးမှု မရမချင်း Settings → Platform တွင် **ဖွင့်ထားသည် (အတည်မပြုရသေး)** ဟု
ပြသည်။ **⚙ Settings → Platform** တွင် ဘာဖွင့်ထားသည်နှင့် ပိတ်ထားသော
feature တစ်ခုချင်း၏ အကြောင်းရင်းကို ပြသည်။

![⚙ Settings → Platform capability ဇယား (macOS: အားလုံး ဖွင့်ထား)](images/settings-platform.png)

လက်ရှိ Windows တွင် အလုပ်လုပ်သည်များ:

- `start.cmd` — Node.js နှင့် git ကို စစ်ပြီး server ကို စတင်ကာ sign-in link ကို ဖွင့်ပေးသည် (`MBA_NO_BROWSER=1` ဖြင့်
  browser ကို ကျော်နိုင်သည်)။ Windows 11 နှင့် Node 24 တွင် စမ်းသပ်ပြီးဖြစ်သည်။
- Localhost UI၊ run history၊ Settings၊ Setup & sign-in panel နှင့် **manual planning** (Paste Markdown)။
- Planning agent အဖြစ် **Claude Code**၊ **Codex** နှင့် **Antigravity** (scratch mode၊ reference file များသာ)၊ Windows Job Object ထဲတွင်
  run သည်။ Codex ကို `npm install -g @openai/codex` ဖြင့် ထည့်သွင်းပါ။ Antigravity **CLI** ကို app နှင့် သီးခြား
  `irm https://antigravity.google/cli/install.ps1 | iex` ဖြင့် ထည့်သွင်းရပြီး (`%LOCALAPPDATA%\agy\bin` တွင် ရောက်သဖြင့် MBA က
  ရှာတွေ့သည်) `agy` ကို တစ်ကြိမ် run ၍ sign in ဝင်ပါ။
  MBA သည် job launcher ကို Windows နှင့်အတူ ပါလာသော .NET Framework compiler (`csc.exe`) ဖြင့် တစ်ကြိမ် compile လုပ်သည်။
  ထို compiler မရှိလျှင် Windows Features တွင် .NET Framework 4.8 ကို ဖွင့်ပါ။
- **API provider** များ (API planning) နှင့် API-key mode ဖြင့် Claude Code — MBA က သိမ်းထားသော key (DPAPI ဖြင့်
  `%LOCALAPPDATA%\MBA` တွင် encrypt လုပ်ထား) (သို့) environment variable (စာလုံးအကြီးအသေး မခွဲဘဲ ဖတ်သည်) ကို သုံးနိုင်သည်၊
  ဥပမာ `scripts\set-api-key.cmd` ဖြင့် သတ်မှတ်ထားသော `ANTHROPIC_API_KEY`။ Windows 11 တွင် end-to-end run အစစ်ဖြင့်
  စစ်ဆေးအတည်ပြုပြီး ဖြစ်သည်။

Windows တွင် ပိတ်ထားဆဲများ: custom CLI agent များ၊ live read-only repository
access၊ implementation၊ check များနှင့် delivery။ ပိတ်ထားသော feature တစ်ခုချင်း၏ အကြောင်းရင်းကို **⚙ Settings → Platform** တွင် ကြည့်နိုင်သည်။

**Linux** (နှင့် WSL): `start.sh` run နိုင်ပြီး UI နှင့် manual planning (Paste Markdown) အလုပ်လုပ်သည် (အတည်မပြုရသေး)။ Agent
CLI များ၊ API provider များ၊ live repository access နှင့် implementation ကို ပိတ်ထားသည်။

---

## 11. လုံခြုံရေး မှတ်စု

### Tool restrictions

**Tool restrictions** သည် run တစ်ခုချင်းအတွက် switch ဖြစ်သည် (မူလတန်ဖိုးကို **⚙ Settings → Defaults** တွင် သတ်မှတ်သည်)။
ပိတ်ထားသော run တွင် အနီရောင် **TOOL RESTRICTIONS: OFF** badge ပေါ်သည်။

- **ဖွင့် (On)** — agent များကို sandbox ထဲတွင် ထားသည်။ Live access ဖြင့် သင့် folder များကို ဖတ်ရုံသာ ဖတ်နိုင်သည်။ Write၊
  command နှင့် network tool များကို ပိတ်ထားသည်၊ (သို့) **Ask me before blocked tools** ဖွင့်ထားလျှင် သင့် Allow/Deny
  ကို စောင့်သည်။
- **ပိတ် (Off)** — agent များသည် ပိတ်ဆို့မှု၊ စောင့်ဆိုင်းမှု မရှိဘဲ tool အားလုံးကို အပြည့်အဝ သုံးနိုင်သည်။ ၎င်းတို့သည်
  **သင့် study folder များထဲရှိ ဖိုင်များကို ပြင်နိုင်၊ ဖျက်နိုင်ပြီး network အပါအဝင် မည်သည့် command ကိုမဆို run နိုင်သည်**။
  Backup ရှိသော (သို့) git အောက်ရှိသော folder များနှင့်သာ သုံးပါ။ **Lead author agent** implementer သည် ဤ setting ကို
  လိုအပ်ပြီး workspace မိတ္တူထဲတွင် unconfined ဖြင့် run သည်။

### Local တွင်သာ ကျန်သည်များ

- MBA သည် `127.0.0.1` ပေါ်တွင်သာ ချိတ်ဆက်မှု လက်ခံသည်။ Request တိုင်းတွင် sign-in cookie နှင့် စာမျက်နှာ၏ request token လိုသည်။ အခြား website များမှ
  request များကို Host၊ Origin နှင့် CSRF စစ်ဆေးမှုများဖြင့် ပိတ်ဆို့သည်။
- Run များ၊ plan များ၊ review များ၊ settings နှင့် artifact များကို သင့် data folder (မူလ `~/.multi-brand-agents`၊ Windows တွင်
  `%USERPROFILE%\.multi-brand-agents`) တွင် သိမ်းသည်။ MBA ကိုယ်တိုင်က အသုံးပြုမှုဒေတာများကို မည်သည့်နေရာသို့မျှ မပို့ပါ။
- သိမ်းထားသော API key များကို macOS Keychain၊ Windows တွင် DPAPI (သို့) UI သတိပေးချက်ဖြင့် `secrets.json` ဖိုင်
  (mode 0600) တွင် ထားသည်။ Environment variable key များအတွက် variable အမည်ကိုသာ သိမ်းသည်။
- Implementation သည် သီးသန့် workspace မိတ္တူထဲတွင် အလုပ်လုပ်သည်။ Keep as branch၊ Merge (သို့) Apply ကို သင်ရွေးမှ
  (သို့) auto-delivery က လုပ်မှသာ သင့် repository ပြောင်းလဲသည်။

### လုံခြုံရေး နယ်နိမိတ်များ

Sandbox များသည် agent များ လုပ်နိုင်သည်ကို ကန့်သတ်သော်လည်း အပြည့်အဝ သီးခြားခွဲထားခြင်း မဟုတ်ပါ။ macOS တွင် app jail သည်
home folder နှင့် `/Volumes` ကို ဖတ်ခွင့် ပိတ်ထားသည် (run တစ်ခု လိုအပ်သော folder များမှအပ)၊ သို့သော် အခြား system path
များကို ဖတ်နိုင်သေးသည်။ Agent CLI များ ၎င်းတို့၏ sign-in နှင့် cache ကို သုံးနိုင်ရန် jail သည် `~/Library/Caches` ကို
ဖတ်/ရေး ခွင့်နှင့် `~/Library/Keychains` ကို ဖတ်ခွင့်၊ CLI တစ်ခုချင်း၏ ကိုယ်ပိုင် state folder ကိုလည်း ခွင့်ပြုသည်။ ထို့ကြောင့်
jail တစ်ခုတည်းဖြင့် macOS Keychain (MBA က API key များ သိမ်းသည့်နေရာ) ကို jail ထဲရှိ CLI မှ မကွယ်ထားနိုင်ပါ။ Confined implementer တွင် ယေဘုယျ outbound network ခွင့်ပြုထားသည် (CLI က ၎င်း၏ vendor ကို
ဆက်သွယ်နိုင်ရန်)၊ MBA ၏ port ကိုသာ ပိတ်ထားသည်။ Custom CLI agent များသည် အလွတ် scratch folder ထဲတွင် သင့်ပုံမှန် user
ခွင့်ပြုချက်ဖြင့် run သဖြင့် ယုံကြည်ရသော command များကိုသာ အတည်ပြုပါ။ Windows တွင် Job Object သည် process သက်တမ်းကို
ထိန်းချုပ်သည် (run ပြီးလျှင် child process များ ရပ်သည်)၊ လုံခြုံရေး sandbox မဟုတ်ပါ။

### သင့်ကွန်ပျူတာမှ ထွက်သွားသည်များ

- Prompt များ၊ plan များနှင့် agent များ ဖတ်သော ဖိုင်များသည် agent တစ်ခုစီ၏ နောက်ကွယ်ရှိ model provider ထံ ရောက်သည်:
  Claude အတွက် Anthropic၊ Codex အတွက် OpenAI၊ Antigravity အတွက် Google (သို့) သင် အတည်ပြုထားသော API provider host။
- Implementation run များအတွက် မစတင်မီ **Who receives your code** က လက်ခံမည့်သူ အားလုံးကို ပြသည်။
- **Show in Burmese** သည် document ကို ဘာသာပြန် agent ထံ ပို့သည် (model call တစ်ခု ပိုကုန်သည်)။ ထို agent ကို
  **⚙ Settings → Defaults** တွင် သတ်မှတ်ပြီး မူလအားဖြင့် run ၏ lead author ဖြစ်သည်။

## 12. သိထားရမည့် ကန့်သတ်ချက်များ

2026 ဒီဇင်ဘာ အခြေအနေ (agy 1.5.27၊ codex 0.173.0၊ Claude Code 2.1.337):

| နယ်ပယ် | ကန့်သတ်ချက် | လုပ်နိုင်သည်များ |
| --- | --- | --- |
| Code review တွင် Antigravity ၏ tool များ | agy သည် tool များကို ဖယ်ရှား၍ မရဘဲ ငြင်းပယ်ရုံသာ ရသည်။ Diff review အတွင်း ဖိုင်ဖတ်ရန် ကြိုးစားနိုင်သော်လည်း ကြိုးစားမှုတိုင်း ငြင်းပယ်ခံရပြီး sandbox အပြင်သို့ ဘာမှ မရောက်ပါ။ | ဘာမှ လုပ်စရာ မလိုပါ။ Run တွင် denied အဖြစ် ပြသည်။ |
| Windows နှင့် Linux တွင် implementation | ပိတ်ထားသည် (macOS တွင်သာ)။ ထို system များတွင် sandbox၊ git နှင့် worktree ကို စစ်ဆေးပြီးမှ ဖွင့်မည်။ | Windows တွင် plan ရေးပြီး Mac တွင် implement လုပ်ပါ။ |
| Windows ပေါ်ရှိ custom CLI များ | Windows containment စစ်ဆေးချက် တစ်ခုချင်း မအောင်မချင်း ပိတ်ထားသည်။ Claude Code၊ Codex နှင့် Antigravity ဖွင့်ထားသည်။ | Windows တွင် built-in CLI (သို့) API provider ကို သုံးပါ။ |
| Linux နှင့် WSL | UI နှင့် manual planning သာ ရသည်။ | Agent run များအတွက် macOS (သို့) Windows ကို သုံးပါ။ |
| Sign-in စစ်ဆေးချက် | Setup & sign-in panel ၏ စစ်ဆေးချက်များသည် အကောင်းဆုံး ကြိုးစားမှုသာ ဖြစ်သည်။ "unknown" ဟု ပြခြင်းသည် error မဟုတ်ပါ။ | CLI ကို ကိုယ်တိုင် တစ်ကြိမ် run ပြီး sign in ဝင်ကာ **Re-check** ကို နှိပ်ပါ။ |
| တစ်ကြိမ်လျှင် run တစ်ခု | MBA သည် workflow တစ်ခုကိုသာ တစ်ကြိမ်တွင် run သည် (သင့်ကို စောင့်နေသော implementation run များက အခြား run ကို မတားပါ)။ | လက်ရှိ run ပြီးမှ နောက် run ကို စပါ။ |
| ကုန်ကျစရိတ် | Reviewer call တိုင်းသည် model call အပြည့် ဖြစ်သည်။ Plan ရှည်ပြီး round များလျှင် များလာသည်။ | Run settings တွင် **Model call budget** သတ်မှတ်ပြီး plan target size ကို သေးအောင် ထားပါ။ |
| Subscription CLI များ၏ sign-in | MBA က Claude Code၊ Codex (သို့) Antigravity သို့ သင့်ကိုယ်စား sign in မဝင်ပေးနိုင်ပါ။ | CLI တစ်ခုချင်းဖြင့် sign in ဝင်ပါ (သို့) environment variable ထဲမှ API key ကို သုံးပါ။ |
