# Security policy

Orcagram lets messages from Telegram reach terminals on your computer, so security reports are taken seriously.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's
[private vulnerability reporting](https://github.com/daxxac/orcagram/security/advisories/new) instead, with:

- what an attacker can do and under which conditions;
- steps to reproduce (a failing test is ideal);
- the Orcagram version (`orcagram version`) and macOS version.

You will get an answer within a week. Fixes are released as soon as they are ready and credited in the changelog
unless you prefer otherwise.

## Security model

**Trusted:** you (the Telegram user ids in `telegram.ownerIds`), your Mac user account, the agents you run.

**Not trusted:** other members of the Telegram group, other local users of the Mac, web pages open in your browser,
content agents read from the internet.

What Orcagram enforces:

- Messages and button presses are acted on only when they come from the configured group **and** from an owner id,
  and not from a bot. Inline buttons expire (`security.actionTtlSec`, 24 h by default).
- The bot token is kept in the macOS Keychain (or a `0600` file elsewhere) and is redacted from logs and error
  messages. It is never printed by the CLI.
- The local API listens on a Unix socket created with mode `0600` in a `0700` directory. The daemon refuses to listen
  if that directory is a symbolic link, belongs to another user or is not mode `0700`; when the usual path is too long
  for a socket, it uses `<tmpdir>/orcagram-<uid>/` (never a bare file in a shared `/tmp`). Clients connect only to a
  socket owned by their own user. The optional TCP listener is bound to `127.0.0.1`, requires a bearer token (compared
  in constant time, stored in a `0600` file), checks the `Host` header against DNS rebinding and refuses any request
  carrying an `Origin` header. `ORCAGRAM_API_URL` accepts only `http://127.0.0.1` or `http://localhost` with
  an explicit port, so the token never leaves the machine.
- Text typed into a terminal is stripped of control characters, so it cannot escape bracketed paste or inject key
  sequences. A reply to an ended session is never typed into the shell that replaced it.
- The `orca` CLI and other tools are started with argument vectors, never through a shell.

Things to keep in mind:

- Everything an agent sends (notifications, files, screenshots, `/screen` snapshots) is visible to **every member of
  the group**. Use a group with only you (and people you trust) in it.
- Agents send files only from their own project, the temp folders and the folders listed in `files.allowedRoots`.
  Credentials are refused wherever they are: `~/.ssh`, `~/.aws`, `~/.gnupg`, `.env` files, private keys and
  certificate stores, cloud CLI configs, the Keychain folder and Orcagram's own data folder. The policy limits what a
  prompt-injected agent can leak; it does not make an agent trustworthy: a file inside the project is still sendable.
- Turn mirroring (`relay.mirror`, `/mirror on`) copies whole terminal conversations into the group. It is off by
  default; secrets in them are masked by pattern only.
- The Orca plugin runs as your user inside Orca and needs your approval in Orca to run. It holds no secrets and
  only talks to the daemon over the local socket.
