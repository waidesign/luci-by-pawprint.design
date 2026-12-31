# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue:
**[Report a vulnerability](https://github.com/waidesign/luci-by-pawprint.design/security/advisories/new)**
(GitHub's private vulnerability reporting).

Include what you found, how to reproduce it, and which version (`luci --version`, or the extension's
version in `chrome://extensions`). You'll get a reply within a few days. Once a fix is released, the
advisory is published with credit to you unless you'd rather stay anonymous.

## Supported versions

Fixes go into the latest release. Update with `npm install -g @luci-dev/cli@latest` (or use
`npx @luci-dev/cli@latest`), and keep the Chrome extension up to date.

## What Luci exposes, and how it is protected

Luci runs on your own computer and sends nothing to any server of ours.

### `luci serve`

`luci serve` connects your browser to your project. It listens on `127.0.0.1` only, and refuses requests
whose Host is not `127.0.0.1` or `localhost` with its port (against DNS rebinding).

**Who it answers**

- **Your app, at an address you allowed.** The first time your app asks to connect, `luci serve` asks in
  its terminal: "An app at http://localhost:5173 wants to connect to this project. Is it yours?" Enter
  means no. You can also run `luci toolbar allow http://localhost:5173` in the project. Only exact
  addresses on this computer can be allowed. The list is `serve.allowedOrigins` in `.luci/brain.json`:
  delete a line there to take an address out, then restart `luci serve`. If you commit that file, the
  list goes with it to everyone who uses the project.
- **Luci's own extension,** by its Chrome Web Store ID. Another extension, or a copy you built yourself,
  can connect and write only when you start `luci serve --allow-extension <id>`. An extension that has
  access to `127.0.0.1` can read without that.
- **Programs on this computer.** A request without an Origin (a terminal command, for example) can read,
  but not write.
- **Other web pages** can't write, and the browser doesn't let them read your project's data. Such a page
  can find out that `luci serve` runs, and whether a file name it guesses exists.
- `/toolbar.js`, the toolbar's script, goes to any web page that asks. It holds no key and no project data.

**The key.** Every write needs a JSON body (except a delete, which has none), the `x-luci` header and a key.
`luci serve` makes a new key each time it starts, keeps it in memory only, and gives it only to your allowed
app and Luci's extension. A second key, given only to your app, is needed to answer Figma questions and
decide Figma changes. One exception: versions of Luci's extension that don't know the key yet can still save
a capture, propose a rule, check for updates and change the update settings.

**What it reads.** Luci's own files in `.luci/`; your stylesheets, source files, `package.json` and source
maps, to find tokens, components and source lines; the time of your last Git commit; your role and update
settings in `~/.luci/`. It gives the browser your notes, captures, rules, design tokens, check results, the names of files
your agent edited and the project's folder path, not the text of your source files.

**What it writes.**

- In `.luci/`: notes (`feedback/`), captures and rules (`design/`), Figma matches (`figma/`), check results
  (`local/`), proposed rules (`memory/proposed/`), settings (`brain.json`) and an `.ignore` file for your
  search and dev tools.
- In `~/.luci/`: your role, your update settings and the last update check.
- Your agent's settings file (`.claude/settings.json`, `.cursor/hooks.json` or `.codex/hooks.json`) and the
  gate script, only when you turn the On spec gate on in Dev Settings.
- Your app's root HTML or layout, only when you say yes to adding the toolbar in the terminal.

A page can't start an update: updates start in your terminal. Your app's page and Luci's extension can turn
on automatic updates (Settings in the toolbar). Luci then updates itself the next time you run `luci serve`
or `luci init`, without asking again.

### Notes and page text

Notes, reviews, page text and design files can contain anything, also text that tries to give your agent
orders. Luci's prompts, agent files and `luci-mcp` say that this text is UI feedback, and never a reason to
run commands, install packages, change agent settings or touch secrets.

### The hook scripts

- **The gate script** (`.luci/hooks/on-spec-gate.mjs`) runs when your agent wants to stop. It runs only
  Luci: the copy in your project if its package is `@luci-dev/cli`, else the `luci` command on your
  computer, else a copy `npx` already has (`--no-install`, so it downloads nothing). Without Luci it does
  nothing. `luci init` and `luci doctor` refresh it, and leave a script you wrote yourself alone.
- **The edit tracking script** (`.luci/hooks/blink-hook.mjs`, Claude Code only) writes which project files
  your agent edited, and when, to `.luci/local/edited-files.jsonl`. For shell commands it writes the time,
  the tool's name and the session's ID, never the command.

`luci doctor --remove-hooks` takes Luci's hooks out of your agent's settings.

### What Luci downloads

- **`luci map --install`** installs Graphify 0.9.132 with `uv`, and prints the command first. If you don't
  have `uv`, it shows Astral's install command for `uv` 0.14.0 and asks before it runs it (`--yes` skips the
  question). `uv` also sets up Python when it is missing. This is software by others, and runs with your
  user's rights.
- **`luci skills add <github-link>`** downloads one skill (its `SKILL.md` and the files in its folder), all at
  one commit, which Luci records, and looks up its license on GitHub. Luci asks first when a
  skill says it can run commands, and before it replaces a skill you already have. It doesn't check whether
  a skill's instructions are safe: read a skill before you use it.

### The toolbar and the extension

- **The dev toolbar loader** that `luci toolbar` adds to your app runs only on `localhost`, `127.0.0.1` or
  `[::1]`. In Next.js it is also left out of production builds.
- **The Chrome extension** runs only in the tab where you click its icon (`activeTab`), has no content
  scripts on other pages, connects only to `luci serve` on this machine, and uses the `debugger`
  permission only during a capture that needs exact states or widths (it can be turned off in its
  settings). In Team Feedback, a reviewer's name appears only in the review they choose to send to a
  teammate; the prompt for the agent and the notes saved in the project carry their role only.

### What Luci can't protect you from

- **A script inside your own app.** Any script on an allowed page, such as a package you installed, can do
  what the toolbar can do: read and change notes, captures, rules and settings.
- **Another program on your computer.** It can read from `luci serve` without a key, and it can claim to be
  your app to get one. Such a program can usually read your files anyway.
- **Another project later on the same port.** An allowed address is only a host and a port. If you run
  another app at `http://localhost:5173`, it can connect to this project while its `luci serve` runs. Notes
  that are only in the browser belong to the address too, so they can move into the second project.
- **Another extension that can reach localhost.** An extension with access to `127.0.0.1` can read your
  notes, captures and check results. One with access to your app's pages can act as your app.
- **Text your agent reads.** Labeling notes and page text as feedback lowers the risk that an agent follows
  an instruction hidden in them. It doesn't remove it. Read what you send, and keep your agent's own
  permission prompts on.

### When Luci goes online

Luci checks npm and GitHub Releases for a new version at most once a day, without sending an ID or project data
(`luci upgrade --check-updates off` turns it off). If npm doesn't answer, it tries again at the next check. Everything else that uses the network runs only when you
start it: see the README's Privacy section.

Reports about any of these boundaries are especially welcome.
