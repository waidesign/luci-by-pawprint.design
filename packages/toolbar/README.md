# Luci dev toolbar

Luci inside your own app while you develop it: leave notes on the running app for your coding agent (Feedback), or capture components, text, colors and spacing (Capture). Notes and saved captures go into the project's `.luci/` folder, where the agent reads them through `luci-mcp`.

## Set up

```bash
npm install -g @luci-dev/cli
luci init
luci serve
```

1. Install Luci globally once: `npm install -g @luci-dev/cli` (requires Node 18 or later).
2. In your app's folder: `luci init` (once). It asks **Add Luci's dev toolbar to your app?**; press Enter (or pass `luci init --toolbar`).
3. `luci serve`, then open your app on this machine. The first time, `luci serve` asks in the terminal whether the app's address is yours: type `y`, then reload the page. You allow your app once per address. Luci's button is in the bottom corner.

Missed it, or said no? `luci serve` asks again while the toolbar is not in the app, and `luci toolbar` adds or updates it any time. Or ask your agent to add Luci's dev toolbar: the project's agent files tell it to run `luci toolbar`.

What it adds: a few lines between `luci:toolbar` comments, before `</body>` of the app's root file (Next.js `app/layout` or `pages/_document`, SvelteKit `src/app.html`, an Astro layout, or `index.html` for Vite, Create React App, Angular and plain sites). The loader only runs on `localhost` (Next.js: in development), so a deployed site is unchanged and nothing is installed. `luci toolbar remove` takes it out again; `luci toolbar --dry-run` shows what it would add.

4. Optional: connect your agent to `luci-mcp` (for Claude Code, from the project folder: `claude mcp add luci-mcp -- npx -y @luci-dev/mcp@latest`), so it can read the notes and saved captures itself. Copying the prompt works without it.

**Updating:** the toolbar comes from the Luci you have installed. After updating Luci (`npm install -g @luci-dev/cli@latest`, or nothing with `npx @luci-dev/cli@latest`), run `luci toolbar` if the loader changed, stop `luci serve`, start it again and reload your app.

`luci serve` listens on 127.0.0.1 only. In the browser, only the app addresses you allowed and Luci's extension can connect to it and write. Until you allow your app, its notes stay in the browser; to allow it later, run `luci toolbar allow <address>`. When `luci serve` is not running, the loader shows a small **"Luci isn't running"** badge with **Copy fix for my agent** and **Retry** (which loads the toolbar without reloading the page once `luci serve` starts).

## Feedback

- **Annotate:** click an element, write what should change, choose the intent (fix, change, question, approve) and priority. Hover shows the element and its component (React, Vue or Svelte). Esc stops.
- **Text:** select words on the page (outside Annotate) and press **Add feedback**.
- **Markers:** each note is a numbered marker on the spot you clicked: filled when new, outlined once copied, green with ✓ when you marked it done. Click one to **Mark done** (or **Reopen**), edit it (text, intent and priority) or delete it.
- **Copy prompt:** the notes as one prompt, grouped by page with stable IDs (`P2-A3`) and a request to report every ID. It copies the new notes (**Copy prompt (2 new)**), or every note not done yet when all were copied before (**Copy prompt (all 4)**); **▾** chooses. Paste it to your agent and read its report.
- **You decide what is done:** no agent changes your notes. Luci itself marks only two kinds done, when it sees them fixed: notes from a design check, and Push back notes. After checking the agent's work, mark notes done one by one, or press **Mark all copied as done** in Notes. Over MCP, the agent can only read the notes (`list_feedback`, `get_feedback_prompt`).
- **Watch mode:** ask your agent to "watch for my feedback". It calls `watch_feedback`, which waits until you add notes, gives it only the new ones as one prompt, and is called again for the next batch. Your notes stay New until you copy or mark them.
- **Notes:** every note, page by page, with tabs **Not done · Done · All**. Open a row for its file and line, components and actions; **Clear done** removes the notes you marked done. **Delete all notes** is under ⚙.
- **Pause:** freezes the page's animations, transitions and videos on the current frame.
- **Settings:** marker color, prompt detail (compact: selector and text; standard: + source file and components; detailed: + computed styles), and an optional webhook that receives the prompt and the items when you press **Send to webhook**.

- **After-Edit Blink:** when your agent's edit hot-reloads and changes an element you noted (or one Design Check is watching), it pulses once with a short "Updated" label. **Blink before/after** flips between the old and new look on the live page, and **Jump to** scrolls to a change that is off-screen. With reduced motion, it shows a still outline instead. Turn it off in Dev Settings.
- **Builder (Team Feedback):** in **Notes**, the **Builder** tab takes reviews your team copied from the Chrome extension's Team Feedback tab (paste one or several). It merges duplicate notes, filters by role, places each note on its element (and asks you to pick when the match is not clear), checks notes against your saved design files, and shows the exact text your agent will get, with roles instead of names, before you add them as notes.

With React, Vue 3 or Svelte 4/5 in development mode, each note records the components around the element (`App > Pricing > PlanCard`) and its source file (with the JSX line through source maps in React, the `.svelte` file and line from `__svelte_meta` in Svelte, and the `.vue` SFC file from `__vueParentComponent` in Vue 3). In a production build, notes keep the selector and text.

## In Storybook

`luci toolbar --storybook` adds the toolbar to `.storybook/preview-body.html` (Luci finds it on its own in a repo with Storybook and no app). Notes and design checks are kept per story (`/iframe.html?id=<story>`). `luci capture crawl <storybook-url> --storybook` captures every story.

## On a phone

Open your app on a phone (or a narrow window, under 640 px) and the toolbar adapts:

- The bar spans the screen in two rows: Luci, the mode switch and Close on top, the mode's tools below. Cards open above it, never under it.
- A finger has no hover, so picking takes two taps: the first outlines and names the element, the second (on the same element) acts on it. In Annotate, the card above the bar also offers **Add note** and **Parent**. The page still scrolls while you pick.
- A note opens as a sheet just above the bar. Intent and priority are one tap each.
- Tooltips show for keyboard focus only.

## Modes

The switch first in the bar, **Feedback · Layout · Capture**, is in the same place in every mode. The bar sits at the bottom of the window, in the corner of Luci's button (right, or left with **Dock: Left**), and grows out of the button when you open it. While nothing in a mode is active, a card above the bar says what the mode is for and its keys.

## Layout

Try layout changes on the live page, then copy them as one prompt for your agent.

- **Select** an element (**↑ Parent** takes the one around it). Drag any of its 8 handles (sides and corners) to resize it, on the side you drag (the left handle grows it to the left and keeps its right edge where it is, even when the page centers it), or the **⠿** grip above it to move it among its neighbors; a pink line shows where it lands. Orange and green show its margin and padding.
- **Size:** width, height, min and max width and height. These are sizes on screen, border and padding included. Type a number (px) or `none`, `auto`, `50%`, `20rem`.
- **Spacing:** margin and padding for each side, with − and +; 🔗 changes all four sides together.
- **Layout of its children:** display (block, flex, grid, inline…); for flex, direction and wrap; for grid, the number of equal columns; justify, align, row gap and column gap.
- **In its parent** (when the parent is flex or grid): align self, grow, shrink.
- Values snap to the page's spacing scale and show the custom property that has the value (`--space-6`).
- Changes show on the real page at once. A move really reorders in a flex or grid container, and shifts into place in a top-to-bottom stack; when neither is possible, the prompt still says where it goes. **Undo**, **Redo** (Ctrl+Z, Ctrl+Shift+Z) and **Reset** put things back. Luci never moves your app's DOM, so your app keeps working.
- **Insert** adds a new part: **your components** found on the page (from React, Vue or Svelte, most used first: "another PlanCard"), **saved captures** from `.luci/design/` (with `luci serve`), or a **block** (section, heading, text, button, image slot, card, card grid, navigation, footer, form field). Then click where it goes: near an element's top or bottom edge (left or right in a row) puts it before or after; the middle of a section, card or list puts it inside, at the end. With an element selected, **Before**, **After**, **Inside, start** and **Inside, end** place it next to that one. The new part is a dashed placeholder Luci draws (never put into your app's DOM); its neighbors shift to make room, and a top-to-bottom parent grows. Select it to say **what goes in it**, resize it with its handles or the size fields (**Full width** in a top-to-bottom stack), move it with **⠿**, or remove it (**Remove**, or Delete).
- **New page** sketches a page that does not exist yet, on a canvas over your app: type its route, then build it from rows top to bottom. Click a part to **choose what it is** (your component, a saved capture or a block; or leave it an area), say **what goes in it**, **split it in two**, or remove it. Drag a row's bottom handle to change its height (snapped to the page's scale) and the line between two parts to share the width. **+ Row**, **+ Row below**, **Move up**/**down**, **Undo**/**Redo** (Ctrl+Z). **Copy page prompt** gives the agent numbered parts top to bottom; **Add to Feedback notes** keeps the sketch as a note. **Back to the page** (or Esc) closes it.
- **Copy prompt:** every planned change on the page, element by element, with your note, in one prompt to paste to your agent. The page then goes back as it is in your code, and Luci says why: Layout mode only previews, and your code has not changed until your agent edits it. **Add to Feedback notes** keeps the plan as notes instead, to send with other notes in one multi-page prompt.

## Capture

**Capture** shows the capture tools of the browser extension (Component, Text, Color, Spacing, Whole page, Check, Basket). **Save to project** writes a file, or a basket export, into `.luci/design/`; the agent lists them with `list_captures`.

**How it changes by width** (v0.3, after a component or section capture) reads it at 2 or 3 widths from your site's own media queries and adds a **Responsive** table to the file. The dev toolbar loads the page in a hidden frame of each width (your app runs there for a moment; the toolbar itself does not start inside it), so the page must allow being framed by itself, as dev servers do.

**Make it a rule** (v0.3, after a component capture) saves the capture into the project and proposes a rule in `.luci/memory/proposed/`: one line for `.luci/rules.md`, "Build every primary button like `.luci/design/<file>`: ...", with its key values and state changes. To keep it, move the line into `rules.md` (Luci never edits it). The same works from the command line, `luci capture rule <file>`, and for your agent over MCP, `propose_capture_rule`.

**Automatic check** (v0.4): after a check, the dev toolbar checks the built component again whenever the page changes (your agent's edit reloads it), says what changed (`Checked again at 14:02: 1 difference (was 3).`) and keeps checking after a reload of the tab. Each run goes to the project, where your agent reads it with `get_design_checks`, so it can fix, let the page reload, and see whether the component now matches. **Check again when the page changes** switches it.

**DESIGN.md for Google Stitch** (the default **File** since 0.6.0): copy, download and export captures in the open DESIGN.md format (tokens, then prose filled in from measured values); **Save to project** keeps Luci's tables. `luci capture baseline --stitch` writes your project's own DESIGN.md.

**Use my tokens**, **Compare** and **Image** (v0.4): under any capture, **Use my tokens** rewrites it onto your project's own tokens (read from its stylesheets through `luci serve`) or tokens you paste; in the basket, tick two items to **Compare** them; the Colour tool's **Image** estimates a palette from a screenshot. Your project's own typography, colors and spacing are also in `.luci/design/project.system.*.design.md` (the design baseline, `luci capture baseline`).

**Check** (v0.3) compares a component you (or your agent) built with its design file. Choose the design from the project's `.luci/design/` (read through `luci serve`), the basket or a pasted file; click the built component and press **Check against the design**. Luci captures it the same way and lists what matches and each difference. **Add as feedback notes** pins the ticked differences on the built element as Feedback notes (intent fix, each with the design file, part, property, what the design says and what was built), saved in the project with `luci serve` (else in this browser); they go into the page-grouped prompt and `watch_feedback` like any note. **Copy as a prompt** copies them instead.
