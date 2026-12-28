# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

- A project keeps its topic when Orca gives it a new id, as it does once a repository gets a GitHub remote or another
  one. Orcagram used to take it for a new project: a second topic appeared, and no agent could be reached from it.
- Answers no longer get lost when
  - the agent ends its turn with a background command or a monitor still running (Orca goes on reporting it as working);
    what it says when that work is done comes as a reply to the same message;
  - the agent takes up its next turn, or another message arrives, before Orcagram looks;
  - the transcript is a moment behind the end of the turn;
  - a short message ("yes") is part of an earlier prompt;
  - Orca cannot read the agent's transcript (Antigravity, Cursor): the final words Orca knows are posted.
- _🚀 New session_ next to the live agents when the bot asks who gets a message, and under a voice message. `/new` with a
  message starts a session with it and takes the attached files along.

## [0.1.3]

- The repository's `orca-catalog.json` lists the Orca plugin in its folder, the way Orca's community catalog finds a
  plugin that is not at the repository root (`pnpm plugin:catalog` records each release).

## [0.1.2]

- The Orca plugin is the folder `packages/orca-plugin` with its own icon and cover, so Orca installs about 0.8 MB of
  plugin instead of the whole repository.

## [0.1.1]

- The Orca plugin is submitted to Orca's plugin catalog; `orcagram plugin install` leaves a catalog copy in place.
- Smaller downloads: the Orca plugin's worker shrinks from 760 KB to 224 KB and the CLI bundle from 3.6 MB to 2.5 MB.
- Node.js 22 no longer prints an `ExperimentalWarning` about SQLite with every command.
- `orcagram start` and `restart` wait until the service has loaded its settings instead of reporting "not configured".

## [0.1.0]

First public release.

- One Telegram forum topic per Orca project, created and renamed automatically.
- Replies routed to the exact agent session; messages to ended sessions are never typed into the shell.
- MCP server: `notify_user`, `ask_user`, `get_reply`, `send_file`, `send_screenshot`, `get_connection_status`.
- CLI for agents and scripts: `notify`, `ask`, `reply`.
- Bot commands: `/waiting`, `/status`, `/all`, `/agents`, `/screen`, `/last`, `/new`, `/stop`, `/resume`, `/queue`,
  `/mute`, `/unmute`, `/mirror`, `/sync`, `/dashboard`, `/bind`, `/help`.
- Pinned live dashboard, voice messages (local Whisper or OpenAI-compatible API), files and photos both ways.
- Orca plugin (`orcagram plugin install`, approved by you in Orca): `/resume` reopens ended agent conversations and
  agent status reaches Telegram at once.
- Outbound file policy: agents send files from their own project, temp folders and `files.allowedRoots` only;
  credential files are always refused.
- Turn mirroring is opt-in (`relay.mirror`, `/mirror on`); finished history is pruned after `history.retentionDays`.
- `orcagram init`, `doctor`, `mcp install`, `voice key`, launchd background service, English and Russian.
