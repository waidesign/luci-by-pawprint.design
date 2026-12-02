# Use Luci with Figma MCP

Import a Figma frame once. Luci then checks your build against it on every reload, on your computer, with no more Figma calls. **Your Figma, enforced.**

Luci works with Figma's MCP server (`use_figma`) and never connects to Figma itself. Your agent reads Figma through Figma's own MCP server, and Luci stores the result in `.luci/`. Luci is an independent local developer tool and is not affiliated with Figma.

## What you need

- Figma's **remote** MCP server connected to your agent, with its `use_figma` tool. Luci reads Figma IDs through it. Without `use_figma`, Luci tells you so and imports nothing.
- A Full or Dev seat for regular use. View and Collab seats get very few MCP calls a month. One import uses about 2 or 3 read calls plus one `use_figma` call (Figma decides how that one is counted).
- Luci's MCP server (`luci-mcp`).

## Current limits

- **Desktop frame widths only for now:** On spec checks imported Figma rules at the imported desktop frame width. Mobile frame imports and multi-width Figma frame checks come later. Fixed Figma `width` and `height` values are saved for reference and are not enforced as drift.
- **Needs Figma's MCP server:** Importing requires Figma's remote MCP server (`use_figma`). Luci never calls Figma directly and stores no Figma credentials.
- **Answered by a person:** Agents cannot answer matching questions or approve re-import diffs; a person decides them in Luci's dev toolbar or terminal.

## The prompt

Copy this, put your frame link in, and paste it to your agent:

```text
Import this Figma frame into Luci: <frame link>
1. Call Luci's get_figma_import_script and run that script on the frame with Figma's use_figma. It only reads.
   If you don't have use_figma, stop and tell me. Don't import any other way.
2. Pass the result to Luci's import_design exactly as returned. Don't change values and don't add layer text.
3. Luci may have questions about tokens or layers. Don't answer them yourself.
   Tell me how many are waiting, and I'll answer them in Luci's toolbar.
```

Run the same prompt again after you change the frame in Figma. Luci shows what changed, and you choose what to accept, reject, rematch, keep as a manual rule, or remove.

## Name your layers like your components

Luci tracks each layer by its Figma ID, not its name, but the first import matches layer names against exported component names in your project (using your code map or source scan). Calling a layer "Pricing Card" matches `PricingCard` automatically and lists it under **Matched by name** with a **Change** button if you want to pick another component or selector. Unclear matches wait in one quick question for you.

## What happens when a layer is renamed

Luci remembers each layer by its Figma ID: the library component key for remote components, the node ID for local frames and components, and the variable ID (or remote key) for tokens. The name is only a label.

- **You rename a layer or variable in Figma.** The ID stays the same. On the next import Luci updates the label, keeps its name history, and lists it under **Renamed**. No question, and checks keep working.
- **You move a layer into another frame.** The ID stays the same, so nothing changes for Luci.
- **The layer is gone.** You deleted it, replaced it, copied it (a copy has a new ID), or detached an instance (the detached layer gets a new ID too). Luci marks the rule as **Needs a match**, suggests the closest layer (putting detached sources first), and offers **Use this one**, **Keep as a manual rule**, or **Remove the rule** (with confirmation). Until you decide, components show **No rule**, never Drift, so Luci never blames your build for a rule it cannot place.
- **A variable is gone.** You deleted and re-created it, or re-created it in another collection (Figma cannot move a variable between collections, so this is always a new variable). Luci suggests the closest variable and asks you once. Until then, checks use the raw value without naming the old token.
- **You duplicate the whole Figma file.** The copy keeps the same layer IDs under a new file key, so when you import from it, Luci asks once whether to reuse the matches from the original.
- **You rename or move a component in your code.** Luci checks for moved component files and renamed exports at import, re-import, and `luci serve` startup. When a match moves or is renamed, that rule shows **No rule** until you confirm the new file or name once.

Luci never drops a rule without telling you.

## Changing a rule that came from Figma

Change it in Figma, then import again. If your build needs to differ, click **Keep local override** (or run `luci figma reject` / `luci figma override`) and give a reason. Every later re-import lists active **Local overrides** (each rejected token appears once, whether mapped to a CSS variable or not), so Figma and your build never drift apart silently.

## Variable modes

When a frame resolves a variable collection mode (for example `Dark`), Luci imports values from that resolved mode and notes any other modes in that collection as **not imported**.

## Answering needs a person at the keyboard

Agents are instructed not to answer Luci's Figma questions or approve diffs (`import_design` rejects answer fields, `luci figma questions` prints no copy-paste answer commands, CLI mutating commands require an interactive terminal plus typed confirmation, and dev-toolbar bridge writes require the toolbar's per-session token).

Answer waiting questions and review diffs in the dev toolbar's **Figma** tab (including **Point at it** directly on the live page), or interactively in your terminal (`luci figma answer`, `luci figma diff`, `luci figma accept`, `luci figma reject`, `luci figma rematch`, `luci figma manual`, `luci figma remove-rule`, `luci figma override`).

## What Luci stores and shares

Figma import files in `.luci/figma/` and the imported rule files in `.luci/design/` are saved with the project and committed to git by default so teammates share the same rules.

- **If your repository is public:** anything committed in `.luci/figma/` and `.luci/design/` becomes public too, including Figma file keys, frame links, layer names, variable names, and design values.
- **How to keep them out of git:** add these lines to your project's `.gitignore` (remember `.luci/.ignore` is only for bundler scanners, not git):

  ```gitignore
  .luci/figma/
  .luci/design/figma-com.*.design.md
  .luci/design/rules-meta.json
  ```

  Luci still works as normal locally (checks, Undo/Restore, `luci figma`, and `luci-mcp` all read from disk and never require git tracking); teammates simply will not receive imported Figma rules through git. (Omit `.luci/design/rules-meta.json` if you want non-Figma rule history committed, though note `rules-meta.json` includes the Figma file and frame labels for imported rules.)
- **Committed by default:** `.luci/design/figma-com.*.design.md` (`origin: figma`), `.luci/design/rules-meta.json`, `.luci/figma/layers.json`, `.luci/figma/tokens.json`, and `.luci/figma/imports/*.json`.
- **Names and values kept in those files:** Figma file labels, frame labels, frame URLs (`frameUrl`), layer names (`label` and `labelHistory`), variable IDs and names, collection and resolved mode names, style/layout/token values, matched code component names, source file paths, CSS selectors, removed-rule restore records, and reviewer roles + timestamps + reasons on local overrides.
- **Never read or stored:** layer text copy (`characters`), screenshots, or Figma API credentials.
- **Local only (always git-ignored):** `.luci/local/figma-questions.json`, `.luci/local/figma-pending.json`, and `.luci/local/on-spec.json`.

Exporting a combined `DESIGN.md` with Stitch includes imported Figma rules cleanly alongside browser captures.
