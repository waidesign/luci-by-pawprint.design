# Luci

**Design control for AI coding agents.** Luci gives your coding agent the project's memory, the right design skills, exact measurements from any page, and feedback pinned to the element. It runs on your machine.

Free and MIT licensed · No account · No telemetry · Works with Claude Code, Cursor, Codex, Gemini CLI and GitHub Copilot.

```bash
npm install -g @luci-dev/cli
luci init
luci serve
```

## What it does

- **Memory.** `luci init` creates a `.luci/` folder in your project: goal, stack, commands, rules, decisions and the active task. It also writes a short section into your agent's own file (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `GEMINI.md`, Copilot instructions) so every session starts from the same context.
- **Skills.** A ranked library of UI/UX, motion and front-end skills. Luci loads only the ones that fit the current task, so the agent's context stays small.
- **Dev toolbar.** Luci inside your running app (tested in Chrome and Edge):
  - **Feedback:** click an element (or tap it on a phone), write what should change, and copy one prompt with every note.
  - **Layout:** resize, move and space elements on the live page, then send the plan to your agent.
  - **Capture:** take a component, text, color or spacing as a design file the agent can read.
- **On spec.** Luci checks what your agent built against your saved rules: On spec, Drift, No rule or Excused.
- **Blink.** After your agent's turn, Luci lists what changed on the page and marks the side effects you didn't ask for. It works with React apps on Vite today, styles from CSS-in-JS show as not checked, and it needs edit tracking, which works with Claude Code.
- **MCP server.** `luci-mcp` lets the agent read the project context, your notes and saved captures itself.

## Requirements

Node.js 18 or later.

## Get started

1. **Install Luci once:**

   ```bash
   npm install -g @luci-dev/cli
   ```

   *(Fallback for CI or one-off runs without installing: `npx @luci-dev/cli@latest <command>`. On Windows, if PowerShell blocks `luci`, use Command Prompt or run `luci.cmd`.)*

2. **Set up your project.** In your project folder:

   ```bash
   luci init
   ```

   It asks for the project's goal, suggests skills and rules, and offers to add the dev toolbar to your app (press Enter for yes).

3. **Start the toolbar's connection.** Leave this running while you work:

   ```bash
   luci serve
   ```

   Open your app on this machine in Chrome or Edge. The first time, `luci serve` asks in the terminal whether the app's address is yours: type `y`, then reload the page. You allow your app once per address (`luci toolbar allow <address>` does the same). Luci's button is in the bottom corner. Notes and captures go into `.luci/`, where your agent reads them.

4. **Optional: connect your agent to `luci-mcp`.** Claude Code, from the project folder:

   ```bash
   claude mcp add luci-mcp -- npx -y @luci-dev/mcp@latest
   ```

   For other agents, add a stdio MCP server that runs `npx -y @luci-dev/mcp@latest` in the project folder. Copying the prompt from the toolbar works without it.

## Common commands

| Command | What it does |
| :--- | :--- |
| `luci init` | Set up Luci in this project |
| `luci serve` | Connect the dev toolbar to this project |
| `luci toolbar` | Add the dev toolbar to your app (`luci toolbar remove` takes it out) |
| `luci start` | Show the active task and the context an agent needs |
| `luci doctor` | Check the install and this project, and say how to fix what is wrong |
| `luci update` | Refresh the files Luci wrote into this project |
| `luci skills use <task>` | Load the skills that fit a task |
| `luci --version` | Show the installed version |

`luci --help` lists everything. The [command reference](https://github.com/waidesign/luci-by-pawprint.design/blob/main/docs/COMMANDS.md) explains every command and option, the dev toolbar's tools and keys, the Chrome extension, and the tools your agent can call.

## Updating

Luci checks npm and GitHub Releases for a new version at most once a day, and sends no ID or project data. If npm doesn't answer, it tries again at the next check. Turn that off with `luci upgrade --check-updates off`. It installs nothing on its own unless you turn on automatic upgrades (`luci upgrade --auto on`).

| How you run Luci | How to update |
| :--- | :--- |
| `npx @luci-dev/cli@latest …` | Nothing to do: `@latest` fetches the newest version every time. |
| Installed with `npm install -g @luci-dev/cli` | Run `luci upgrade` (or `npm install -g @luci-dev/cli@latest`) |
| `luci-mcp` through `npx -y @luci-dev/mcp@latest` | Nothing to do: restart your agent to start the new version. |

**After updating:**

1. **Dev toolbar:** stop `luci serve` (Ctrl+C), start it again, and reload your app. The toolbar comes from the Luci you have installed, so the restart brings the new one. You do not need to run `luci toolbar` again.
2. **Project files:** run `luci doctor` in each project. If it says a Luci section is out of date, run `luci update`. It refreshes Luci's own files (`.luci/` context, agent files, skill catalog) and keeps your rules, decisions and notes.

`luci update` refreshes a project's files; it does not update Luci itself.

## Privacy

- Everything runs on your machine. `luci serve` listens on 127.0.0.1 only. In the browser, only the app addresses you allowed and Luci's extension can connect to it and write.
- No telemetry, accounts or API keys.
- Luci goes online for the daily update check (see Updating), and when you run a command that needs the network: `luci upgrade`, `luci skills add <github-link>`, `luci skills licenses`, `luci map --install` (installs third-party software: Graphify 0.9.132, and `uv` 0.14.0 if you don't have it; it asks before it installs `uv`), or `luci capture crawl <urls...>`.

## Links

- [Source code and full documentation](https://github.com/waidesign/luci-by-pawprint.design#readme)
- [Command reference](https://github.com/waidesign/luci-by-pawprint.design/blob/main/docs/COMMANDS.md)
- [Dev toolbar guide](https://github.com/waidesign/luci-by-pawprint.design/tree/main/packages/toolbar#readme)
- [Report a problem](https://github.com/waidesign/luci-by-pawprint.design/issues)

MIT licensed.
