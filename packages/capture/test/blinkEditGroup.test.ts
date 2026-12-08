import { describe, expect, it } from 'vitest';
import { BLINK_GUARD_MARGIN_MS, type BlinkEditRecord } from '@luci-dev/format/capture';
import { findOpenTurnBaselineAt, readBlinkTurn, type BlinkTurnInput } from '../src/ui/blinkEditGroup.js';

const pre = (serverAt: number, toolUseId = 'a', session = 's'): BlinkEditRecord =>
  ({ phase: 'pre', file: 'src/A.tsx', serverAt, toolUseId, session });
const post = (serverAt: number, toolUseId = 'a', session = 's'): BlinkEditRecord =>
  ({ phase: 'post', file: 'src/A.tsx', serverAt, toolUseId, session });
const stop = (serverAt: number, session = 's'): BlinkEditRecord => ({ phase: 'stop', serverAt, session });
const shellPre = (serverAt: number, tool: 'PowerShell' | 'Bash' = 'PowerShell', session = 's'): BlinkEditRecord =>
  ({ phase: 'pre', serverAt, agent: 'claude', tool, session });
const gate = (serverAt: number, blocked: boolean, session = 's'): BlinkEditRecord => ({ phase: 'gate', serverAt, blocked, session });

function turn(records: BlinkEditRecord[], over: Partial<BlinkTurnInput> = {}) {
  return readBlinkTurn({ records, serverNow: 100_000, baselineAt: 10_000, turnEnd: true, gateStop: false, ...over });
}

describe('readBlinkTurn with a Stop hook', () => {
  it('opens at the before-edit record and closes only at the Stop, however long that takes', () => {
    expect(turn([])).toEqual({ status: 'none' });
    expect(turn([stop(20_000)])).toEqual({ status: 'none' });
    expect(turn([pre(20_000)])).toEqual({ status: 'open' });
    expect(turn([pre(20_000), post(20_100)], { serverNow: 20_100 + 119_999 })).toEqual({ status: 'open' });
    expect(turn([pre(20_000), post(20_100)], { serverNow: 20_000 + 3_600_000 })).toEqual({
      status: 'stalled',
      through: 20_100,
      edited: true
    });
    expect(turn([pre(20_000), post(20_100), pre(30_000, 'b'), post(30_100, 'b'), stop(31_000)]))
      .toEqual({ status: 'closed', through: 31_000, edited: true });
    // A declined edit: closed, with nothing edited
    expect(turn([pre(20_000), stop(21_000)])).toEqual({ status: 'closed', through: 21_000, edited: false });
    // An edit after a Stop belongs to a turn that is still open
    expect(turn([post(20_000), stop(21_000), pre(22_000, 'b')])).toEqual({ status: 'open' });
  });

  it('ends the turn when a started edit never finishes and nothing else is edited for the pre-edit wait', () => {
    // Declined at a permission prompt or cut short: a before-edit record and no Stop
    expect(turn([pre(20_000)], { serverNow: 139_999 })).toEqual({ status: 'open' });
    expect(turn([pre(20_000)], { serverNow: 140_000 })).toEqual({ status: 'closed', through: 20_000, edited: false });
    // After an earlier edit finished, an unanswered pre past the wait shows a preview without closing the turn
    const second = [pre(20_000), post(20_100), pre(30_000, 'b')];
    expect(turn(second, { serverNow: 149_999 })).toEqual({ status: 'open' });
    expect(turn(second, { serverNow: 150_000 })).toEqual({ status: 'preview', through: 30_000, edited: true });
    // Once that edit finishes and Stop arrives, the whole turn closes with edited: true
    expect(turn([...second, post(30_100, 'b'), stop(31_000)], { serverNow: 150_500 }))
      .toEqual({ status: 'closed', through: 31_000, edited: true });
    // Every started edit finished, no Stop for 120s (Esc during a later step): stalled when edited, open before 120s
    expect(turn([pre(20_000), post(20_100)], { serverNow: 20_100 + 119_999 })).toEqual({ status: 'open' });
    expect(turn([pre(20_000), post(20_100)], { serverNow: 20_100 + 3_600_000 })).toEqual({
      status: 'stalled',
      through: 20_100,
      edited: true
    });
    // Another session's unfinished edit doesn't end this one (stays open past gone's 120s wait, then stalls on its own inactivity)
    expect(turn([pre(20_000, 'a', 'gone'), pre(30_000, 'b', 'two'), post(30_100, 'b', 'two')], { serverNow: 145_000 }))
      .toEqual({ status: 'open' });
    expect(turn([pre(20_000, 'a', 'gone'), pre(30_000, 'b', 'two'), post(30_100, 'b', 'two')], { serverNow: 500_000 }))
      .toEqual({ status: 'stalled', through: 30_100, edited: true });
  });

  it('ignores records from before the baseline', () => {
    expect(turn([post(8_000), stop(8_500)])).toEqual({ status: 'none' });
    // Within the margin before the baseline still counts
    expect(turn([post(9_500), stop(12_000)])).toMatchObject({ status: 'closed' });
  });

  it('follows the session that edited last', () => {
    // Another session's Stop doesn't end this one
    expect(turn([post(20_000, 'a', 'one'), stop(21_000, 'two')])).toEqual({ status: 'open' });
    // A session that was interrupted doesn't hold a later one open
    expect(turn([pre(20_000, 'a', 'gone'), post(30_000, 'b', 'two'), stop(31_000, 'two')])).toMatchObject({ status: 'closed' });
    // Records without a session are ended by any Stop
    expect(turn([{ phase: 'post', file: 'src/A.tsx', serverAt: 20_000 }, stop(21_000, 'two')])).toMatchObject({ status: 'closed' });
  });

  it('treats shell PreToolUse records as evidence only (never opens or closes a turn, resets 120s timer only during an open edit turn)', () => {
    expect(turn([shellPre(20_000)])).toEqual({ status: 'none' });
    expect(turn([shellPre(20_000), stop(21_000)])).toEqual({ status: 'none' });

    // An open edit turn with an unanswered edit gets its 120s wait reset by a same-session shell PreToolUse
    const openWithShell = [pre(20_000), post(20_100), pre(30_000, 'b'), shellPre(140_000)];
    expect(turn(openWithShell, { serverNow: 259_999 })).toEqual({ status: 'open' });
    expect(turn(openWithShell, { serverNow: 260_000 })).toEqual({ status: 'preview', through: 140_000, edited: true });

    // Shell record from another session does not extend this session's 120s wait
    expect(turn([pre(20_000), post(20_100), pre(30_000, 'b'), shellPre(140_000, 'PowerShell', 'other')], { serverNow: 150_000 }))
      .toEqual({ status: 'preview', through: 140_000, edited: true });
  });

  it('B8: returns stalled after 120s of inactivity only when a file edit finished, with shell PreToolUse resetting the 120s timer', () => {
    const withShell = [pre(20_000), post(20_100), shellPre(30_000, 'PowerShell')];
    expect(turn(withShell, { serverNow: 149_999 })).toEqual({ status: 'open' });
    expect(turn(withShell, { serverNow: 150_000 })).toEqual({ status: 'stalled', through: 30_000, edited: true });

    // A later Stop closes the stalled turn
    expect(turn([...withShell, stop(160_000)], { serverNow: 160_100 })).toEqual({
      status: 'closed',
      through: 160_000,
      edited: true
    });

    // Shell-only turn past 120s stays none (never stalled); denied edit without post closes with edited: false
    expect(turn([shellPre(20_000, 'Bash')], { serverNow: 500_000 })).toEqual({ status: 'none' });
    expect(turn([pre(20_000)], { serverNow: 500_000 })).toEqual({ status: 'closed', through: 20_000, edited: false });
  });

  it('with the On spec gate, waits for its decision and stays open while it sends the agent back', () => {
    const gateOn = { gateStop: true, serverNow: 22_000 };
    const edit = [pre(20_000), post(20_100)];
    expect(turn([...edit, stop(21_000)], gateOn)).toEqual({ status: 'open' });
    expect(turn([...edit, stop(21_000), gate(21_500, false)], gateOn)).toMatchObject({ status: 'closed' });
    expect(turn([...edit, gate(20_900, false), stop(21_000)], gateOn)).toMatchObject({ status: 'closed' });
    expect(turn([...edit, stop(21_000), gate(21_500, true)], { ...gateOn, serverNow: 200_000 })).toEqual({ status: 'open' });
    // Sent back, no further edit, then allowed at the second Stop
    expect(turn([...edit, stop(21_000), gate(21_500, true), stop(30_000)], { ...gateOn, serverNow: 31_000 })).toEqual({ status: 'open' });
    expect(turn([...edit, stop(21_000), gate(21_500, true), stop(30_000), gate(30_400, false)], gateOn)).toMatchObject({ status: 'closed' });
    // No decision at all: closed after the gate hook's own timeout
    expect(turn([...edit, stop(21_000)], { gateStop: true, serverNow: 35_999 })).toEqual({ status: 'open' });
    expect(turn([...edit, stop(21_000)], { gateStop: true, serverNow: 36_000 })).toMatchObject({ status: 'closed' });
  });
});

describe('readBlinkTurn without a Stop hook', () => {
  const noStop = (records: BlinkEditRecord[], serverNow: number) => turn(records, { turnEnd: false, serverNow });

  it('closes after a quiet gap, waiting longer for an edit that has not finished', () => {
    expect(noStop([pre(20_000), post(20_100)], 30_099)).toEqual({ status: 'open' });
    expect(noStop([pre(20_000), post(20_100)], 30_100)).toMatchObject({ status: 'closed', edited: true });
    expect(noStop([pre(20_000)], 139_999)).toEqual({ status: 'open' });
    expect(noStop([pre(20_000)], 140_000)).toEqual({ status: 'closed', through: 20_000, edited: false });
    // Post-only records, as from an agent with no before-edit hook
    expect(noStop([{ phase: 'post', file: 'src/A.tsx', serverAt: 20_000 }], 30_000)).toMatchObject({ status: 'closed' });
  });
});

describe('findOpenTurnBaselineAt', () => {
  it('finds the open turn start after the latest closed stop, or returns null when no turn is open', () => {
    expect(findOpenTurnBaselineAt({ records: [], serverNow: 100_000, turnEnd: true, gateStop: false })).toBeNull();
    expect(
      findOpenTurnBaselineAt({
        records: [pre(10_000), post(10_100), stop(11_000)],
        serverNow: 100_000,
        turnEnd: true,
        gateStop: false
      })
    ).toBeNull();
    expect(
      findOpenTurnBaselineAt({
        records: [pre(20_000), post(20_100)],
        serverNow: 100_000,
        turnEnd: true,
        gateStop: false
      })
    ).toBe(20_000);
    expect(
      findOpenTurnBaselineAt({
        records: [pre(10_000), post(10_100), stop(11_000), pre(20_000, 'b')],
        serverNow: 100_000,
        turnEnd: true,
        gateStop: false
      })
    ).toBe(11_000 + BLINK_GUARD_MARGIN_MS + 1);
    expect(
      findOpenTurnBaselineAt({
        records: [pre(10_000), post(10_100), stop(11_000), gate(11_200, true)],
        serverNow: 100_000,
        turnEnd: true,
        gateStop: true
      })
    ).toBe(10_000);
    // Timed-out denied edit is closed, not open
    expect(
      findOpenTurnBaselineAt({
        records: [pre(10_000)],
        serverNow: 130_000,
        turnEnd: true,
        gateStop: false
      })
    ).toBeNull();
    // Finished turn followed by a timed-out denied edit must not fall back to the earlier turn
    expect(
      findOpenTurnBaselineAt({
        records: [post(10_000), stop(11_000), pre(20_000, 'b')],
        serverNow: 150_000,
        turnEnd: true,
        gateStop: false
      })
    ).toBeNull();

    // Batch 4 check: stalled open turns and shell-only closed turns
    const at = (records: BlinkEditRecord[]) => findOpenTurnBaselineAt({ records, serverNow: 500_000, turnEnd: true, gateStop: false });
    expect(at([pre(20_000), post(20_100), shellPre(30_000)])).toBe(20_000);
    expect(at([post(10_000), stop(11_000), pre(20_000, 'b'), post(20_100, 'b')])).toBe(11_000 + BLINK_GUARD_MARGIN_MS + 1);
    expect(at([post(10_000), stop(11_000), shellPre(20_000), stop(21_000)])).toBeNull();
  });
});
