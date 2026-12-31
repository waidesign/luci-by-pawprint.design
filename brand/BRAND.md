# Luci brand guide (for people and coding agents)

Read this file, then `DESIGN.md` (component and token rules), then `CLAUDE-CODE-GUIDE.md` (how to build with the kit), before building any Luci interface, page or message. It is the single source for Luci's look, motion and voice. Files referred to are in this kit.

## 1. Who Luci is

Luci is the product and its mascot: a short-haired ginger tabby, based on a real cat. His full name, Lucifer, is lettered on his lime collar.

Personality, in order of importance:

1. **Calm.** Still by default. Half-closed eyes. Slow motion.
2. **A little fierce.** Maine Coon brow and tufted ears. He looks like he means it.
3. **Humble.** Reports what happened. No bragging, no praise.
4. **Independent.** Does not obey blindly. If a request looks wrong, he says so.
5. **Not an attention seeker.** No pop-ups, nudges, streaks or badges asking for attention.
6. **Understands everything that matters.** Ignores noise, notices every pixel, state and gap.

## 2. Voice and microcopy

Rules:

- Short sentences. Facts before feelings.
- No exclamation marks, no emoji, no confetti, no "oops", "yay" or "buddy".
- Numbers over adjectives: "6 of 6 applied", not "everything went great".
- Show Luci only when something needs the user.

| Moment | Not Luci | Luci |
| --- | --- | --- |
| First run | Hi friend! I'm Luci, your new buddy! | Luci is ready. Pick something. |
| Success | Yay, you did it! All done! | Done. 6 of 6 applied. |
| Empty | Aww, it's lonely in here! | Nothing captured yet. |
| Loading | Hang tight, working my magic! | Waiting for your agent. |
| Error | Oopsie, something went wrong! | That is an image. Pick the card around it. |
| Pushback | Sure, whatever you say! | That selector no longer matches. Pick it again. |
| Warning | Uh oh, we missed something! | Hover state not detected. Hover the button, then capture again. |

### Words

Use these exact terms across the toolbar, CLI, MCP output, desktop app and docs. Always pair every number with a word.

| Term or phrase | Meaning and where it appears |
| --- | --- |
| `On spec` | Matches your rules (never "approved"). Clean pill: `12/12 on spec` (`<X>/<Y> on spec`). |
| `Drift` | Measured mismatch against a saved rule. |
| `No rule` | Element has no saved rule yet (`Add a rule?`). |
| `Excused` | Known drift accepted with a required short reason. |
| `Nothing changed.` | Clean no-op result in CLI commands (`luci toolbar remove`, `luci doctor`). |
| `Asked for` | Changes the user asked the agent to make (`Asked for (N)`). Nested descendants: `<N> elements inside changed too.` (singular: `1 element inside changed too.`). |
| `Moved along` | Explained knock-on shifts, resizes, or inherited / `currentColor` / `var()` changes from an `Asked for` change (`Moved along (N)`): `Moved because <Name> changed (8px down).` / `(8px up)` / `(8px left)` / `(8px right)` / `(8px down, 4px right)`, `Resized because <Name> changed.`, `Changed because <Name> changed.`. |
| `Side effect` | Change outside `Asked for` traced to an agent-edited file (`Side effects (N)`). Shared-component reasons: `This changed because <Component> is used in other places too.` (or `This changed because <Component> is used in <N> places.`). Leaked-rule reason: `This is in <file>, which your agent didn't edit.`. Nested descendants: `<N> elements inside changed too.` (singular: `1 element inside changed too.`). |
| `Changes` | Text-only tab label for the change list (no number). |
| `Changes not checked` | Pill part when changes could not be verified. The panel says which case (`Changes not checked: a shared file was edited (<file>)`, `Changes not checked: the page reloaded.`, `Changes not checked: side effects work with Vite apps for now.`, `Changes not checked: Luci couldn't check your project's files.`, `Changes not checked: Luci didn't get your agent's edit list.`, `<N> changes not checked. <file> was changed outside your agent.`, `<N> changes not checked. Luci couldn't tell which file they came from.` (singular: `1 change not checked. <file> was changed outside your agent.`, `1 change not checked. Luci couldn't tell which file it came from.`), and the panel prompt `Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for.` + `Edit tracking works with Claude Code. Run luci init to turn it on.`). |
| `Partly checked` | Shown in the pill when the element cap is reached (superseded by `Changes not checked` if both apply). Panel line: `Checked <N> of <M> elements (<reason>).` (`the rest are below the fold`, `the page is too large`). |
| `Only the changes you asked for.` | Clean summary when every visible change is `Asked for` or `Moved along`. |
| `No visible change on this page.` | Shown when no visible page changes occurred. |
| `Can't find <Name> on this page.` | Shown when the annotated element is missing from the page. |
| `Show on page` | Row action to highlight and scroll to the changed element (accessible label: `Show <Name> on page`). |
| `Show all on page` | Group action in the `Changes` panel that outlines every element in the group (accessible label: `Show all <Component> on page`). |
| `Sidebar` | Section name for an `aside` element. |
| `See more (N)` / `See less` | Expand or collapse extra elements inside a grouped component row in the `Changes` panel (`N` = hidden rows). |
| `Changed differently from the other N <Component>s.` | Note under a grouped component's header when another group of the same component has a different change. |
| `Blink before/after` / `Showing before · After` | Row peek action and active peek label (accessible label: `Peek before and after for <Name>`). |
| `Keep changes` | Header action in the `Changes` tab to clear the current change summary. |
| `Push back` | One-click revert action on `Side effect` rows only, with no tooltip (accessible label: `Push back side effect on <Name>`). States: `Sending…`, `Sent to your agent`, `Copied. Paste it to your agent.`, `Couldn't send or copy. Select the text below and copy it.`. |
| `Side effect check` | Dev Settings toggle, with description `Watches for changes outside the files your agent edited.`. |
| `Waiting for you` / `Luci isn't running` | Pending-state label / disconnected `luci serve` status. |
| `Changes not checked: the page reloaded during your agent's turn.` | `Changes` panel line. `Changes not checked: the page reloaded.` stays too (Lucas, 15 Dec). |
| `Changes not checked: the window size changed during your agent's turn.` | `Changes` panel line. |
| `Your agent stopped mid-turn. Luci checks after your next turn, or press Keep changes.` | `Changes` panel line. |
| `Preview: ` | In front of any `Changes` panel headline while the agent still works, lower case after it except names: `Preview: only the changes you asked for.` |
| `Your agent is still working. Final results show when it finishes.` | `Changes` panel line, first under a `Preview: ` headline, or alone when there is no headline. |
| `Changes not checked: your agent edited <file>, but the page didn't update.` | `Changes` panel line. |
| `<N> changes not checked. <file> was changed by a command, so Luci couldn't check it.` | `Changes` panel heading (singular: `1 change not checked. <file> was changed by a command, so Luci couldn't check it.`). |
| `Luci can't check this style change from <file> yet.` | `Changes` row reason. Group heading: `<N> changes not checked. Luci can't check these style changes from <file> yet.` (singular: `1 change not checked. Luci can't check this style change from <file> yet.`). |
| `What changed on this page (N)` | `Changes` panel section heading. |
| `Changed differently from the other <Component>.` | Singular of `Changed differently from the other N <Component>s.`. |
| `Rule added` / `Undo` | Rule added bar in a component card (section 8). |
| `Add a new rule` | Action in the Rule removed bar (section 8). |
| `Re-check` / `Checking` / `Checked` | On spec panel: the Re-check button's name, while checking and just after. Tooltips: `Re-run On spec checks right now`, `Checking…`, `Checked just now`. |
| `More` | Toolbar menu for the tools that don't fit in the bar. |
| `Blink` | The toolbar's Blink button: its name and tooltip. Screen readers also hear the count, as in `Blink (3)`. |
| `Checking…` | Result pill, while Luci checks after your agent's turn or `Re-check`. |
| `Open` | Result pill button that opens the Blink panel. |
| `Dismiss` | Result pill close button: its name and tooltip. |
| `Hide pins on page` / `Show pins on page` | On spec panel: the pins toggle's name and tooltip. |
| `Copy report` / `Copied` | On spec panel: the copy button's name and tooltip. |
| `Close On spec` / `Close On spec panel` | On spec panel: the close button's name and tooltip. |
| `Checking components…` | On spec panel summary while checking. |
| `<summary> · Checked just now · Role: <role>` | On spec panel summary just after a check. |
| `No components checked yet. Save a component rule in Capture or edit a ruled component.` | On spec panel summary when no component is checked. |
| `Widths: <widths>` | On spec panel summary: the widths checked. |
| `Checked as <variant>` / `Checked at <widths>` | Lines in a component card. |
| `Excuse` / `Save excuse` | Drift card action and its confirm button. Field: `Reason (required)`, placeholder `Why is this difference intentional?`. |
| `Send back` | Drift card action. Field: `Note for your agent (optional)`. |
| `Rule removed` / `Dismiss` | Rule removed bar (section 8) and its close button. `Rule removed` is also a Figma decision label. |
| `Open Figma questions` / `Change match` | No rule card actions when a Figma layer waits for a match. |
| `Inspect where this saved rule came from and its decision history` | Tooltip on `Why this rule?`. |
| `Delete this rule file and its history entry` | Tooltip on `Remove rule`. |
| `Capture this component right now as a saved rule in .luci/design/` | Tooltip on `Add a rule?` and `Add a new rule`. |
| `Save role and continue` | Button in the one-time role prompt. |
| `Custom selector or token name` / `Save answer` | Figma tab question: the custom answer field's placeholder and its button. |
| `Accept all` | Figma tab re-import diff action. |
| `Accepted`, `Rejected`, `Local override kept`, `Figma value used`, `Matched again`, `Rule removed`, `Kept as manual rule`, `Restored`, `Kept removed` | Figma tab: decision labels on re-import diff rows. |
| `Imported rules (N)` | Figma tab section heading. |
| `Needs a match` / `Waiting for a build` / `Imported from Figma` | Figma chips, icon plus word (section 9). |
| `<N> frames · <N> layers · <N> tokens` | Figma tab count line (singular: `1 frame`, `1 layer`, `1 token`). |
| `Tokens changed`, `Components changed`, `Renamed`, `Back in Figma`, `Removed in Luci`, `Needs a match`, `New in Figma`, `Code component moved`, `Local overrides` | Figma tab: re-import diff group names. |
| `No Figma imports yet. Ask your agent to import a frame using get_figma_import_script and import_design.` | Figma tab empty state. It keeps the tool names (Lucas, 15 Dec). |
| `Not built yet` / `Don't check this layer` | Answers to a Figma layer question. |

## 3. Colour

Exact values are in `luci-colors.css` (CSS variables) and `luci-colors.json`.

| Role | Token | Value | Use |
| --- | --- | --- | --- |
| Surface | `--luci-surface` / muzzle-50 | #F5EFEA | Default page and panel background |
| Raised surface | muzzle-0 | #FDF9F6 | Cards on the surface |
| Ink | `--luci-ink` / muzzle-900 | #2B2B2B | Text, outlines, dark toolbar |
| Secondary text | muzzle-600 | #656360 | Captions, hints (darker steps also fine) |
| Border | muzzle-200 | #DBD4CF | Card borders, dividers |
| Primary | `--luci-primary` / ginger-500 | #EC862B | Primary buttons, brand fills |
| On primary | `--luci-on-primary` | #2B2B2B | Text on ginger-500 (never white) |
| Link | `--luci-link` / ginger-700 | #AD4F1A | Links and ginger text on light surfaces |
| Active tool | ginger-400 | #F6A24F | Selected state in the dark toolbar |
| Accent | `--luci-accent` / collar-lime-500 | #B4D43C | Counts, the basket badge and the On spec badge, small doses only |
| Success | success-700 on success-100 | #3F7932 / #DFF3D5 | |
| Warning | warning-700 on warning-100 | #975F03 / #FEEDC9 | |
| Danger | danger-700 on danger-50; danger-300 (dark text); muzzle-0 on danger-700 (confirm) | #C5372F / #FEEEEA / #FF8F85 | Danger text uses danger-700 (light) and danger-300 (dark); destructive confirm buttons use danger-700 fill with white (`muzzle-0`) text |
| Info | info-700 on info-100 | #1E767F / #D9F0F3 | |

Contrast rules (WCAG AA, 4.5:1 for body text):

- Never white text on ginger-400, 500 or 600.
- Never ginger-500 or ginger-600 text on Muzzle White; use ginger-700 or darker.
- Dark mode: Muzzle White text on Charcoal, ginger-400 for accents.

## 4. Type, shape and line

| Item | Value |
| --- | --- |
| Display font | Fredoka 600 (headings, empty-state titles) |
| Body font | Inter 400 / 500 / 600 |
| Code font | JetBrains Mono 500, or the system monospace |
| Card radius | 24 px; inner panels 16 px; buttons and pills fully round |
| Borders | Subtle neutral only: 1 px `rgba(43,43,43,0.12)` or #DBD4CF. No coloured or Charcoal borders on components (see `DESIGN.md` section 4) |
| Outline style | Mascot and logo art only: one Charcoal line, round caps and joins, flat fills. UI components do not copy it |
| Touch targets | At least 44 px |

## 5. Mascot: which file for which moment

Use one mascot per screen, at 96 px or larger (avatar and icons excepted). Animated versions: `animated/luci-<name>-animated.svg` as an image, or the layered SVG inline with `luci-animations.css`.

| Moment in the product | Pose | Static file | Animated file |
| --- | --- | --- | --- |
| Default, docs headers | Sitting tall | `mascot/luci-sit.svg` | `luci-sit-animated.svg` |
| First run, greeting | Slow blink | `mascot/luci-slowblink.svg` | `luci-hello-animated.svg` |
| Menu button, avatar | Head | `mascot/luci-head.svg` | `luci-head-animated.svg` |
| Empty states, devtool Feedback idle | Watching | `mascot/luci-peek.svg` | `luci-peek-animated.svg` |
| Spacing and ruler tool | Measuring | `mascot/luci-measure.svg` | `luci-measure-animated.svg` |
| Capture basket, saved captures | In the box | `mascot/luci-box.svg` | `luci-box-animated.svg` |
| Loading, waiting for the agent | Asleep | `mascot/luci-sleep.svg` | `luci-sleep-animated.svg` |
| Success, all items done | Content | `mascot/luci-content.svg` | `luci-content-animated.svg` |
| Errors, blocked actions | Annoyed | `mascot/luci-annoyed.svg` | `luci-annoyed-animated.svg` |
| Paused, do not disturb, 404 | Turned away | `mascot/luci-turned.svg` | `luci-turned-animated.svg` |

Each tool has its own pose, shown in the tool's hint panel:

| Tool | Pose | Static file | Animated file |
| --- | --- | --- | --- |
| Component (pick a button, card, link or field) | Pressing | `mascot/luci-press.svg` | `luci-press-animated.svg` |
| Text | Reading | `mascot/luci-read.svg` | `luci-read-animated.svg` |
| Colour (element or pixel) | Swatch | `mascot/luci-swatch.svg` | `luci-swatch-animated.svg` |
| Spacing | Measuring | `mascot/luci-measure.svg` | `luci-measure-animated.svg` |
| Design check | Comparing | `mascot/luci-compare.svg` | `luci-compare-animated.svg` |
| Feedback: annotate | Noting | `mascot/luci-note.svg` | `luci-note-animated.svg` |
| Layout: select and resize | Arranging | `mascot/luci-arrange.svg` | `luci-arrange-animated.svg` |
| Layout: insert | Placing | `mascot/luci-place.svg` | `luci-place-animated.svg` |
| Layout: new page | Sketching | `mascot/luci-sketch.svg` | `luci-sketch-animated.svg` |

Each mode has its own pose, shown in the guide under the bar while nothing in that mode is active:

| Mode | Pose | Static file | Animated file |
| --- | --- | --- | --- |
| Capture (extract design for the agent) | Framing: points into a pick frame around a design card | `mascot/luci-frame.svg` | `luci-frame-animated.svg` |
| Team Feedback (notes from the team) | Listening: head tilted to two notes from teammates | `mascot/luci-listen.svg` | `luci-listen-animated.svg` |

The name on the collar (`luci-name`) is too small to read below about 200 px; leave it out of the art at smaller sizes.

Small faces for toasts and inline messages (48 px): `mascot/luci-face-<calm|focused|unimpressed|slowblink|alert|annoyed|asleep>.svg`.

| Toast | Face |
| --- | --- |
| Success | slowblink |
| Warning | focused |
| Error | annoyed |
| Info | calm |

Mascot rules:

- Never make him grin, wave, jump, wink at the user or celebrate with confetti.
- Never recolour, stretch or dress him, or place him on ginger-400 to 600.
- Keep the brow, half-closed eyes, lime collar and forehead M in every full-body pose.

## 6. Motion

- Default is stillness. Motion is breathing, blinking, an ear flick or the tail.
- Most loops run 4 to 7 seconds. Only the error loop is fast (0.9 s).
- Animate transform and opacity only. Pivots and layer names are listed in `README.md`.
- Respect `prefers-reduced-motion: reduce`: everything stops (already in `luci-animations.css`).
- UI transitions: 150 to 200 ms, ease-out. No bounce or spring overshoot.

## 7. Logo

| Need | File |
| --- | --- |
| Site header, docs | `logo/luci-logo-horizontal.svg` (dark backgrounds: `-dark`) |
| Square spaces | `logo/luci-logo-stacked.svg` |
| Text only | `logo/luci-wordmark.svg` |
| App icon | `logo/luci-mark-tile.svg` |
| 16 to 48 px, favicon | `logo/luci-mark-tile.svg` (the app icon at every size) |
| Favicon set | everything in `favicon/` plus `favicon/head-snippet.html` |

Rules: clear space equal to the height of the u; horizontal logo at least 96 px wide; wordmark only in Charcoal or Muzzle White, never ginger; the dot on the i is always Collar Lime.

## 8. UI patterns already designed

- **On-page toolbar:** Charcoal pill; Luci's head in a Ginger 500 circle as the menu button; tool buttons are 48 px round with 22 px line icons in Muzzle White; the active tool gets a ginger-400 fill with Charcoal icon; the basket is a Collar Lime pill with Charcoal text ("Basket 3").
- **Toast:** status background colour, no border, 16 px radius, float shadow, 48 px mascot face on the left, bold status-700 title, one Charcoal line of detail.
- **Empty state:** centred mascot (Watching), Fredoka title, one line of Inter, one primary pill button (Ginger 500, Charcoal text, no border).
- **Blink button and result pill:** The approved Lucide `paw-print` icon (`IconOnSpec`) is a toolbar button, just before Close. A Ginger 500 count badge with a Charcoal number shows how many things need the person; while the panel is open, the badge is Charcoal with a Muzzle White number. A small ginger dot shows while Luci checks. The result pill belongs to the toolbar: above it and centred, below it at the top edge, aligned at a side edge, and it moves with the toolbar. It stays until **Open** or **×**, never on a timer. When a component earns On spec, the paw settles smoothly over 200 ms ease-out (disabled completely under `prefers-reduced-motion: reduce`). The button opens the Blink panel from any mode.
- **On spec list, drift & rule history:** Icon plus word everywhere, never colour alone ("On spec", "Drift", "No rule", "Excused"; never "approved" — use "Matches your rules"). Calm surfaces without red or alarms for drift: `On spec` uses `paw-print` on a Collar Lime fill with a Charcoal icon and word, `Drift` uses neutral warning tint with exact value vs. rule text and one-click "Why this rule?", `No rule` uses muted grey with "Add a rule?", `Excused` uses calm neutral tint with the required reason. Challenge prompts ("This rule has been challenged N times. Review it?") sit quietly inside the panel and rule history, with "Update rule" or "Keep as is (reviewed)". Optional on-page hover badge is off by default and uses the same calm chip (icon + word). Local role selection asks once inline (roles only, never personal names).
- **Component cards:** one bold title line, Name | "page text" (the name alone when there is no page text), the badges in a left-aligned row under it, a divider, the content, any open box, a divider, then the buttons in right-aligned rows at the bottom. In the pin popover, Close sits top-right, level with the first title line.
- Badges rely on their icon and word, not the fill colour, to carry their meaning.
- **Point at it (Figma):** Reuses the toolbar's own element picker (`IconSelect`, no new icon) when answering a layer question or changing a match. Banner: "Hover and click the matching element. Press ↑ to select the element around it. Esc cancels." Hovering shows the highlight and hover label; clicking selects the element and opens the Selected card with ↑ Wider / ↓ Narrower (and ↑ / ↓ keys). Both the hover label and Selected card show a plain-text Figma hint line below the built size (`Figma · <layer name>  W × H`, listing each distinct size for a repeated group; plain text, no colour). Saving requires pressing **Use this element** or Enter; Esc cancels.
- **Destructive actions (Remove, Delete):** The default trigger text button ("Remove rule", "Delete", "Clear") uses the danger text colour (`danger-700` `#C5372F` in light theme; `danger-300` `#FF8F85` in dark theme). Confirmation sits in a nested card inside the row's card using a neutral surface fill (`surface-sunken` in light theme, `surface` in dark theme, with no border). For removing a rule, confirmation text stays "Remove this rule? Luci stops checking `<name>` against it." The confirm button uses `danger-700` fill (`#C5372F`) with white (`muzzle-0`, `#FDF9F6`) text in every theme and the label "Remove" (or "Delete"); **Cancel** stays unchanged.
- **Tabs and section headings:** Panel tabs (such as "On spec" and "Figma") and panel section headings (such as "Imported rules", "Re-import diff", "Question waiting for you", and diff group headings) are text only without leading icons. The selected panel tab is a solid ink pill with surface text; the other tabs are surface-raised pills with a subtle line and ink-secondary text.
- **Rule added bar:** `Rule added` on the left and **Undo** on the card's right edge, no dot. Shown for about 10 seconds right after adding a rule with **Add a rule?**; clicking **Undo** removes the new rule file and its history entry.
- **Rule removed bar:** a pale red bar (`danger-bg`) with a red icon and `Rule removed` on the left; on the right **Add a new rule** (`ink`), then a red **Undo** (`danger`), then the close button; no dot and no timer. While it shows, the card does not show its own **Add a rule?**. The one place a non-destructive action uses red (Lucas, 11 Dec).
- **Rule chooser (Figma):** Inline box inside a rule row asking "Match to which Figma rule?", listing each Figma rule by its display name with un-preselected radio choices in existing raised-surface controls, a primary **Point at it** button, and a **Cancel** button.
- **Urgent-first status pill (On spec, Figma and Changes):** Shows only what needs the user, at most two parts joined by ` · `, with a word next to every number. Clean state: `12/12 on spec · Only the changes you asked for.`, or `12/12 on spec` when Luci hasn't checked an agent's changes. Priority order (most urgent first): (1) `<N> need you`, (2) `1 side effect` / `<N> side effects`, (3) `Changes not checked`, else `Partly checked` (`Changes not checked` always overrides `Partly checked`; never show both), (4) `1 Figma question` / `<N> Figma questions`, then `1 Figma change` / `<N> Figma changes` (same rank, questions before changes; two-part limit still applies), (5) `<X>/<Y> on spec`. When more than two parts apply, show the first two and append ` · +<K> more` (never a bare number). The pill stays Charcoal (`--luci-color-bar`) with Muzzle White (`--luci-color-bar-ink`) text, never red; it uses `IconWarning` (`triangle-alert`) when side effects > 0 and `IconOnSpec` (`paw-print`) otherwise, with `aria-live="polite"` reading the pill text.
- **Changes tab, rows, Show on page and peek:** Text-only tab label `Changes` (no number, no icon) with header action `Keep changes`. Panel states use the exact approved wording in the Words list. Bucket sections appear in order with text-only headings: `Side effects (N)` (neutral rows, the same as `Asked for (N)`; only the `IconWarning` icon marks them, never red; children and descendants affected by an ancestor's side effect appear inside that row as `<N> elements inside changed too.`, never as separate rows), `Asked for (N)`, and `Moved along (N)`, plus any unattributed/not-checked items with `Show on page` when applicable. Status icons go on the rows: each row in `Side effects (N)` shows `IconWarning`, in `Asked for (N)` shows `IconSuccess`, and in `Moved along (N)` shows `IconInfo`. Each row offers `Show on page` (`Show <Name> on page`) and `Blink before/after` (`Peek before and after for <Name>`, toggling an inline before/after peek labelled `Showing before · After`; pulse animation disabled under `prefers-reduced-motion: reduce`). Only `Side effect` rows offer one-click `Push back` (no tooltip; `Push back side effect on <Name>`), transitioning from `Sending…` to `Sent to your agent`, `Copied. Paste it to your agent.`, or `Couldn't send or copy. Select the text below and copy it.`.

## 9. Approved icons

Approved Lucide icons live in `brand/luci-icons.json` and sync to `packages/ui/src/icons.ts` via `pnpm brand:sync`. Status icons (On spec and Figma import states) always appear with a word. Toolbar buttons may be icon-only with a tooltip and an accessible name. Notably:

- `paw-print` (`on-spec` / `IconOnSpec`): On spec status ("Matches your rules") on the toolbar's Blink button, in the result pill, On spec list, and optional hover badge.
- `import` (`import` / `IconImport`): "Imported from Figma" label on imported rules and On spec history.
- `file-diff` (`figma-diff` / `IconFigmaDiff`): Figma panel header and re-import diff groups ("Figma re-import: N to review").
- `tag` (`renamed` / `IconRenamed`): Renamed components or tokens between Figma and code.
- `link-2-off` (`needs-match` / `IconNeedsMatch`): Orphaned or unmatched Figma layers and tokens ("Needs a match").
- `pin` (`local-override` / `IconLocalOverride`): Labelled local overrides kept over Figma values ("Local override").
- `circle-dashed` (`waiting-build` / `IconWaitingBuild`): Figma layers deferred until code exists ("Waiting for a build").
- `circle-question-mark` (`figma-question` / `IconFigmaQuestion`): Matching questions waiting for a human answer ("Question waiting for you").
- Reused approved icons for Figma flows: `circle-check` (`success` / `IconSuccess`) for accept, `undo-2` (`undo` / `IconUndo`) for reject, and `plus` (`add` / `IconAdd`) for "New in Figma".
