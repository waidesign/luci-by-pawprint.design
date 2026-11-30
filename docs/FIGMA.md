# Importing Designs from Figma

Luci works with Figma's MCP server (`use_figma`) to turn frames and variables from your Figma files into local design rules in `.luci/design/`. Luci is an independent local developer tool and is not affiliated with Figma.

## How it works

Luci itself makes zero network calls to Figma and does not store Figma credentials. Instead, your AI coding agent uses two local Luci MCP tools alongside Figma's remote MCP server:

1. Your agent calls Luci's `get_figma_import_script` (read-only) to get Luci's static read-only Figma Plugin API script.
2. Your agent runs that script through Figma's `use_figma` MCP tool.
3. Your agent passes the returned JSON payload to Luci's `import_design` tool, which normalises and validates it strictly against local schemas (`@luci-dev/format/figma`) and writes local rules into `.luci/design/` and identity tracking into `.luci/figma/`.

If your Figma MCP server does not expose `use_figma`, Luci stops without importing (`"Luci needs Figma's use_figma tool to import with Figma IDs. It's on Figma's remote MCP server. Nothing was imported."`).

## Human-in-the-loop matching and diffs

- **Questions belong to the human:** When a component or token needs matching (for example **Needs a match** or **Waiting for a build**), Luci queues the question in `.luci/local/figma-questions.json`. Agents are instructed never to answer Luci's Figma questions for you. Answer them in the dev toolbar's **Figma** tab (including **Point at it** on the live page) or in your terminal with `luci figma questions` and `luci figma answer`.
- **Re-imports never overwrite rules silently:** Subsequent imports hold every change (updated properties, token updates, renamed layers, new components, code moves, and conflicts with local overrides) in `.luci/local/figma-pending.json` until you review and **Accept** or **Reject**. Rejecting a change requires a reason and records it as a labelled **Local override**.
- **On spec checks:** Imported rules carry `origin: figma` in frontmatter and history. Fixed frame `width` and `height` from Figma are treated as reference info only so responsive builds do not cause false Drift, and `## Variants` are left unchecked in 0.8. Clicking **Update rule** on a drifting Figma rule offers **Copy Figma link** or **Keep local override** rather than overwriting the imported rule from code.

## Privacy and local storage

- Luci reads only layout geometry, box model metrics, typography metrics, colours, local variable metadata, and node/file IDs (`frameUrl`). Node text copy (`characters`) and screenshots are never read or saved by the script.
- Only you and the AI coding agent you choose see the JSON returned by Figma's MCP server and the local files written under `.luci/design/`, `.luci/figma/`, and `.luci/local/`.
- Exporting a combined `DESIGN.md` with Stitch works seamlessly across browser captures and imported Figma rules.
