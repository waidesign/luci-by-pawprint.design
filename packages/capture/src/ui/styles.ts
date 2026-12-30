/**
 * The toolbar's styles. They live in its shadow root, so the page and the toolbar never affect each
 * other. Built on @luci-dev/ui (tokens, base and components from the brand kit): this file only lays out
 * the toolbar's own parts, with var(--luci-*) values and no colours of its own.
 */
import { UI_CSS } from '@luci-dev/ui';

/** Compact, as the kit gives for the toolbar panel: 32 px buttons, small labels, small body text. Every devtool panel loads it. */
export const COMPACT_CSS = `
.luci-theme { --luci-btn-h: var(--luci-space-32); --luci-btn-font: var(--luci-type-small-size); --luci-btn-line: var(--luci-type-small-line); --luci-btn-pad: var(--luci-space-12);
  font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); }
`;

/** The kit spinner (ButtonSpinner and Loading): the toolbar and the On spec panel both load it. */
const SPINNER_CSS = `
/* Spins with transform only: the browser keeps it moving off the page's main thread, even while Luci reads a heavy page */
.spinner { flex: none; width: var(--luci-space-16); height: var(--luci-space-16); border-radius: 50%; border: 2px solid var(--luci-color-stroke-strong); border-top-color: var(--luci-color-primary);
  animation: luci-spin 0.8s linear infinite; will-change: transform; }
button .spinner { display: inline-block; width: var(--luci-space-12); height: var(--luci-space-12); vertical-align: -2px; }
@keyframes luci-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
`;

export const TOOLBAR_CSS = `
:host { all: initial; }
${UI_CSS}
${COMPACT_CSS}

/* The shell: a column at the window's edge, the toolbar pill first, then cards */
.shell {
  position: fixed;
  top: var(--luci-space-12);
  right: var(--luci-space-12);
  z-index: 2147483647;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--luci-space-8);
  max-width: calc(100vw - var(--luci-space-24));
  max-height: calc(100vh - var(--luci-space-24));
  /* The column itself is see-through: only the pill and the cards take the pointer */
  pointer-events: none;
}
.shell > * { pointer-events: auto; }
.luci-theme[data-dock="left"] .shell { right: auto; left: var(--luci-space-12); align-items: flex-start; }
.luci-theme[data-dock="left"] .bar,
.luci-theme[data-dock="left"] .sub,
.luci-theme[data-dock="left"] .panel { right: auto; left: var(--luci-space-12); }

/* The toolbar pill (the brand kit, On-page toolbar): Charcoal in both themes, float shadow, no stroke */
.bar {
  --luci-color-focus: var(--luci-color-muzzle-50);
  position: fixed;
  top: var(--luci-space-12);
  right: var(--luci-space-12);
  z-index: 2147483647;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--luci-space-4);
  max-width: calc(100vw - var(--luci-space-24));
  padding: var(--luci-space-8);
  border-radius: 32px;
  background: var(--luci-color-bar);
  color: var(--luci-color-bar-ink);
  /* Charcoal in both themes, so always with the inner edge: it stays apart from a dark page */
  box-shadow: var(--luci-elevation-bar);
}
/* Above the cards, so the tools' tooltips are never under a card; the dev toolbar's result pill sits between the two */
.shell > .bar { position: relative; z-index: 2; }
:host([data-v="bottom"]) .shell > .bar { margin-top: var(--luci-pill-room, 0); }
:host([data-v="top"]) .shell > .bar { margin-bottom: var(--luci-pill-room, 0); }
/* In the column the shell is what is placed: the bar's own offsets would move it a second time */
.luci-theme .shell > .bar { inset: auto; }
/*
 * The extension's bar, dragged anywhere (data-h and data-v: the corner it is nearest). Cards open on
 * the side with room: below a bar in the top half, above one in the bottom half, aligned to its side.
 */
.luci-theme .shell[data-v="bottom"] { flex-direction: column-reverse; }
.luci-theme .shell[data-h="left"] { align-items: flex-start; }
.luci-theme .shell[data-h="right"] { align-items: flex-end; }
.luci-theme .shell[data-movable] > .bar { cursor: grab; touch-action: none; }
.luci-theme .shell[data-moving] > .bar, .luci-theme .shell[data-moving] > .bar * { cursor: grabbing; user-select: none; }
.luci-theme .shell[data-v="bottom"] > .bar [data-tip]:not([data-tip-align])::after { top: auto; bottom: calc(100% + var(--luci-space-8)); transform: translate(-50%, var(--luci-space-4)); }
.luci-theme .shell[data-v="bottom"] > .bar [data-tip]:not([data-tip-align]):is(:hover, :focus-visible)::after { transform: translate(-50%, 0); }
.luci-theme .shell[data-v="bottom"] > .bar [data-tip][data-tip-align="left"]::after { top: auto; bottom: calc(100% + var(--luci-space-8)); left: 0; right: auto; transform: translate(0, var(--luci-space-4)); }
.luci-theme .shell[data-v="bottom"] > .bar [data-tip][data-tip-align="left"]:is(:hover, :focus-visible)::after { transform: translate(0, 0); }
.luci-theme .shell[data-v="bottom"] > .bar [data-tip][data-tip-align="right"]::after { top: auto; bottom: calc(100% + var(--luci-space-8)); left: auto; right: 0; transform: translate(0, var(--luci-space-4)); }
.luci-theme .shell[data-v="bottom"] > .bar [data-tip][data-tip-align="right"]:is(:hover, :focus-visible)::after { transform: translate(0, 0); }
.luci-theme .bar button { --luci-btn-h: var(--luci-space-40); color: var(--luci-color-bar-ink); }
.luci-theme .bar .tool, .luci-theme .bar .menu-btn { --luci-btn-h: var(--luci-size-toolbar-button); }
.luci-theme .bar button:hover:not(:disabled) { background: var(--luci-color-bar-hover); }
.luci-theme .bar button:disabled { color: var(--luci-color-muzzle-500); }
.luci-theme .bar button[aria-pressed="true"],
.luci-theme .bar button[aria-pressed="true"]:hover:not(:disabled) { background: var(--luci-color-tool-active); color: var(--luci-color-on-tool-active); }
.luci-theme .bar .btn-primary { background: var(--luci-color-primary); color: var(--luci-color-on-primary); }
.luci-theme .bar .btn-primary:hover:not(:disabled) { background: var(--luci-color-primary-hover); }
/* Disabled on Charcoal: only the icon dims, so it never looks like an "on" state */
.luci-theme .bar .btn-primary:disabled { background: transparent; color: var(--luci-color-muzzle-500); }
.bar-sep { flex: none; width: 1px; height: var(--luci-space-24); margin: 0 var(--luci-space-4); background: var(--luci-color-bar-stroke); }
/* Luci's head: the menu button */
.luci-theme .bar .menu-btn { display: inline-flex; align-items: center; justify-content: center; width: var(--luci-size-toolbar-button); padding: 0; cursor: pointer; }
.luci-theme .bar .menu-btn .luci-avatar { transition: background-color var(--luci-motion-fast); }
.luci-theme .bar .menu-btn:is(:hover, [aria-pressed="true"]) { background: transparent; }
.luci-theme .bar .menu-btn:hover .luci-avatar { background: var(--luci-color-primary-hover); }
.luci-theme .bar .menu-btn[aria-pressed="true"] .luci-avatar { background: var(--luci-color-tool-active); }
/* The basket: a Collar Lime pill with its count */
.luci-theme .bar .basket-pill { display: inline-flex; align-items: center; gap: var(--luci-space-8); padding: 0 var(--luci-space-16) 0 var(--luci-space-12);
  background: var(--luci-color-accent); color: var(--luci-color-on-accent); font-weight: 600; }
.luci-theme .bar .basket-pill:hover:not(:disabled),
.luci-theme .bar .basket-pill[aria-pressed="true"],
.luci-theme .bar .basket-pill[aria-pressed="true"]:hover:not(:disabled),
.luci-theme .bar button.basket-pill[aria-pressed="true"]:hover:not(:disabled) { background: var(--luci-color-collar-lime-300); color: var(--luci-color-on-accent); }
.bar .basket-n { display: none; }
.brand { display: inline-flex; align-items: center; gap: var(--luci-space-8); padding: 0 var(--luci-space-8) 0 0;
  font: var(--luci-type-display-weight) var(--luci-type-heading-size)/1 var(--luci-font-display); color: var(--luci-color-bar-ink); }
/* The dev toolbar's mode switch, on Charcoal */
.bar .seg { background: var(--luci-color-muzzle-800); align-self: center; }
.luci-theme .bar .seg button { color: var(--luci-color-bar-ink); }
.luci-theme .bar .seg button[aria-pressed="true"],
.luci-theme .bar .seg button[aria-pressed="true"]:hover:not(:disabled) { color: var(--luci-color-on-tool-active); }
.modes { margin-right: var(--luci-space-4); }
/* The Blink button: what needs the person as a ginger count, and a small ginger dot while Luci checks */
.blink-tool { position: relative; display: inline-flex; }
.blink-tool .btn-badge { background: var(--luci-color-primary); color: var(--luci-color-on-primary); }
/* On the open (ginger) button the count turns Charcoal, so it stays visible */
.blink-tool [aria-pressed="true"] .btn-badge { background: var(--luci-color-bar); color: var(--luci-color-bar-ink); }
.blink-dot { position: absolute; right: 0; bottom: 0; width: var(--luci-space-8); height: var(--luci-space-8); border-radius: var(--luci-radius-full); background: var(--luci-color-primary); pointer-events: none; }

/* A menu that opens from a bar: Copy prompt's, and More's */
.menu { position: fixed; top: 64px; right: var(--luci-space-12); z-index: 2147483647; display: flex; flex-direction: column; gap: 2px; padding: var(--luci-space-8); min-width: 280px;
  background: var(--luci-color-surface-raised); border-radius: var(--luci-radius-md); box-shadow: var(--luci-elevation); }
.luci-theme[data-dock="left"] .menu { right: auto; left: var(--luci-space-12); }
.luci-theme .menu button { display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 2px; min-height: 48px; padding: var(--luci-space-8) var(--luci-space-12);
  border-radius: var(--luci-radius-sm); text-align: left; white-space: normal; }
/* The bar's short forms, when it is too wide for the window: the connection as its dot, the basket as its icon and count */
.bar[data-size] .conn { width: calc(var(--luci-space-4) * 7); justify-content: center; padding: 0; font-size: 0; }
.bar[data-size] .conn::before { width: var(--luci-space-8); height: var(--luci-space-8); }
.luci-theme .bar[data-size] .basket-pill { gap: var(--luci-space-4); padding: 0 var(--luci-space-12) 0 var(--luci-space-8); }
.bar[data-size] .basket-full { display: none; }
.bar[data-size] .basket-n { display: inline; }
/* Still too wide with every tool it can move in More: as on phones, no separators or gaps, and a narrower mode switch */
.bar[data-size="tight"] { column-gap: 0; }
.bar[data-size="tight"] .bar-sep { display: none; }
.luci-theme .bar[data-size="tight"] .modes button { padding-inline: var(--luci-space-8); }
/* The hint steps aside for the menu, as it does for Copy prompt's */
.luci-theme:has(> .more-menu) .sub { display: none; }
/* More: the moved tools as rows with their icon, name and help text */
.luci-theme .bar .more-btn { --luci-btn-pad: var(--luci-space-12); }
.more-menu { box-sizing: border-box; max-width: calc(100vw - var(--luci-space-24)); overflow-y: auto; overscroll-behavior: contain;
  max-height: calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-space-12)); }
.more-item, .more-item .split { display: flex; }
.luci-theme .more-menu .more-row { flex: 1 1 auto; flex-direction: row; align-items: center; justify-content: flex-start; gap: var(--luci-space-12); }
.more-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.more-menu .btn-badge { position: static; margin-left: auto; }
.luci-theme .more-menu .caret { flex: none; align-items: center; }

/*
 * The dev toolbar is placed by its host: data-h and data-v name the corner it is nearest, --luci-x and
 * --luci-y its distances from that corner's edges (default bottom right, 12 px, by its button; the
 * person can drag it anywhere). Everything opens from the bar, on the side with room: cards just above
 * a bar in the bottom half, just below one in the top half, aligned to its side. A panel takes the
 * hint's place while it is open. --luci-bar-h is the bar's measured height (it can wrap), so a card
 * never opens under it. The extension sets none of this (its bar keeps its own place).
 */
:host([data-h="right"]) :is(.shell, .bar:not(.shell > .bar), .sub:not(.shell > .sub), .panel:not(.shell > .panel), .menu) { left: auto; right: var(--luci-x, var(--luci-space-12)); }
:host([data-h="left"]) :is(.shell, .bar:not(.shell > .bar), .sub:not(.shell > .sub), .panel:not(.shell > .panel), .menu) { right: auto; left: var(--luci-x, var(--luci-space-12)); }
:host([data-h="right"]) .shell { align-items: flex-end; }
:host([data-h="left"]) .shell { align-items: flex-start; }
:host([data-v="bottom"]) :is(.shell, .bar:not(.shell > .bar)) { top: auto; bottom: var(--luci-y, var(--luci-space-12)); }
:host([data-v="bottom"]) .shell { flex-direction: column-reverse; }
:host([data-v="bottom"]) :is(.sub:not(.shell > .sub), .panel:not(.shell > .panel)) { top: auto; bottom: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-8)); }
:host([data-v="bottom"]) .menu { top: auto; bottom: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64))); }
:host([data-v="top"]) :is(.shell, .bar:not(.shell > .bar)) { bottom: auto; top: var(--luci-y, var(--luci-space-12)); }
:host([data-v="top"]) :is(.sub:not(.shell > .sub), .panel:not(.shell > .panel)) { bottom: auto; top: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-8)); }
:host([data-v="top"]) .menu { bottom: auto; top: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64))); }
:host([data-v]) .shell { max-height: calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-space-12)); }
:host([data-v]) .panel:not(.shell > .panel) { max-height: min(72vh, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-space-32))); }
:host([data-v]) .layout-panel:not(.shell > .panel) { max-height: min(80vh, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-space-32))); }
:host([data-v]) .luci-theme:has(> .panel) > .sub:not([role="alert"]) { display: none; }
:host([data-v="bottom"]) :is(.sub, .panel, .menu) { animation: luci-rise var(--luci-motion-base, 200ms) both; }
:host([data-v="top"]) :is(.sub, .panel, .menu) { animation: luci-drop var(--luci-motion-base, 200ms) both; }
@keyframes luci-rise { from { opacity: 0; transform: translateY(var(--luci-space-8)); } }
@keyframes luci-drop { from { opacity: 0; transform: translateY(calc(var(--luci-space-8) * -1)); } }
@media (prefers-reduced-motion: reduce) { :host([data-v]) :is(.sub, .panel, .menu) { animation: none; } }
:host([data-v="bottom"]) .bar [data-tip]:not([data-tip-align])::after { top: auto; bottom: calc(100% + var(--luci-space-8)); transform: translate(-50%, var(--luci-space-4)); }
:host([data-v="bottom"]) .bar [data-tip]:not([data-tip-align]):is(:hover, :focus-visible)::after { transform: translate(-50%, 0); }
:host([data-v="bottom"]) .bar [data-tip][data-tip-align="left"]::after { top: auto; bottom: calc(100% + var(--luci-space-8)); left: 0; right: auto; transform: translate(0, var(--luci-space-4)); }
:host([data-v="bottom"]) .bar [data-tip][data-tip-align="left"]:is(:hover, :focus-visible)::after { transform: translate(0, 0); }
:host([data-v="bottom"]) .bar [data-tip][data-tip-align="right"]::after { top: auto; bottom: calc(100% + var(--luci-space-8)); left: auto; right: 0; transform: translate(0, var(--luci-space-4)); }
:host([data-v="bottom"]) .bar [data-tip][data-tip-align="right"]:is(:hover, :focus-visible)::after { transform: translate(0, 0); }
/* The dev toolbar's bar can be dragged by its own background, a separator or Luci */
:host([data-v]) .bar { cursor: grab; touch-action: none; }
:host([data-v]) .bar button, :host([data-v]) .bar .menu-btn { cursor: pointer; }
:host([data-moving]) .bar, :host([data-moving]) .bar * { cursor: grabbing; user-select: none; }
/* New page's canvas covers the window: its tools and its panel keep clear of the bar */
:host([data-v="bottom"]) .wf { padding-bottom: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-12)); }
:host([data-v="bottom"]) .wf-tools { padding-top: var(--luci-space-12); }
:host([data-v="top"]) .wf-tools { padding-top: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-12)); }
:host([data-v="top"]) .panel[data-part="sketch-panel"]:not(.shell > .panel) { top: auto; bottom: var(--luci-space-12); }

/*
 * Phones and narrow windows (dev toolbar): the bar spans the window's width in two planned rows instead
 * of wrapping wherever it runs out of room. Row 1: Luci, the mode switch, Close. Row 2: the mode's tools,
 * spread evenly at the 44 px touch target. The first separator is the line break. Cards open full width
 * from the bar, above it (or below a bar dragged to the top).
 */
@media (max-width: 639px) {
  :host([data-v]) :is(.shell, .bar:not(.shell > .bar), .sub:not(.shell > .sub), .panel:not(.shell > .panel), .menu) { left: var(--luci-space-8); right: var(--luci-space-8); }
  :host([data-v]) :is(.sub:not(.shell > .sub), .panel:not(.shell > .panel)) { width: auto; }
  :host([data-v]) .shell { align-items: stretch; max-width: none; }
  :host([data-v]) .shell > :is(.sub, .panel) { width: auto; }
  :host([data-v]) .bar { justify-content: space-between; row-gap: var(--luci-space-4); column-gap: 0; padding: var(--luci-space-8); border-radius: var(--luci-radius-xl); max-width: none; }
  :host([data-v]) .bar > * { order: 3; }
  :host([data-v]) .bar > :is(.menu-btn, .modes) { order: 0; }
  :host([data-v]) .bar > [data-action="close"] { order: 1; }
  :host([data-v]) .bar > .modes + .bar-sep { order: 2; flex-basis: 100%; width: 0; height: 0; margin: 0; background: none; }
  :host([data-v]) .bar > .bar-sep:not(.modes + .bar-sep) { display: none; }
  /* The Blink button does not fit row 1: phones keep the corner pill */
  :host([data-v]) .bar > .blink-tool { display: none; }
  :host([data-v]) .bar .modes { flex: 1 1 auto; margin: 0 var(--luci-space-4); }
  :host([data-v]) .bar .modes button { flex: 1 1 0; padding-inline: var(--luci-space-8); }
  :host([data-v]) .luci-theme .bar :is(.tool, .split .caret) { --luci-btn-h: var(--luci-size-touch-target); }
  /* Where notes go, as its dot only (the words stay as its label) */
  :host([data-v]) .bar .conn { width: calc(var(--luci-space-4) * 7); height: var(--luci-size-touch-target); justify-content: center; padding: 0; font-size: 0; }
  :host([data-v]) .bar .conn::before { width: var(--luci-space-8); height: var(--luci-space-8); }
  /* Layout's inspector leaves the top of the page in view, where the selected element can be */
  :host([data-v]) .layout-panel:not(.shell > .panel) { max-height: min(45vh, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-space-32))); }
  /* The basket as its icon and count (its label still says "Basket, n items") */
  :host([data-v]) .luci-theme .bar .basket-pill { gap: var(--luci-space-4); padding: 0 var(--luci-space-12) 0 var(--luci-space-8); }
  :host([data-v]) .bar .basket-full { display: none; }
  :host([data-v]) .bar .basket-n { display: inline; }
}

/* Cards under the pill: the hint while picking, and every panel (radius-xl, float shadow, no stroke) */
.sub, .panel { background: var(--luci-color-surface); border-radius: var(--luci-radius-xl); box-shadow: var(--luci-elevation); }
.sub {
  position: fixed;
  top: calc(var(--luci-space-12) * 7);
  right: var(--luci-space-12);
  z-index: 2147483646;
  width: min(420px, calc(100vw - var(--luci-space-24)));
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-8);
  padding: var(--luci-space-12) var(--luci-space-16);
}
/* In the column, cards drop the stand-alone z-index (flex items honour it even unpositioned) */
.shell > .sub { position: static; z-index: auto; width: min(calc(var(--luci-space-80) * 7), calc(100vw - var(--luci-space-24))); }
.sub p { margin: 0; }
.sub.with-luci { flex-direction: row; align-items: center; gap: var(--luci-space-16); }
/* Luci beside a hint inside a card (Layout: placing, new page) */
.luci-hint { display: flex; align-items: center; gap: var(--luci-space-16); }
.luci-hint > p { margin: 0; min-width: 0; }
.sub .sub-body { display: flex; flex-direction: column; gap: var(--luci-space-8); min-width: 0; }
.keys { color: var(--luci-color-ink-secondary); font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); }
.panel {
  position: fixed;
  right: var(--luci-space-12);
  bottom: var(--luci-space-12);
  z-index: 2147483646;
  width: min(calc(var(--luci-space-80) * 6), calc(100vw - var(--luci-space-24)));
  max-height: min(72vh, 660px);
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-12);
  padding: var(--luci-space-20);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.shell > .panel { position: static; z-index: auto; width: min(calc(var(--luci-space-80) * 7), calc(100vw - var(--luci-space-24))); max-height: none; flex: 0 1 auto; min-height: 0; }
.panel > * { flex-shrink: 0; }
.panel > .items, .panel > .diffs { flex-shrink: 1; }
.panel h2 { margin: 0; font: var(--luci-type-title-weight) var(--luci-type-title-size)/var(--luci-type-title-line) var(--luci-font-display); }
.panel.result-panel { padding: 0; gap: 0; }
.panel-body { display: flex; flex-direction: column; gap: var(--luci-space-12); padding: var(--luci-space-20) var(--luci-space-20) var(--luci-space-16); }

/* The menu: who Luci is, help, then settings */
.menu-head { display: flex; align-items: center; gap: var(--luci-space-16); }
.menu-head > .repo-btn { align-self: flex-start; margin-left: auto; }
.settings-head { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-12); }
.settings-head h2 { margin: 0; }
/* The extension's invitation: the rest of Luci lives in the person's project. A tint, no stroke, no pop-up */
.invite { display: flex; flex-direction: column; align-items: flex-start; gap: var(--luci-space-4); padding: var(--luci-space-12) var(--luci-space-16);
  border-radius: var(--luci-radius-lg); background: var(--luci-color-primary-soft); }
.invite p { margin: 0; }
.invite-title { font: var(--luci-type-display-weight) var(--luci-type-heading-size)/var(--luci-type-heading-line) var(--luci-font-display); color: var(--luci-color-ink); }
.invite-body { color: var(--luci-color-ink); }
.luci-theme .invite-action { margin-top: var(--luci-space-4); }
.brand-stack { display: flex; flex-direction: column; gap: var(--luci-space-4); min-width: 0; }
.brand-title-line { display: flex; align-items: baseline; gap: var(--luci-space-8); flex-wrap: wrap; }
.brand-title { font: var(--luci-type-title-weight) var(--luci-type-title-size)/var(--luci-type-title-line) var(--luci-font-display); color: var(--luci-color-ink); }
.brand-sub { font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); font-weight: var(--luci-type-small-weight); color: var(--luci-color-ink-secondary); }
.brand-desc { margin: 0; color: var(--luci-color-ink-secondary); }
/* The first-run greeting */
.greet { flex-direction: row; align-items: center; gap: var(--luci-space-16); }
.greet .t-title { margin: 0; }
/* The words wrap beside Luci on a narrow window (panels keep their children's size otherwise) */
.greet > .stack { flex-shrink: 1; min-width: 0; }

/* Segmented control */
.seg { display: inline-flex; align-self: flex-start; gap: var(--luci-space-4); padding: var(--luci-space-4); background: var(--luci-color-surface-sunken); border-radius: var(--luci-radius-full); }
.luci-theme .seg button { min-height: var(--luci-space-32); padding: var(--luci-space-4) var(--luci-space-12); }
.seg button::before { inset: calc(var(--luci-space-8) * -1) 0; }

/* Lists: basket items, section files */
.items { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--luci-space-8); overflow: auto; }
.items li { display: grid; grid-template-columns: 1fr auto; gap: var(--luci-space-8); align-items: center; padding: var(--luci-space-12);
  background: var(--luci-color-surface-raised); border: 1px solid var(--luci-color-stroke-subtle); border-radius: var(--luci-radius-lg); }
.files { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--luci-space-4); }
.files li { display: flex; gap: var(--luci-space-8); align-items: center; justify-content: space-between; padding: var(--luci-space-4) var(--luci-space-4) var(--luci-space-4) var(--luci-space-12);
  background: var(--luci-color-surface-raised); border: 1px solid var(--luci-color-stroke-subtle); border-radius: var(--luci-radius-md); }
.files li > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.files code, [data-part="file-view-box"] code { font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.items textarea { grid-column: 1 / -1; min-height: var(--luci-space-40); font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); }
.items input { min-width: 0; }
/* A basket item: what it is, then its name with Export and Remove in one row, then its note */
.items .meta { grid-column: 1; color: var(--luci-color-ink-secondary); font-size: var(--luci-type-small-size); }
.items .meta:not(:has(+ .compare-pick)) { grid-column: 1 / -1; }
.items .compare-pick { grid-column: 2; justify-self: end; gap: var(--luci-space-4); font-size: var(--luci-type-small-size); }
/* Automatic design check (v0.4) */
.check-watch { gap: var(--luci-space-8); font-size: var(--luci-type-small-size); color: var(--luci-color-ink); }
/* Screenshot mode (v0.4): the hint card is where an image is dropped */
.sub.image-drop { outline: 2px dashed var(--luci-color-stroke-subtle); outline-offset: calc(var(--luci-space-8) * -1); }
/* Compare mode (v0.4): What, A, B */
.compare-scroll { max-height: 50vh; overflow: auto; border-radius: var(--luci-radius-md); background: var(--luci-color-surface-sunken); }
.compare { width: 100%; min-width: 100%; table-layout: fixed; border-collapse: collapse; font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); }
.compare th, .compare td { padding: var(--luci-space-4) var(--luci-space-8); text-align: left; vertical-align: top; box-sizing: border-box; }
.compare .col-what, .compare th:first-child, .compare td:first-child { width: 50%; overflow-wrap: break-word; word-break: normal; }
.compare .col-a, .compare .col-b,
.compare th:nth-child(2), .compare td:nth-child(2),
.compare th:nth-child(3), .compare td:nth-child(3) { width: 25%; overflow-wrap: anywhere; word-break: break-word; }
.compare th { position: sticky; top: 0; background: var(--luci-color-surface-sunken); color: var(--luci-color-ink-secondary); font-weight: 600; }
.compare tr + tr td { border-top: 1px solid var(--luci-color-stroke-subtle); }
.items .row { grid-column: 2; flex-wrap: nowrap; }
.stack { display: flex; flex-direction: column; align-items: stretch; gap: var(--luci-space-8); }

/* The file preview: code you can edit and drag taller */
textarea.preview { flex: none; height: calc(var(--luci-space-40) * 7); min-height: calc(var(--luci-space-40) * 3); max-height: 70vh; padding: var(--luci-space-12); white-space: pre; overflow: auto;
  background: var(--luci-color-surface-raised); font: var(--luci-type-code-weight) var(--luci-type-code-size)/var(--luci-type-code-line) var(--luci-font-code); }
textarea[data-part="instructions"] { min-height: var(--luci-space-64); }
pre.preview { margin: 0; max-height: calc(var(--luci-space-80) * 3); overflow: auto; white-space: pre-wrap; }
pre { margin: 0; overflow: auto; padding: var(--luci-space-12); background: var(--luci-color-surface-sunken); border-radius: var(--luci-radius-sm); white-space: pre; min-height: var(--luci-space-80);
  font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); }

.dim { margin: 0; color: var(--luci-color-ink-secondary); font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); font-weight: 400; }
.hint { margin: 0; color: var(--luci-color-ink-secondary); }
/* An error is a status message: tinted fill and the status colour, never colour alone (the words say it) */
.error { margin: 0; padding: var(--luci-space-8) var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-danger-bg); color: var(--luci-color-danger); font-weight: 500; }
.row { display: flex; flex-wrap: wrap; gap: var(--luci-space-8); align-items: center; }
.file { font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); color: var(--luci-color-ink-secondary); word-break: break-all; }
label { display: inline-flex; gap: var(--luci-space-4); align-items: center; color: var(--luci-color-ink-secondary); }

/* Page overlays while picking: drawn over the host page, never part of it */
.pick-layer, .pixel-layer { position: fixed; inset: 0; z-index: 2147483640; cursor: crosshair; background: transparent; touch-action: none; }
/* Picking an element by touch takes taps, not drags: the page still scrolls and zooms under the finger */
.pick-layer { touch-action: pan-x pan-y pinch-zoom; }
.highlight { position: fixed; z-index: 2147483646; pointer-events: none; border: 2px solid var(--luci-color-pick); background: var(--luci-color-pick-fill); border-radius: 2px; }
.highlight.locked { border-width: 2px; border-style: solid; }
.highlight.blocked { border-color: var(--luci-color-pick-blocked); background: var(--luci-color-pick-blocked-fill); }
.pad { position: fixed; z-index: 2147483645; pointer-events: none; border-style: solid; border-color: var(--luci-color-pad-fill); }
.margin { position: fixed; z-index: 2147483645; pointer-events: none; border-style: solid; border-color: var(--luci-color-margin-fill); }
@media (prefers-reduced-motion: no-preference) { .highlight { transition: top 60ms, left 60ms, width 60ms, height 60ms; } }
/* The label and the pixel swatch read like tooltips: Charcoal fill, Muzzle White text */
.label, .swatch { position: fixed; z-index: 2147483647; pointer-events: none; padding: var(--luci-space-4) var(--luci-space-8); border-radius: var(--luci-radius-md);
  background: var(--luci-color-muzzle-900); color: var(--luci-color-muzzle-50); box-shadow: var(--luci-elevation-bar);
  font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); }
.label { max-width: 360px; white-space: pre-wrap; }
.label .reason { display: block; color: var(--luci-color-nose-pink-300); font-family: var(--luci-font-body); }
.swatch { display: flex; gap: var(--luci-space-8); align-items: center; }
.chip { width: var(--luci-space-16); height: var(--luci-space-16); border-radius: 4px; box-shadow: inset 0 0 0 1px var(--luci-color-bar-stroke); }
/* Pixel mode's loupe: the pixels around the pointer, 8 times larger, the picked one framed */
.loupe { position: fixed; z-index: 2147483647; pointer-events: none; width: calc(var(--luci-space-40) * 3); height: calc(var(--luci-space-40) * 3); border-radius: 50%; image-rendering: pixelated;
  background: var(--luci-color-muzzle-900); box-shadow: 0 0 0 3px var(--luci-color-muzzle-50), var(--luci-shadow-float); }

/* State pills */
.states-list { display: flex; flex-wrap: wrap; gap: var(--luci-space-4); }
.state { display: inline-flex; align-items: center; gap: var(--luci-space-4); height: var(--luci-space-24); padding: 0 var(--luci-space-12); border-radius: var(--luci-radius-full);
  background: var(--luci-color-surface-sunken); color: var(--luci-color-ink); font-size: var(--luci-type-small-size); font-weight: 500; }
.state.default { background: var(--luci-color-primary-soft); color: var(--luci-color-link); font-weight: 600; }
.state.missing { background: transparent; color: var(--luci-color-ink-secondary); border: 1px dashed var(--luci-color-stroke-strong); }
.manual-row { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-12); }
.section-copy { display: flex; flex-direction: column; gap: var(--luci-space-4); min-width: 0; flex: 1; }
.manual-actions { display: inline-flex; align-items: center; gap: var(--luci-space-8); flex: none; }

/* Settings and the 2-column export settings */
.settings-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--luci-space-8); }
.field-stack { display: flex; flex-direction: column; align-items: stretch; gap: var(--luci-space-4); color: var(--luci-color-ink); }
.field-label { font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); font-weight: 600; color: var(--luci-color-ink); }
.field-stack .select, .field-stack select { width: 100%; }
.settings-appearance { display: flex; flex-direction: column; gap: var(--luci-space-12); }
/* The words wrap beside the control; the control keeps its place on the right */
.setting-row { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-12); }
.setting-copy { display: flex; flex-direction: column; gap: var(--luci-space-4); flex: 1 1 auto; min-width: 0; }
.setting-row > .seg { flex: none; align-self: center; }
.settings-divider { height: 1px; margin: var(--luci-space-4) 0; border: 0; background: var(--luci-color-stroke-subtle); }
/* Dev Settings (Lucas, 11 and 12 Dec): settings 16 apart, sections 32 apart with a divider line between them, section
 * titles in the heading type, and the Tool preferences content 16 in on both sides under its tabs. Only there: the
 * extension menu and the other settings panels keep their own sizes and spacing (Lucas, 12 Dec) */
.luci-theme .dev-settings { gap: var(--luci-space-16); }
.luci-theme .dev-settings > .settings-section { margin-top: var(--luci-space-16); }
/* The line sits in the middle of the 32 and adds no height to it: its margin takes back its own 1px */
.luci-theme .dev-settings > .section-divider { margin: 0 0 -1px; }
.luci-theme .dev-settings > .section-divider + .settings-section { margin-top: 0; }
.luci-theme .dev-settings .settings-section,
.luci-theme .dev-settings .settings-appearance { gap: var(--luci-space-16); }
.luci-theme .dev-settings .settings-title { font: var(--luci-type-heading-weight) var(--luci-type-heading-size)/var(--luci-type-heading-line) var(--luci-font-body); }
.luci-theme .dev-settings > .tool-settings-body { gap: var(--luci-space-16); padding-inline: var(--luci-space-16); }
.shortcut-list { display: grid; grid-template-columns: auto 1fr; gap: var(--luci-space-8) var(--luci-space-12); align-items: center; padding: var(--luci-space-12);
  border-radius: var(--luci-radius-md); background: var(--luci-color-surface-sunken); font-size: var(--luci-type-small-size); }
.kbd { display: inline-block; min-width: var(--luci-space-24); padding: var(--luci-space-4) var(--luci-space-8); border-radius: var(--luci-radius-sm); background: var(--luci-color-surface-raised); color: var(--luci-color-ink);
  text-align: center; font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); }
/* In dark the Keys block is raised, so its chips take the panel's own colour to stay visible on it (Lucas, 12 Dec) */
.luci-theme[data-theme="dark"] .shortcut-list .kbd { background: var(--luci-color-surface); }
@media (prefers-color-scheme: dark) {
  .luci-theme:not([data-theme="light"]) .shortcut-list .kbd { background: var(--luci-color-surface); }
}

/* Connected project status (v0.4.4) */
.project-card { display: flex; flex-direction: column; gap: var(--luci-space-8); padding: var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-sunken); }
.project-header { display: flex; align-items: flex-start; gap: var(--luci-space-8); }
.status-dot { flex: none; width: var(--luci-space-8); height: var(--luci-space-8); margin-top: var(--luci-space-4); border-radius: 50%; }
.status-dot.online { background: var(--luci-color-success); box-shadow: 0 0 0 2px var(--luci-color-success-bg); }
.status-dot.warning, .status-dot.amber { background: var(--luci-color-warning); box-shadow: 0 0 0 2px var(--luci-color-warning-bg); }
.status-dot.offline { background: var(--luci-color-stroke-strong); }
.project-info { display: flex; flex-direction: column; gap: var(--luci-space-4); min-width: 0; flex: 1; }
.project-name { font-weight: 600; color: var(--luci-color-ink); font-size: var(--luci-type-small-size); }
.project-path { font-size: var(--luci-type-micro-size); line-height: var(--luci-type-micro-line); color: var(--luci-color-ink-secondary); word-break: break-all; }
.project-hint { font-size: var(--luci-type-micro-size); line-height: var(--luci-type-micro-line); color: var(--luci-color-ink-secondary); }
.project-port-row { display: flex; align-items: center; gap: var(--luci-space-8); margin-top: var(--luci-space-4); }
.port-input { flex: 1; min-width: 0; padding: var(--luci-space-4) var(--luci-space-8); border-radius: var(--luci-radius-sm); border: 1px solid var(--luci-color-stroke-subtle); background: var(--luci-color-surface-raised); font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); color: var(--luci-color-ink); }

/* DevTool tabbed settings (v0.4.4) */
.setting-tools-header { display: flex; flex-direction: column; gap: var(--luci-space-8); }
.tool-tabs { display: flex; width: 100%; box-sizing: border-box; }
.tool-tabs button { flex: 1 1 0; text-align: center; justify-content: center; }
.tool-settings-body { display: flex; flex-direction: column; gap: var(--luci-space-12); }
.swatches { display: flex; gap: var(--luci-space-8); flex-wrap: wrap; }
.luci-theme .swatches button { width: calc(var(--luci-space-4) * 7); min-height: calc(var(--luci-space-4) * 7); height: calc(var(--luci-space-4) * 7); padding: 0; border-radius: 50%; border: 0; cursor: pointer; }
.luci-theme .swatches button::before { inset: calc(var(--luci-space-8) * -1); }
.luci-theme .swatches button[aria-pressed="true"] { outline: 2px solid var(--luci-color-focus); outline-offset: 2px; }

/* The selected element and its tips */
.selected-card { display: flex; flex-direction: column; gap: var(--luci-space-12); padding: var(--luci-space-16); border-radius: var(--luci-radius-lg); background: var(--luci-color-surface-raised); border: 1px solid var(--luci-color-stroke-subtle); }
.selected-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--luci-space-8); flex-wrap: wrap; }
.selected-card h2 { margin: 0; font: var(--luci-type-heading-weight) var(--luci-type-heading-size)/var(--luci-type-heading-line) var(--luci-font-body); }
.tip-box { margin: 0; padding: var(--luci-space-8) var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-sunken); color: var(--luci-color-ink-secondary);
  font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); }

/* The file and its actions */
.md-section { display: flex; flex-direction: column; gap: var(--luci-space-12); padding: var(--luci-space-16) var(--luci-space-20) var(--luci-space-20); background: var(--luci-color-surface-sunken); }
.md-head { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); flex-wrap: wrap; }
.md-title { font: var(--luci-type-heading-weight) var(--luci-type-heading-size)/var(--luci-type-heading-line) var(--luci-font-body); color: var(--luci-color-ink); }
.file-row { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); padding: var(--luci-space-8) var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-raised); }
.scope-pill { flex: none; }
.actions { gap: var(--luci-space-8); }
/* Project actions (Save to project, Remove, Make it a rule): no box of its own (Lucas, 15 Dec, Batch 10b) */
.project-actions {
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-8);
}
/* In light the unsave confirm card uses raised so it stands out on the sunken file section (Lucas, 15 Dec, Batch 10b); dark keeps surface */
.luci-theme .project-actions .confirm-card { background: var(--luci-color-surface-raised); }
.luci-theme[data-theme="dark"] .project-actions .confirm-card { background: var(--luci-color-surface); }
@media (prefers-color-scheme: dark) {
  .luci-theme:not([data-theme="light"]) .project-actions .confirm-card { background: var(--luci-color-surface); }
}
.project-actions-row { display: flex; align-items: center; gap: var(--luci-space-8); flex-wrap: wrap; }
.project-actions-meta { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); flex-wrap: wrap; font-size: var(--luci-type-small-size); }

/* Updates section in Settings */
.upd-head { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); }
.upd-card { display: flex; flex-direction: column; gap: var(--luci-space-8); padding: var(--luci-space-12); border-radius: var(--luci-radius-lg); background: var(--luci-color-surface-sunken); }
.upd-card-top { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); flex-wrap: wrap; }
.upd-status-text { font-weight: 600; font-size: var(--luci-type-small-size); color: var(--luci-color-ink); }
.upd-notes { display: flex; flex-direction: column; gap: var(--luci-space-4); padding: var(--luci-space-8) var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-raised); border: 1px solid var(--luci-color-stroke-subtle); font-size: var(--luci-type-small-size); }
.upd-notes-body { margin: 0; font: var(--luci-type-small-weight) var(--luci-type-small-size)/var(--luci-type-small-line) var(--luci-font-body); white-space: pre-wrap; word-break: break-word; color: var(--luci-color-ink); max-height: calc(var(--luci-space-80) * 2); overflow-y: auto; }

/* Design check */
[data-part="check-summary"] { margin: 0; }
.row .rule { order: 1; flex-basis: 100%; max-height: 132px; overflow: auto; padding: var(--luci-space-8) var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-sunken); }
.rule code { font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); white-space: pre-wrap; word-break: break-word; }
.diffs { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--luci-space-4); overflow: auto; min-height: 60px; }
.diffs li { display: flex; flex-direction: column; gap: var(--luci-space-4); padding: var(--luci-space-8) var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-raised); border: 1px solid var(--luci-color-stroke-subtle); }
.diffs li.high { background: var(--luci-color-warning-bg); color: var(--luci-color-ink); border-color: transparent; }
.diffs li.high .dim { color: var(--luci-color-muzzle-700); }
/* In dark the warning fill is see-through: ink-secondary reaches 4.42:1 there, muzzle-200 keeps the line secondary at 4.5:1 or better */
[data-theme="dark"] .diffs li.high .dim { color: var(--luci-color-muzzle-200); }
@media (prefers-color-scheme: dark) {
  .luci-theme:not([data-theme="light"]) .diffs li.high .dim { color: var(--luci-color-muzzle-200); }
}
.diffs label { align-items: flex-start; gap: var(--luci-space-8); color: inherit; }
.diffs input { flex: none; margin: var(--luci-space-4) 0 0; }
.diffs .dim { padding-left: 21px; }

/* Screenshot diff overlay (v0.4.4) */
.diff-section { border-top: 1px solid var(--luci-color-stroke-subtle); padding-top: var(--luci-space-8); }
.diff-controls { display: flex; flex-direction: column; gap: var(--luci-space-8); padding: var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-sunken); }
.diff-slider { width: 100%; accent-color: var(--luci-color-primary); cursor: pointer; }
.diff-overlay { position: fixed; z-index: 2147483644; pointer-events: none; overflow: hidden; box-shadow: 0 0 0 2px var(--luci-color-primary), var(--luci-shadow-float); border-radius: var(--luci-radius-sm); }
.diff-overlay img { width: 100%; height: 100%; object-fit: fill; display: block; }
.diff-split-line { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--luci-color-primary); box-shadow: var(--luci-shadow-float); pointer-events: none; }

/* Loading */
.loading { display: flex; gap: var(--luci-space-12); align-items: center; margin: 0; color: var(--luci-color-ink); }
.loading .steps { color: var(--luci-color-ink-secondary); font-size: var(--luci-type-small-size); }
.loading-sleep { flex-direction: column; gap: var(--luci-space-8); padding: var(--luci-space-16) 0; text-align: center; }
.loading-sleep .stack { align-items: center; }
${SPINNER_CSS}

/* After-Edit Blink (v0.7): calm ~900ms pulse ring and small fading status pill */
.blink-ring {
  position: fixed;
  z-index: 2147483645;
  pointer-events: none;
  box-sizing: border-box;
  border-radius: var(--luci-radius-sm);
  box-shadow: 0 0 0 2px var(--luci-color-primary), 0 0 0 6px color-mix(in srgb, var(--luci-color-primary) 24%, transparent);
  animation: luci-blink-pulse 900ms cubic-bezier(0.2, 0, 0, 1) forwards;
}
@keyframes luci-blink-pulse {
  0% { opacity: 0; transform: scale(0.985); }
  18% { opacity: 1; transform: scale(1); }
  70% { opacity: 0.9; transform: scale(1.008); }
  100% { opacity: 0; transform: scale(1.015); }
}
@media (prefers-reduced-motion: reduce) {
  .blink-ring { animation: luci-blink-fade 900ms ease-out forwards; }
}
@keyframes luci-blink-fade {
  0% { opacity: 0.95; }
  75% { opacity: 0.85; }
  100% { opacity: 0; }
}
/* A kit badge in the bar colours, floating over the page (Lucas, 12 Dec, S-10) */
.blink-pill {
  position: fixed;
  z-index: 2147483646;
  pointer-events: none;
  background: var(--luci-color-bar);
  color: var(--luci-color-bar-ink);
  box-shadow: var(--luci-shadow-float);
}
.blink-pill-dot {
  width: var(--luci-space-8);
  height: var(--luci-space-8);
  border-radius: 50%;
  background: var(--luci-color-primary);
  flex: none;
}
`;

/** Calm On spec UI styles (v0.7): pill, list panel, rule provenance, challenge banner, hover badge. */
export const ON_SPEC_CSS = `
${SPINNER_CSS}
@keyframes luci-paw-settle {
  0% { opacity: 0.45; transform: translateY(-2px) scale(0.92); }
  100% { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes luci-os-spin {
  to { transform: rotate(-360deg); }
}
.os-paw-earned {
  display: inline-flex;
  animation: luci-paw-settle 200ms ease-out both;
}
.os-spin {
  display: inline-flex;
  animation: luci-os-spin 0.8s linear infinite;
}
.luci-theme button.os-btn-done,
.luci-theme button.os-btn-done:hover:not(:disabled) {
  background: var(--luci-color-success-bg);
  color: var(--luci-color-success);
}
@media (prefers-reduced-motion: reduce) {
  .os-paw-earned, .os-spin, .highlight.os-highlight { animation: none; transition: none; }
}
.luci-theme button.os-pill {
  position: fixed;
  bottom: var(--luci-space-12);
  left: var(--luci-space-12);
  z-index: 2147483646;
  display: inline-flex;
  align-items: center;
  gap: var(--luci-space-8);
  min-height: var(--luci-space-40);
  padding: var(--luci-space-8) var(--luci-space-16) var(--luci-space-8) var(--luci-space-12);
  border: 0;
  border-radius: var(--luci-radius-full);
  background: var(--luci-color-bar);
  color: var(--luci-color-bar-ink);
  font: 500 var(--luci-type-small-size)/var(--luci-type-small-line) var(--luci-font-body);
  box-shadow: var(--luci-shadow-edge), var(--luci-shadow-float);
  cursor: pointer;
  transition: background-color var(--luci-motion-fast);
}
.luci-theme button.os-pill[data-side="right"] { left: auto; right: var(--luci-space-12); }
.luci-theme button.os-pill:hover:not(:disabled) { background: var(--luci-color-bar-hover); }
.luci-theme button.os-pill:focus:not(:focus-visible) { outline: none; }
.luci-theme button.os-pill:focus-visible { outline: 2px solid var(--luci-color-focus); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { .luci-theme button.os-pill { transition: none; } }

/*
 * The result pill: beside the dev toolbar, above it (or below a bar at the top), centred on it. A pill
 * wider than the bar lines up with the bar's side instead. The toolbar puts its own place on this host
 * (data-h, data-v, --luci-x, --luci-y, --luci-bar-h, --luci-bar-w), so the two move together.
 */
.os-result-place {
  position: fixed;
  right: var(--luci-x, var(--luci-space-12));
  bottom: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-8));
  z-index: 2147483646;
  display: flex;
  justify-content: center;
  min-width: var(--luci-bar-w, 0);
  pointer-events: none;
}
:host([data-h="left"]) .os-result-place { right: auto; left: var(--luci-x, var(--luci-space-12)); }
:host([data-v="top"]) .os-result-place { bottom: auto; top: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-8)); }
.os-result {
  --luci-color-focus: var(--luci-color-muzzle-50);
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--luci-space-8);
  min-height: var(--luci-space-40);
  box-sizing: border-box;
  padding: var(--luci-space-4) var(--luci-space-4) var(--luci-space-4) var(--luci-space-12);
  border-radius: var(--luci-radius-full);
  background: var(--luci-color-bar);
  color: var(--luci-color-bar-ink);
  font: 500 var(--luci-type-small-size)/var(--luci-type-small-line) var(--luci-font-body);
  white-space: nowrap;
  box-shadow: var(--luci-shadow-edge), var(--luci-shadow-float);
  pointer-events: auto;
}
.os-result > [data-part="result-text"]:last-child { padding-right: var(--luci-space-8); }
.luci-theme .os-result .btn-ghost { color: var(--luci-color-bar-ink); }
.luci-theme .os-result .btn-ghost:hover:not(:disabled) { background: var(--luci-color-bar-hover); }
:host([data-v="bottom"]) .os-result [data-tip]::after { top: auto; bottom: calc(100% + var(--luci-space-8)); }

/* Annotate-style on-page component pins & highlight overlay */
.highlight.os-highlight {
  position: fixed;
  z-index: 2147483644;
  pointer-events: none;
  box-sizing: border-box;
  border: 2px solid var(--luci-color-pick);
  border-radius: var(--luci-radius-sm);
  background: color-mix(in srgb, var(--luci-color-pick) 8%, transparent);
}
.luci-theme button.os-pin {
  position: fixed;
  z-index: 2147483645;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--luci-space-4);
  min-width: calc(var(--luci-space-4) * 7);
  min-height: calc(var(--luci-space-4) * 7);
  padding: var(--luci-space-4) var(--luci-space-8);
  border: 0;
  border-radius: var(--luci-radius-full);
  background: var(--luci-color-bar);
  color: var(--luci-color-bar-ink);
  font: 600 var(--luci-type-micro-size)/1 var(--luci-font-body);
  box-shadow: var(--luci-shadow-edge), var(--luci-shadow-float);
  cursor: pointer;
  transition: transform var(--luci-motion-fast), background-color var(--luci-motion-fast);
}
.luci-theme button.os-pin::before { inset: calc(var(--luci-space-8) * -1); }
/* Pins sit on the app's page, whatever its colour: solid light status fills in both themes (Lucas, 11 Dec); the status colour on the icon, the number in Charcoal (Lucas, 12 Dec, S-10) */
.luci-theme button.os-pin[data-spec-state="on-spec"] { background: var(--luci-color-success-100); color: var(--luci-color-muzzle-900); }
.os-pin[data-spec-state="on-spec"] .icon { color: var(--luci-color-success-700); }
.os-pin[data-spec-state="drift"] .icon { color: var(--luci-color-warning-700); }
.luci-theme button.os-pin[data-spec-state="drift"] { background: var(--luci-color-warning-100); color: var(--luci-color-muzzle-900); }
/* Re-check failed: the Drift look (Lucas, 11 Dec); icon only, so the status colour */
.luci-theme button[data-action="check-now"][data-check-state="failed"] { background: var(--luci-color-warning-100); color: var(--luci-color-warning-700); }
.luci-theme button.os-pin[data-spec-state="excused"] { background: var(--luci-color-surface-raised); color: var(--luci-color-ink); }
.luci-theme button.os-pin[data-spec-state="no-rule"] { background: var(--luci-color-bar); color: var(--luci-color-bar-ink); }
.luci-theme button.os-pin:hover:not(:disabled) { transform: scale(1.06); }
.luci-theme button.os-pin[data-spec-state="on-spec"]:hover:not(:disabled) { background: var(--luci-color-success-100); }
.luci-theme button.os-pin[data-spec-state="drift"]:hover:not(:disabled),
.luci-theme button[data-action="check-now"][data-check-state="failed"]:hover:not(:disabled) { background: var(--luci-color-warning-100); }
.luci-theme button.os-pin[data-selected="true"] { box-shadow: 0 0 0 2px var(--luci-color-focus), var(--luci-shadow-float); }
.luci-theme button.os-pin:focus:not(:focus-visible) { outline: none; }
.luci-theme button.os-pin:focus-visible { outline: 2px solid var(--luci-color-focus); outline-offset: 2px; }
.os-pin-count { font-weight: 700; line-height: 1; }
@media (prefers-reduced-motion: reduce) { .luci-theme button.os-pin { transition: none; } }

/* Single-component popover anchored right beside a clicked pin */
.os-popover {
  position: fixed;
  z-index: 2147483647;
  box-sizing: border-box;
  max-width: calc(100vw - var(--luci-space-24));
  max-height: min(65vh, calc(var(--luci-space-40) * 13));
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-8);
  padding: var(--luci-space-16);
  background: var(--luci-color-surface);
  color: var(--luci-color-ink);
  border: 1px solid var(--luci-color-stroke-subtle);
  border-radius: var(--luci-radius-xl);
  box-shadow: var(--luci-elevation);
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  font-family: var(--luci-font-body);
}
.os-popover > * { min-width: 0; max-width: 100%; }
/* The popover and the panel clip what passes their edges, so card tooltips (popover and list rows) wrap at 240 to stay inside the card (Lucas, 12 Dec) */
.luci-theme :is(.os-popover, .os-row) [data-tip]::after { max-width: calc(var(--luci-space-80) * 3); }
/* On phones the card is narrower than that tooltip needs, so they wrap at 160 (Lucas, 18 Dec) */
@media (max-width: 639px) { .luci-theme :is(.os-popover, .os-row) [data-tip]::after { max-width: calc(var(--luci-space-80) * 2); } }

.os-panel {
  /* Clear of the dev toolbar, with the same sums as its own panels */
  position: fixed;
  bottom: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-panel-gap, var(--luci-space-8)));
  left: var(--luci-space-12);
  z-index: 2147483646;
  box-sizing: border-box;
  width: min(460px, calc(100vw - var(--luci-space-24)));
  max-height: min(72vh, 620px, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-panel-gap, var(--luci-space-8)) - var(--luci-space-24)));
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-12);
  padding: var(--luci-space-20);
  background: var(--luci-color-surface);
  color: var(--luci-color-ink);
  border-radius: var(--luci-radius-xl);
  box-shadow: var(--luci-elevation);
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  font-family: var(--luci-font-body);
}
.os-panel[data-side="right"] { left: auto; right: var(--luci-space-12); }
:host([data-v="top"]) .os-panel { bottom: auto; top: calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-panel-gap, var(--luci-space-8))); }
/* "Checking…" shows beside the toolbar where the panel would open: past it too */
.os-panel[data-past-pill] { --luci-panel-gap: calc(var(--luci-space-40) + var(--luci-space-16)); }
.os-head { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); flex-wrap: nowrap; }
.os-title { display: inline-flex; align-items: center; gap: var(--luci-space-8); margin: 0; white-space: nowrap; font: var(--luci-type-title-weight) var(--luci-type-title-size)/var(--luci-type-title-line) var(--luci-font-display); }
.os-head-actions { display: inline-flex; align-items: center; gap: var(--luci-space-4); flex-wrap: nowrap; flex: none; }
/* Pins toggle (Lucas, 11 Dec): no fill change when on; its icon (scan-eye or eye-off) and aria-pressed say the state */
.luci-theme .os-head-actions button[data-action="toggle-pins"][aria-pressed="true"] { background: var(--luci-color-surface-raised); color: var(--luci-color-ink); }
.luci-theme .os-head-actions button[data-action="toggle-pins"][aria-pressed="true"]:hover:not(:disabled) { background: var(--luci-color-secondary-hover); color: var(--luci-color-ink); }
.os-summary { margin: 0; color: var(--luci-color-ink-secondary); font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); }
.os-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--luci-space-8); }
.os-row {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: var(--luci-space-8);
  padding: var(--luci-space-12);
  background: var(--luci-color-surface-raised);
  border: 1px solid var(--luci-color-stroke-subtle);
  border-radius: var(--luci-radius-lg);
}
/* Card header (Lucas, 15 Dec, Batch 10b-fix): title and description, then the badges in a left-aligned row under them; the popover Close stays top-right on the title row */
.os-row-top { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-4) var(--luci-space-8); flex-wrap: wrap; min-width: 0; }
.os-row-top:has(> [data-action="close-popover"]) { flex-wrap: nowrap; align-items: flex-start; }
/* Popover Close centred on the first title line (Lucas, 15 Dec, Batch 10b-fix2) */
.os-row-top > [data-action="close-popover"] { margin-block: calc((var(--luci-type-small-line) - var(--luci-btn-h)) / 2); }
.os-card-badges { display: flex; align-items: center; justify-content: flex-start; gap: var(--luci-space-4); flex-wrap: wrap; min-width: 0; max-width: 100%; }
.os-comp-meta { min-width: 0; flex: 1 1 140px; }
.os-comp-heading { display: flex; flex-direction: column; gap: var(--luci-space-4); min-width: 0; }
.luci-theme button.os-comp-link {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--luci-space-4);
  min-height: 0;
  padding: var(--luci-space-4);
  margin: calc(var(--luci-space-4) * -1);
  border-radius: var(--luci-radius-sm);
  text-align: left;
  white-space: normal;
  font-weight: 400;
  max-width: 100%;
}
.luci-theme button.os-comp-link::before { display: none; }
.os-comp-name { font-weight: 600; color: var(--luci-color-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
/* On spec card title (Lucas, 15 Dec, Batch 10b-fix2): one line, name | "page text", wrapping between words */
.os-comp-meta .os-comp-name { overflow: visible; text-overflow: clip; white-space: normal; }
.os-comp-sel { font: var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code); color: var(--luci-color-ink-secondary); overflow-wrap: anywhere; }
.os-on-spec-line { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); flex-wrap: wrap; }
/* On spec badges, Figma chips and the Changes variant are kit badges (Lucas, 12 Dec, S-9): here only what the kit has no rule for, long words cut inside narrow cards and the status fills */
.os-badge, .fg-chip, .os-group-variant { min-width: 0; max-width: 100%; overflow: hidden; }
.os-badge > span, .fg-chip > span, .os-group-variant > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* On spec: Collar Lime with a Charcoal icon and word in both themes (Lucas, 15 Dec, Batch 10a-fix). Drift: the solid -100 fill in both themes, as the pins (Lucas, 11 Dec); the status colour on the icon, the word in Charcoal (Lucas, 12 Dec, S-10) */
.os-badge[data-state="on-spec"] { background: var(--luci-color-accent); color: var(--luci-color-on-accent); }
.os-badge[data-state="on-spec"] .icon { color: var(--luci-color-on-accent); }
.os-badge[data-state="drift"] { background: var(--luci-color-warning-100); color: var(--luci-color-muzzle-900); }
.os-badge[data-state="drift"] .icon { color: var(--luci-color-warning-700); }
.os-badge[data-state="no-rule"] { color: var(--luci-color-ink-secondary); }
.os-sub { margin: 0; color: var(--luci-color-ink-secondary); font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); overflow-wrap: anywhere; }
.os-diffs { margin: 0; padding-left: var(--luci-space-16); display: flex; flex-direction: column; gap: var(--luci-space-4); font-size: var(--luci-type-small-size); color: var(--luci-color-ink); overflow-wrap: anywhere; }
.os-actions { display: flex; align-items: center; gap: var(--luci-space-8); flex-wrap: wrap; }
.confirm-card input:not([type="radio"]):not([type="checkbox"]) {
  width: 100%;
  box-sizing: border-box;
  padding: var(--luci-space-8);
  border: 1px solid var(--luci-color-stroke-subtle);
  border-radius: var(--luci-radius-sm);
  background: var(--luci-color-surface-raised);
  color: var(--luci-color-ink);
  font: inherit;
}
.os-choice-list { display: flex; flex-direction: column; gap: var(--luci-space-4); }
.os-radio-choice {
  display: flex;
  align-items: center;
  gap: var(--luci-space-8);
  padding: var(--luci-space-4) var(--luci-space-8);
  border: 1px solid var(--luci-color-stroke-subtle);
  border-radius: var(--luci-radius-sm);
  background: var(--luci-color-surface-raised);
  color: var(--luci-color-ink);
  font-size: var(--luci-type-small-size);
  cursor: pointer;
}
.os-radio-choice input[type="radio"] {
  flex: none;
  width: auto;
  margin: 0;
  accent-color: var(--luci-color-primary);
}
.os-challenge {
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-8);
  padding: var(--luci-space-12);
  background: var(--luci-color-warning-bg);
  color: var(--luci-color-ink);
  border-radius: var(--luci-radius-md);
  font-size: var(--luci-type-small-size);
}
/* Why this rule? is a kit confirm card (Lucas, 12 Dec, S-11) with small text; long paths break inside it */
.os-why { font-size: var(--luci-type-small-size); overflow-wrap: anywhere; }
.os-history { margin: var(--luci-space-4) 0 0; padding-left: var(--luci-space-16); display: flex; flex-direction: column; gap: var(--luci-space-4); color: var(--luci-color-ink-secondary); }
.os-role-prompt {
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-8);
  padding: var(--luci-space-12);
  background: var(--luci-color-primary-soft);
  border-radius: var(--luci-radius-lg);
  font-size: var(--luci-type-small-size);
}
.os-role-choices { display: flex; gap: var(--luci-space-4); flex-wrap: wrap; }
.os-hover-badge {
  position: fixed;
  z-index: 2147483645;
  pointer-events: none;
  display: inline-flex;
  align-items: center;
  gap: var(--luci-space-4);
  padding: var(--luci-space-4) var(--luci-space-8);
  border-radius: var(--luci-radius-full);
  background: var(--luci-color-bar);
  color: var(--luci-color-bar-ink);
  font: 600 var(--luci-type-micro-size)/1.3 var(--luci-font-body);
  box-shadow: var(--luci-shadow-float);
  white-space: nowrap;
}
.upd-banner {
  position: fixed;
  top: var(--luci-space-12);
  right: var(--luci-space-12);
  z-index: 2147483646;
  width: min(360px, calc(100vw - var(--luci-space-24)));
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-8);
  padding: var(--luci-space-12) var(--luci-space-16);
  background: var(--luci-color-surface);
  color: var(--luci-color-ink);
  border: 1px solid var(--luci-color-stroke-subtle);
  border-radius: var(--luci-radius-xl);
  box-shadow: var(--luci-elevation);
  font-family: var(--luci-font-body);
}
.upd-banner-top { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); }
.upd-banner-title { display: inline-flex; align-items: center; gap: var(--luci-space-8); font-weight: 600; font-size: var(--luci-type-small-size); color: var(--luci-color-ink); }
.upd-banner-sub { margin: 0; font-size: var(--luci-type-small-size); color: var(--luci-color-ink-secondary); }
.upd-banner-actions { display: flex; align-items: center; gap: var(--luci-space-8); flex-wrap: wrap; }
.upd-banner-result { display: flex; flex-direction: column; gap: var(--luci-space-4); font-size: var(--luci-type-small-size); color: var(--luci-color-ink-secondary); }
.upd-notes { display: flex; flex-direction: column; gap: var(--luci-space-4); padding: var(--luci-space-8) var(--luci-space-12); border-radius: var(--luci-radius-md); background: var(--luci-color-surface-sunken); font-size: var(--luci-type-small-size); }
.upd-notes-body { margin: 0; font: var(--luci-type-small-weight) var(--luci-type-small-size)/var(--luci-type-small-line) var(--luci-font-body); white-space: pre-wrap; word-break: break-word; color: var(--luci-color-ink); max-height: 140px; overflow-y: auto; }
.os-tabs { display: flex; flex-wrap: nowrap; gap: var(--luci-space-4); padding-bottom: var(--luci-space-4); border-bottom: 1px solid var(--luci-color-stroke-subtle); }
.fg-panel { display: flex; flex-direction: column; gap: var(--luci-space-12); }
.fg-summary-row { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); flex-wrap: wrap; }
.fg-section { display: flex; flex-direction: column; gap: var(--luci-space-8); }
.fg-section-head { display: flex; align-items: center; justify-content: space-between; gap: var(--luci-space-8); }
.fg-section-title { margin: 0; display: inline-flex; align-items: center; gap: var(--luci-space-4); font: var(--luci-type-heading-weight) var(--luci-type-heading-size)/var(--luci-type-heading-line) var(--luci-font-body); color: var(--luci-color-ink); }
.fg-group-label { display: inline-flex; align-items: center; gap: var(--luci-space-4); font-size: var(--luci-type-small-size); line-height: var(--luci-type-small-line); font-weight: 600; color: var(--luci-color-ink); }
.fg-diff-group { display: flex; flex-direction: column; gap: var(--luci-space-4); }
.fg-chip-row { display: inline-flex; align-items: center; gap: var(--luci-space-4); flex-wrap: wrap; }
.fg-chip[data-kind="needs-match"] { background: var(--luci-color-warning-bg); }
.fg-prompt { margin: 0; font-size: var(--luci-type-small-size); color: var(--luci-color-ink); }
.fg-options { display: flex; flex-wrap: wrap; gap: var(--luci-space-4); min-width: 0; max-width: 100%; }
.luci-theme button.fg-option-btn { display: inline-flex; align-items: center; gap: var(--luci-space-4); max-width: 100%; min-width: 0; white-space: nowrap; text-align: left; }
.fg-opt-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fg-score { flex: none; font-family: var(--luci-font-code); font-size: var(--luci-type-micro-size); color: var(--luci-color-ink-secondary); }
.fg-opt-detail { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--luci-type-micro-size); color: var(--luci-color-ink-secondary); }
.fg-custom-row { display: flex; gap: var(--luci-space-4); align-items: center; }
/* 16 between the answer buttons and the custom field (Lucas, 12 Dec): the card's own gap gives the first 8 */
.fg-options + .fg-custom-row { margin-top: calc(var(--luci-space-16) - var(--luci-space-8)); }
.fg-custom-row input { flex: 1; }
.fg-diff-values { margin: 0; font-size: var(--luci-type-micro-size); color: var(--luci-color-ink-secondary); }
.fg-overrides-list { display: flex; flex-direction: column; gap: var(--luci-space-4); margin-top: var(--luci-space-4); }
.fg-override-item { display: flex; align-items: center; gap: var(--luci-space-4); flex-wrap: wrap; font-size: var(--luci-type-micro-size); color: var(--luci-color-ink-secondary); }
.luci-theme .os-status-banner { align-items: center; justify-content: space-between; gap: var(--luci-space-8); padding: var(--luci-space-8) var(--luci-space-12); font-size: var(--luci-type-small-size); }
.luci-theme .os-status-banner .os-on-spec-line > .icon { color: var(--status); }
/* Rule removed: Add a new rule in ink, Undo in danger, the one place a non-destructive action uses red (Lucas, 11 Dec) */
.luci-theme [data-part="rule-removed-undo"] [data-action="add-new-rule"]:not(:disabled) { color: var(--luci-color-ink); }
.luci-theme [data-part="rule-removed-undo"] [data-action="undo-removed-rule"]:not(:disabled) { color: var(--luci-color-danger); }
.os-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.os-changes-panel { display: flex; flex-direction: column; gap: var(--luci-space-12); }
.os-changes-section { display: flex; flex-direction: column; gap: var(--luci-space-8); }
.os-changes-heading { margin: 0; font: var(--luci-type-heading-weight) var(--luci-type-heading-size)/var(--luci-type-heading-line) var(--luci-font-body); color: var(--luci-color-ink); overflow-wrap: anywhere; }
.os-changes-row-title { display: inline-flex; align-items: center; gap: var(--luci-space-4); min-width: 0; flex-wrap: wrap; }
.os-row[data-bucket="side-effect"] .os-changes-row-icon { color: var(--luci-color-warning); flex: none; }
.os-row[data-bucket="asked-for"] .os-changes-row-icon { color: var(--luci-color-success); flex: none; }
.os-row[data-bucket="moved-along"] .os-changes-row-icon,
.os-row[data-bucket="not-checked"] .os-changes-row-icon { color: var(--luci-color-ink); flex: none; }
.os-changes-group { gap: var(--luci-space-4); }
.os-group-header { display: flex; flex-direction: column; gap: var(--luci-space-4); min-width: 0; }
.os-group-change { font: var(--luci-type-code-weight) var(--luci-type-code-size)/var(--luci-type-code-line) var(--luci-font-code); }
.os-group-divider {
  border: 0;
  border-top: 1px solid var(--luci-color-stroke-subtle);
  margin: var(--luci-space-4) 0;
  width: 100%;
}
.os-group-items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-4);
}
.os-group-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--luci-space-8);
  min-width: 0;
}
.os-group-item-main {
  display: flex;
  flex-direction: column;
  gap: var(--luci-space-4);
  min-width: 0;
  flex: 1;
}
.os-group-item-label {
  font-size: var(--luci-type-small-size);
  color: var(--luci-color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.os-group-item-section { color: var(--luci-color-ink-secondary); }
.os-locate-btn { flex: none; }
.os-group-toggle { align-self: flex-start; padding: 0; }
.os-group-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--luci-space-8);
  flex-wrap: wrap;
}
`;

export const FULL_TOOLBAR_CSS = `${TOOLBAR_CSS}\n${ON_SPEC_CSS}`;
