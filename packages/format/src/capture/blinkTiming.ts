/** Blink edit-trigger timings, in one place: the page, `luci serve` and Luci's hooks share them. */

/** A record or a file change this long before the baseline still counts as after it. */
export const BLINK_GUARD_MARGIN_MS = 1_000;
/** How often a visible tab asks `luci serve` for new edit records. */
export const BLINK_RECORDS_POLL_MS = 400;
/** How long `luci serve` reuses its project scan for the checks made before quiet refreshes. */
export const BLINK_SCAN_CACHE_MS = 10_000;
/** How long a disk change may wait for its edit record before Blink compares anyway. */
export const BLINK_DISK_HOLD_MS = 3_000;

/** How long after a hot update loaded a compare still waits: React draws it a moment later, later still on a busy page. */
export const BLINK_REDRAW_WAIT_MS = 1_000;
/** Agents without a Stop hook only: a turn ends after this long with no new record. */
export const BLINK_TURN_GAP_FALLBACK_MS = 10_000;
/** How long to wait for the end of an edit that started (a permission prompt may be open). */
export const BLINK_PRE_EDIT_WAIT_MS = 120_000;
/** How long to wait for the page to reload the edited files after the turn ends. */
export const BLINK_HOT_RELOAD_WAIT_MS = 2_000;
/** Timeout of the PreToolUse hook entry, in seconds (the agent waits for it before editing). */
export const BLINK_PRE_HOOK_TIMEOUT_S = 5;
/** With the On spec gate installed: how long to wait for its decision after a Stop (its hook's own timeout). */
export const BLINK_GATE_DECISION_WAIT_MS = 15_000;
