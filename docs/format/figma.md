# Figma import format (`@luci-dev/format/figma`)

Luci imports Figma frames without contacting Figma itself: the user's coding agent reads frame structure and variable bindings via Figma's `use_figma` MCP tool and hands the structured JSON payload to Luci's `import_design` tool.

## Design rules written into `.luci/design/`

Every imported frame produces standard Luci capture files (`DESIGN.md` format) saved with `method: imported` and `origin: figma` (rule files converted from Figma by "Keep as a manual rule" or a swap can also say `origin: manual`):

- `figma-com.component.<name>.design.md` (`scope: component`)
- `figma-com.section.<frame-name>.design.md` (`scope: section`)
- `figma-com.system.{typography,color,spacing}.design.md` (`scope: system`)

Imported files with `origin: figma` or `origin: manual` (rules converted from Figma by "Keep as a manual rule" or a swap) do not require a `selector` on a component or section file; until matched to a built component, On spec treats an unmatched Figma rule as **Waiting for a build** (`No rule`, never `Drift`). Layer copy (`characters`) is never included in the schema or written to files.

## Identity & mappings in `.luci/figma/`

Figma IDs and keys stay out of the readable Markdown files and live in JSON files under `.luci/figma/`:

- `.luci/figma/layers.json`: component keys (`component:<key>`) for published library instances, or file-scoped node IDs (`node:<fileKey>:<id>`) for local components and frames, along with label history, confirmed code bindings, and local overrides.
- `.luci/figma/tokens.json`: variable IDs (`var:<fileKey>:<VariableID>`) for local variables or `varkey:<key>` for library variables, alias targets, and confirmed code CSS tokens.
- `.luci/figma/imports/<fileKey>-<frameNodeId>.json`: last accepted normalized snapshot used for re-import diffs.

Pending questions and unreviewed re-import diffs sit in git-ignored `.luci/local/figma-questions.json` and `.luci/local/figma-pending.json`.
