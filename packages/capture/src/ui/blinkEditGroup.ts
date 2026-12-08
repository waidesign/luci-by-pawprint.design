/**
 * Whether the agent's turn is open, read from its edit records. Blink freezes its baseline while a turn
 * is open and compares once when it closes. Every time here is the server's.
 */
import {
  BLINK_GATE_DECISION_WAIT_MS,
  BLINK_GUARD_MARGIN_MS,
  BLINK_PRE_EDIT_WAIT_MS,
  BLINK_TURN_GAP_FALLBACK_MS,
  isBlinkShellRecord,
  isSameBlinkSession,
  type BlinkEditRecord
} from '@luci-dev/format/capture';

export interface BlinkTurnInput {
  records: readonly BlinkEditRecord[];
  serverNow: number;
  baselineAt: number;
  /** Every active agent has a Stop hook. */
  turnEnd: boolean;
  /** The On spec gate runs on Stop and may send the agent back. */
  gateStop: boolean;
}

export type BlinkTurn =
  | { status: 'none' }
  | { status: 'open' }
  | {
      status: 'preview';
      /** The newest record of the turn so far. */
      through: number;
      edited: true;
    }
  | {
      status: 'stalled';
      /** The newest record of the interrupted turn so far. */
      through: number;
      edited: true;
    }
  | {
      status: 'closed';
      /** The newest record of this turn. */
      through: number;
      /** False when no edit finished (declined, failed, or never answered). */
      edited: boolean;
    };

/** An edit that started and has no record of finishing. */
function unfinished(pre: BlinkEditRecord, edits: readonly BlinkEditRecord[]): boolean {
  return !edits.some(r =>
    r.phase === 'post'
    && isSameBlinkSession(pre, r)
    && (pre.toolUseId && r.toolUseId ? pre.toolUseId === r.toolUseId : r.file === pre.file && r.serverAt >= pre.serverAt)
  );
}

export function readBlinkTurn(input: BlinkTurnInput): BlinkTurn {
  // After a compare the baseline time is moved past the turn's records, so they drop out here
  const records = input.records.filter(r => r.serverAt >= input.baselineAt - BLINK_GUARD_MARGIN_MS);
  // Shell records are evidence only: they never open, close, or count as an edit turn
  const fileEdits = records.filter(r => (r.phase === 'pre' || r.phase === 'post') && !isBlinkShellRecord(r));
  if (fileEdits.length === 0) return { status: 'none' };

  // The session that edited a file last decides when the turn ends, so an abandoned one can't hold it open
  const last = fileEdits.reduce((a, b) => (b.serverAt >= a.serverAt ? b : a));
  const afterLast = records.filter(r => r.serverAt >= last.serverAt && isSameBlinkSession(last, r));
  const stops = afterLast.filter(r => r.phase === 'stop');
  const lastActivityAt = records
    .filter(r => (r.phase === 'pre' || r.phase === 'post') && isSameBlinkSession(last, r))
    .reduce((max, r) => Math.max(max, r.serverAt), last.serverAt);
  const closed: BlinkTurn = {
    status: 'closed',
    through: records.reduce((max, r) => Math.max(max, r.serverAt), 0),
    edited: fileEdits.some(r => r.phase === 'post')
  };

  if (input.turnEnd) {
    if (stops.length === 0) {
      // Without a Stop after 120s of inactivity: an unfinished edit shows a preview (or closes if none finished),
      // while finished edits with no Stop indicate the agent stopped mid-turn.
      const stuck = fileEdits.some(r => r.phase === 'pre' && isSameBlinkSession(last, r) && unfinished(r, fileEdits));
      if (input.serverNow - lastActivityAt >= BLINK_PRE_EDIT_WAIT_MS) {
        if (stuck) {
          return closed.edited
            ? { status: 'preview', through: closed.through, edited: true }
            : closed;
        }
        if (closed.edited) {
          return { status: 'stalled', through: closed.through, edited: true };
        }
      }
      return { status: 'open' };
    }
    const decisions = afterLast.filter(r => r.phase === 'gate');
    if (!input.gateStop && decisions.length === 0) return closed;
    // One decision per Stop; the hooks run side by side, so either record can arrive first
    if (decisions.length >= stops.length) {
      const latest = decisions.reduce((a, b) => (b.serverAt >= a.serverAt ? b : a));
      return latest.blocked ? { status: 'open' } : closed;
    }
    const latestStop = Math.max(...stops.map(r => r.serverAt));
    return input.serverNow - latestStop >= BLINK_GATE_DECISION_WAIT_MS ? closed : { status: 'open' };
  }

  // No Stop hook: a quiet gap ends the turn, once every started edit finished or timed out
  if (stops.length > 0) return closed;
  const waiting = fileEdits.some(r =>
    r.phase === 'pre' && unfinished(r, fileEdits) && input.serverNow - r.serverAt < BLINK_PRE_EDIT_WAIT_MS
  );
  if (waiting || input.serverNow - lastActivityAt < BLINK_TURN_GAP_FALLBACK_MS) return { status: 'open' };
  return closed;
}

/** Find the baseline timestamp of an unclosed turn in `records` when stored baseline was missing on reload. */
export function findOpenTurnBaselineAt(input: Omit<BlinkTurnInput, 'baselineAt'>): number | null {
  const stops = input.records
    .filter(r => r.phase === 'stop')
    .sort((a, b) => b.serverAt - a.serverAt);
  const candidates: number[] = stops.map(s => s.serverAt + BLINK_GUARD_MARGIN_MS + 1);
  const firstRecord = input.records.reduce((min, r) => Math.min(min, r.serverAt), Number.POSITIVE_INFINITY);
  if (Number.isFinite(firstRecord)) candidates.push(firstRecord);
  for (const baselineAt of candidates) {
    const turn = readBlinkTurn({ ...input, baselineAt });
    if (turn.status === 'open' || turn.status === 'preview' || turn.status === 'stalled') return baselineAt;
    if (turn.status === 'closed') return null;
  }
  return null;
}
