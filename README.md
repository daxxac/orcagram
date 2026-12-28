<p align="center">
  <img src=".github/assets/banner.svg" alt="Orcagram — Telegram for the AI coding agents you run in Orca" width="100%">
</p>

<p align="center">
  <a href="https://github.com/daxxac/orcagram/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/daxxac/orcagram/ci.yml?branch=main&style=flat-square&label=CI&labelColor=fdf2f8&color=f472b6&logo=githubactions&logoColor=db2777"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-ec4899?style=flat-square&labelColor=fdf2f8"></a>
  <img alt="Node.js >= 22.16" src="https://img.shields.io/badge/node-%E2%89%A522.16-d946ef?style=flat-square&labelColor=fdf2f8&logo=nodedotjs&logoColor=a21caf">
  <img alt="Platform: macOS" src="https://img.shields.io/badge/platform-macOS-c084fc?style=flat-square&labelColor=faf5ff&logo=apple&logoColor=7e22ce">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-a78bfa?style=flat-square&labelColor=faf5ff&logo=typescript&logoColor=6d28d9">
  <img alt="MCP server" src="https://img.shields.io/badge/MCP-server-f9a8d4?style=flat-square&labelColor=fdf2f8">
  <img alt="Telegram Bot API" src="https://img.shields.io/badge/Telegram-Bot%20API-7dd3fc?style=flat-square&labelColor=f0f9ff&logo=telegram&logoColor=0284c7">
  <img alt="Made with love" src="https://img.shields.io/badge/made%20with-%F0%9F%92%97-f472b6?style=flat-square&labelColor=fdf2f8">
</p>

<p align="center">
  <b>Your coding agents keep working while you are away from the keyboard.<br>
  Orcagram brings their questions, results and failures to your phone, and your answers back to the exact terminal they came from.</b>
</p>

---

<p align="center">
  <img src=".github/assets/how-it-works.gif" alt="An agent in Orca asks a question, you tap the answer in Telegram on your phone, and it lands in the exact terminal" width="100%">
</p>

## 💖 Why

You start a few agents in [Orca](https://orca.stably.ai) (Claude Code, Codex, Gemini, OpenCode and others), then step
away. One of them needs a decision, another finishes a deploy, a third crashes. Orcagram connects Orca to a Telegram
forum group so that:

- **every Orca project gets its own topic**, created and renamed automatically;
- **agents notify you and ask you questions**, with answer buttons, through MCP tools or a CLI;
- **your reply reaches exactly the agent that wrote the message**, even with several agents in one project;
- **writing in a project topic** sends the message to its only live agent, or asks which one you mean;
- **a pinned dashboard** shows who is working, who is waiting for you and who is idle.

Everything runs locally on your Mac: a small background service talks to Telegram by long polling and to Orca through
its CLI. No server, no webhook, no third-party relay.

## ✨ Features

|                               |                                                                                                                                                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🧵 **Topic per project**      | Projects map to forum topics; rules by glob (`github:acme/*`, `*-sandbox`) can route a project to _General_ or turn it off.                                                                              |
| 🎯 **Exact routing**          | A reply is bound to the agent session, pane and terminal incarnation that sent the message. If the session has ended, nothing is typed into the shell — you get a _New session / Cancel_ choice instead. |
| ❓ **Questions with buttons** | `ask_user` waits for your answer and returns it to the agent; an answer it never collects is typed into its terminal later.                                                                              |
| 🔔 **Typed notifications**    | `success`, `error`, `warning`, `question`, `approval`, `progress`, `info`; silent types, dedupe window, `/mute 1h`.                                                                                      |
| 📎 **Files and screenshots**  | Agents send logs, reports and images (up to 50 MB) from their own project; credential files are never sent. Your photos and files reach agents as local paths.                                           |
| ⏮ **Resume ended sessions**   | With the Orcagram plugin for Orca, `/resume` reopens an ended agent conversation from Telegram and agent status reaches you at once.                                                                     |
| 🪞 **Mirror (opt-in)**        | `/mirror on` posts every finished turn of a project's agents silently; off by default.                                                                                                                   |
| 🎙 **Voice messages**          | Optional transcription with local Whisper or an OpenAI-compatible API, with a confirm/edit step.                                                                                                         |
| 📺 **Remote control**         | `/screen` terminal snapshot, `/last` reply, `/new` session, `/stop` (interrupt or close), `/queue`, `/waiting`.                                                                                          |
| 📌 **Live dashboard**         | One pinned message per group with every agent's state, edited in place.                                                                                                                                  |
| 🔐 **Owner-only**             | Only the configured chat and the Telegram user ids you list can control agents; buttons expire.                                                                                                          |
| 🌍 **English and Russian**    | Bot messages, command menu and agent instructions in `en` or `ru`.                                                                                                                                       |

## 📋 Requirements

- **macOS** (the background service is a launchd agent and the bot token is kept in the macOS Keychain).
  Linux and Windows are not supported yet.
- **Node.js 22.16+** (Orcagram uses the built-in `node:sqlite`; 22.16 is the first with the transaction API it needs).
- **[Orca](https://orca.stably.ai)** with its `orca` CLI (found on `PATH` or inside `/Applications/Orca.app`).
  Resuming ended sessions from Telegram needs the Orcagram plugin, which needs a recent Orca (plugin host API 1.10).
- A **Telegram bot** from [@BotFather](https://t.me/BotFather) and a **supergroup with Topics turned on**, where the bot
  is an administrator with the _Manage topics_ right (_Pin messages_ and _Delete messages_ are recommended).
- Optional: [`openai-whisper`](https://github.com/openai/whisper) and `ffmpeg` for voice messages.

## 🎀 Try it first (no tokens needed)

```bash
git clone https://github.com/daxxac/orcagram.git
cd orcagram
corepack enable && pnpm install
pnpm orcagram demo          # a scripted tour with a pretend Orca and Telegram
```

```text
▸ Claude (shop, feature/stripe) needs a decision and asks
┌─ Telegram · 🛍 shop
│ 🟣 Claude Code · feature/stripe
│ ❓ Decision needed
│
│ Stripe Checkout or Payment Element for the new flow?
│ [Checkout] [Payment Element]
└─
👩 taps [Checkout] under Claude’s question
↩  ask_user returns to Claude: "Use Stripe Checkout"

👩 replies to the deploy message
⌨  typed into codex (main): "(Telegram reply to: "Blog deployed") Great, now regenerate the sitemap"
```

## 🚀 Installation

### 1. Build the CLI

```bash
git clone https://github.com/daxxac/orcagram.git
cd orcagram
corepack enable && pnpm install
pnpm build                  # → packages/cli/dist/orcagram.mjs, one self-contained file
```

### 2. Prepare Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Create a group, open its settings and turn **Topics** on.
3. Add the bot to the group and make it an **administrator** with **Manage topics**.

### 3. Run the setup

```bash
node packages/cli/dist/orcagram.mjs init
```

`init` walks you through everything and checks each step:

- finds Orca and Node.js;
- asks for the bot token (stored in the Keychain, never printed or logged);
- if the bot already uses a webhook, offers to remove it (after saving a backup), since Orcagram uses long polling;
- asks you to send any message in the group to detect the group and **your Telegram user id** (the only person allowed
  to control agents);
- turns on voice messages if local Whisper is installed;
- copies the runtime to `~/Library/Application Support/orcagram/`, installs a launchd agent that starts at login,
  puts an `orcagram` command into `~/.local/bin` (when it is on your `PATH`) and creates the project topics.

Non-interactive setup (CI, dotfiles):

```bash
printf '%s' "$BOT_TOKEN" | node packages/cli/dist/orcagram.mjs init \
  --token-stdin --chat-id -1001234567890 --owner-id 123456789 --yes
```

### 4. Connect your agents

```bash
orcagram mcp install          # shows the exact changes for Claude Code and Codex, then asks
orcagram plugin install       # optional: the Orca plugin, for /resume and instant status
orcagram instructions >> AGENTS.md   # or CLAUDE.md — tells agents when to notify and ask
```

`mcp install` adds the MCP server to Claude Code (`claude mcp add-json --scope user`) and to Codex (`~/.codex/config.toml`,
backed up with a timestamp first). Run it again after moving Node.js or Orcagram: it shows how a stale entry changes
and updates it. Restart running agent sessions (or run `/mcp` in Claude Code) to load the tools.

`plugin install` writes the Orcagram plugin into Orcagram's data folder and installs it in Orca. Orca lists what the
plugin may do (run its own code, read agent status and workspaces, resume agents) and installs it only after you
approve at the terminal; Orcagram has no flag that approves for you. The plugin keeps no secrets and stores nothing: it
talks to the daemon over the local socket. `/resume` works for conversations that ran while the plugin was running.

The same plugin is in Orca's plugin catalog (**Settings → Plugins**, search _Orcagram_), with the same approval. Use
either way, not both: `plugin install` sees a catalog copy and leaves it in place.

### 5. Check

```bash
orcagram doctor               # explains what to fix; `--fix` repairs what it can
orcagram status
```

## 💬 Usage

### 📱 In Telegram

- **Reply** to an agent's message → the text goes to exactly that agent.
- **Write** in a project topic → it goes to the project's only live agent, or the bot asks which one — or a new session.
- **Start fresh**: `/new your message` opens a new session with it, whoever is already at work.
- **Tap a button** under a question → the answer returns to the agent.
- **Send voice, photos or files** → agents receive the transcript and local file paths.
- **Agent slash commands**: write `//compact` to send `/compact` to the agent.

| Command                      | What it does                                               |
| ---------------------------- | ---------------------------------------------------------- |
| `/waiting`                   | Who is waiting for me                                      |
| `/status` · `/all`           | Agents of this project · of every project                  |
| `/agents`                    | Agents with _screen_, _last reply_ and _stop_ buttons      |
| `/screen` · `/last`          | Terminal snapshot · last reply of an agent                 |
| `/new` · `/stop` · `/resume` | New session · interrupt or close one · resume an ended one |
| `/queue`                     | Messages waiting for a busy agent                          |
| `/mute 1h` · `/unmute`       | Silence notifications (messages still arrive)              |
| `/mirror on` · `/mirror off` | Post every finished agent turn here, silently (opt-in)     |
| `/sync`                      | Create and rename project topics now                       |
| `/dashboard`                 | Re-post the pinned dashboard                               |
| `/bind`                      | Bind this topic to a project                               |
| `/help`                      | How Orcagram works                                         |

### 🤖 For agents: MCP tools

| Tool                    | Purpose                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `notify_user`           | Send a typed notification to the project's topic, optionally with files               |
| `ask_user`              | Ask a question (optionally with buttons) and wait up to `wait_seconds` for the answer |
| `get_reply`             | Collect the answer to an earlier `ask_user`                                           |
| `send_file`             | Send a log, report, archive or PDF (≤ 50 MB)                                          |
| `send_screenshot`       | Send an image                                                                         |
| `get_connection_status` | Check that Telegram and the service are reachable                                     |

Orcagram identifies the calling session from the environment Orca gives each terminal (`ORCA_*`), so messages land in
the right topic without any configuration in the agent.

### ⌨️ For agents and scripts: CLI

```bash
orcagram notify --type success "Done: migrated 14 tables, all tests green"
orcagram notify --type error --title "Build failed" --file build.log - < summary.md
orcagram ask "Deploy to production?" --option Yes --option No --wait 600   # prints the answer; exit 2 = no answer yet
orcagram reply <question-id> --wait 300
```

Every command accepts `--json` for machine-readable output.

<details>
<summary><b>All commands</b></summary>

| Group      | Command                                                                 |                                                                  |
| ---------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Setup      | `init`                                                                  | Connect your bot and group, install the background service       |
|            | `doctor [--fix]`                                                        | Check the whole setup and explain what to fix                    |
|            | `mcp` · `mcp install [--client claude\|codex\|all] [--dry-run] [--yes]` | Run the MCP server · add it to Claude Code and Codex             |
|            | `plugin install`                                                        | Install the Orca plugin (you approve it at the terminal)         |
|            | `voice key [--stdin]`                                                   | Store the API key of the `openai-api` voice engine               |
|            | `instructions [--lang en\|ru]`                                          | A snippet for `AGENTS.md` / `CLAUDE.md`                          |
|            | `uninstall [--purge]`                                                   | Remove the service (`--purge`: settings, database and token too) |
| Service    | `start` · `stop` · `restart`                                            | Manage the launchd service                                       |
|            | `status`                                                                | Telegram, Orca and agents at a glance                            |
|            | `logs [-f] [-n LINES]`                                                  | Show the service log                                             |
|            | `sync`                                                                  | Create and rename project topics now                             |
| For agents | `notify` · `ask` · `reply`                                              | Notifications and questions                                      |
| Overview   | `waiting` · `sessions [--all]` · `projects`                             | Who is waiting, reachable agents, projects and topics            |
|            | `projects set <project> --mode topic\|general\|off --emoji E`           | Per-project routing                                              |
| Other      | `demo [--lang en\|ru] [--fast]`                                         | Scripted tour, no tokens needed                                  |
|            | `daemon`                                                                | Run the service in the foreground                                |
|            | `version`                                                               | Print the version                                                |

</details>

## ⚙️ Configuration

Settings live in `~/Library/Application Support/orcagram/config.json` (secrets are never stored there). `init` writes
it; every field below is optional except `telegram`. Run `orcagram restart` after editing.

```jsonc
{
  "locale": "en", // en | ru
  "telegram": { "chatId": "-1001234567890", "ownerIds": ["123456789"] },
  "topics": {
    "create": "eager", // eager | on-demand
    "defaultMode": "topic", // topic | general | off
    "rules": [{ "match": "*-sandbox", "mode": "off" }],
    "emojis": true
  },
  "projects": { "github:acme/shop": { "emoji": "🛍" } },
  "notifications": { "silentTypes": ["progress", "info"], "dedupeWindowSec": 600 },
  "routing": { "autoDeliverSingleAgent": true, "replyContext": true },
  "relay": { "replies": true, "mirror": false }, // answers to your messages · every turn (opt-in)
  "dashboard": { "enabled": true, "pin": true },
  "voice": { "engine": "openai-whisper", "model": "small", "autoSend": false }, // none | openai-whisper | openai-api
  // openai-api: store its key with `orcagram voice key`
  "attachments": { "maxBytes": 20971520, "retentionDays": 7 }, // Telegram lets bots download ≤ 20 MB
  "files": { "allowedRoots": ["~/Desktop"] }, // where agents may send files from besides their project
  "history": { "retentionDays": 30 }, // finished messages, notifications and sessions
  "host": { "orcaBin": "/Applications/Orca.app/Contents/Resources/bin/orca" },
  "api": { "tcp": true, "port": 47321 }
}
```

<details>
<summary><b>Where Orcagram keeps things</b></summary>

| Path                                                  | Contents                                                |
| ----------------------------------------------------- | ------------------------------------------------------- |
| `~/Library/Application Support/orcagram/config.json`  | Settings                                                |
| `~/Library/Application Support/orcagram/orcagram.db`  | SQLite: sessions, deliveries, questions, topics         |
| `~/Library/Application Support/orcagram/inbox/`       | Files you sent to agents (pruned after `retentionDays`) |
| `~/Library/Application Support/orcagram/backups/`     | Webhook backups made by `init`                          |
| `~/Library/Application Support/orcagram/orca-plugin/` | The Orca plugin `orcagram plugin install` installs      |
| `~/Library/Logs/orcagram/daemon.log`                  | Service log (secrets redacted)                          |
| `~/Library/LaunchAgents/orcagram.plist`               | The launchd agent                                       |
| macOS Keychain                                        | Bot token (and the OpenAI key for `openai-api` voice)   |

Set `ORCAGRAM_HOME` to keep everything in one other directory.

</details>

## 🫧 How it works

```text
 ┌──────────── your Mac ─────────────────────────────────────────────┐
 │                                                                    │
 │  Orca ── agents (Claude Code, Codex, …)                            │
 │   ▲            │ MCP tools / `orcagram notify|ask`                 │
 │   │ orca CLI   ▼                                                   │
 │   │      local API (Unix socket 0600, or 127.0.0.1 + bearer)       │
 │   │            │                                                   │
 │   └──── orcagram daemon (launchd) ── SQLite                        │
 │                │                                                   │
 └────────────────┼───────────────────────────────────────────────────┘
                  │ HTTPS long polling
                  ▼
           Telegram Bot API ── your forum group ── 📱 you
```

The monorepo is split into ports and adapters, so the routing core knows nothing about Orca, Telegram or SQLite:

| Package                                                  | Role                                                                             |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [`packages/core`](packages/core)                         | Routing, topics, deliveries, questions, notifications, dashboard, commands, i18n |
| [`packages/telegram-adapter`](packages/telegram-adapter) | Bot API: forum topics, rendering, long polling, diagnostics                      |
| [`packages/orca-adapter`](packages/orca-adapter)         | Projects and sessions from Orca, verified delivery through the `orca` CLI        |
| [`packages/daemon`](packages/daemon)                     | SQLite store, local API server, secrets, voice, wiring                           |
| [`packages/mcp-server`](packages/mcp-server)             | The MCP server agents talk to                                                    |
| [`packages/orca-plugin`](packages/orca-plugin)           | Orca plugin: agent status events and `agent.resume`, bridged to the daemon       |
| [`packages/shared`](packages/shared)                     | Local API protocol, paths, logging, redaction                                    |
| [`packages/cli`](packages/cli)                           | `orcagram` command, bundled into one file with esbuild                           |

## 🔐 Security

- Only messages and button presses from the configured group **and** from the listed owner ids are acted on.
- The bot token lives in the macOS Keychain and is redacted from logs and errors.
- The local API listens on a `0600` Unix socket; the optional TCP listener is bound to `127.0.0.1`, requires a bearer
  token, checks `Host` against DNS rebinding and rejects browser requests.
- Text typed into terminals is stripped of control characters, so it cannot break out of bracketed paste.
- Agents send files only from their own project, temp folders and `files.allowedRoots`; credentials (`~/.ssh`,
  `.env`, keys, cloud configs, Orcagram's own folder) are refused wherever they are.
- Turn mirroring is off by default, so terminal conversations are not copied into Telegram unless you ask.

Anything you send to the group is visible to every member of the group: keep it private. See [SECURITY.md](SECURITY.md)
to report a vulnerability.

## 🛠️ Development

```bash
pnpm install
pnpm check        # typecheck + Biome + Vitest
pnpm orcagram …   # run the CLI from sources with tsx
pnpm build        # bundle packages/cli/dist/orcagram.mjs
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## 👋 Uninstall

```bash
orcagram uninstall            # remove the service, keep settings
orcagram uninstall --purge    # also remove settings, database and the token
```

## 📄 License

[MIT](LICENSE)

---

<p align="center">
  <sub>Made with 💗 for everyone who would rather be outside than babysit terminals.<br>
  If Orcagram saves you a trip back to the laptop, leave a ⭐ — it makes the orca happy 🐋🎀</sub>
</p>
