/**
 * The agent's turn as the On spec gate sees it, read from the records Luci's edit-tracking hooks write.
 * A turn is one request: from the end of the previous one to this Stop, with every time a Stop hook sent
 * the agent back. Claude Code marks those later Stops with `stop_hook_active`, so a Stop without it is the
 * first of a new request.
 */
import {
  BLINK_GATE_DECISION_WAIT_MS,
  BLINK_GUARD_MARGIN_MS,
  isSameBlinkSession,
  isTextFileEdit,
  type BlinkEditRecord
} from '@luci-dev/format/capture';

export interface GateStop {
  session?: string;
  /** Claude Code's `stop_hook_active`: a Stop hook already sent the agent back in this request. */
  sentBack: boolean;
  /** When the gate started. */
  startedAt: number;
}

export interface GateTurn {
  /** The newest finished edit of this turn, or null when the agent edited no code or style file. */
  lastEditAt: number | null;
  /** Fix tries used before this belong to an earlier request. -Infinity when the records don't show it. */
  firstStopAt: number;
}

export function readGateTurn(records: readonly BlinkEditRecord[], stop: GateStop): GateTurn {
  const own = records.filter(r => isSameBlinkSession(r, stop)).sort((a, b) => a.serverAt - b.serverAt);
  const stops = own.filter(r => r.phase === 'stop');

  // The hooks run side by side, so this Stop's own record may be there already: it has no gate decision yet
  const newest = stops.at(-1);
  if (
    newest
    && (newest.stopHookActive === true) === stop.sentBack
    && stop.startedAt - newest.serverAt < BLINK_GATE_DECISION_WAIT_MS
    && !own.some(r => r.phase === 'gate' && r.serverAt >= newest.serverAt)
  ) stops.pop();

  let firstStopAt = stop.startedAt;
  if (stop.sentBack) {
    while (stops.at(-1)?.stopHookActive === true) stops.pop();
    const firstStop = stops.pop();
    firstStopAt = firstStop ? firstStop.serverAt - BLINK_GUARD_MARGIN_MS : Number.NEGATIVE_INFINITY;
  }

  const previousTurnEnd = stops.at(-1)?.serverAt ?? Number.NEGATIVE_INFINITY;
  const lastEdit = own.filter(r => r.phase === 'post' && !isTextFileEdit(r) && r.serverAt > previousTurnEnd).at(-1);
  return { lastEditAt: lastEdit?.serverAt ?? null, firstStopAt };
}
