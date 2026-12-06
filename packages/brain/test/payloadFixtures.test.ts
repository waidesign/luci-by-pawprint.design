import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'claude-code-payloads'
);

const DRIVE_LETTER_PATH = /(?:^|[^A-Za-z0-9_])[A-Za-z]:\\+/;
const USERS_DIR_PATH = /Users\\+/i;

describe('Claude Code payload fixtures', () => {
  it('contain no local drive-letter paths or Users\\ segments', () => {
    const files = fs.readdirSync(FIXTURES_DIR).sort();
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(path.join(FIXTURES_DIR, file), 'utf8');
      expect(content, `${file} leaked a drive-letter path`).not.toMatch(DRIVE_LETTER_PATH);
      expect(content, `${file} leaked a Users\\ path`).not.toMatch(USERS_DIR_PATH);
    }
  });

  const fixture = (name: string): Record<string, unknown> =>
    JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')) as Record<string, unknown>;

  it('PreToolUse carries the ids Blink pairs records on', () => {
    for (const name of [
      'pre-tool-use-edit.json',
      'pre-tool-use-write.json',
      'pre-tool-use-notebook-edit.json',
      'pre-tool-use-edit-subagent.json',
      'pre-tool-use-edit-denied-noninteractive.json'
    ]) {
      const payload = fixture(name);
      expect(payload['hook_event_name'], name).toBe('PreToolUse');
      expect(typeof payload['tool_use_id'], name).toBe('string');
      expect(typeof payload['session_id'], name).toBe('string');
      expect(payload, name).not.toHaveProperty('tool_response');
    }
  });

  it('real sessions: a denial at a prompt, an Esc and a send-back by a Stop hook', () => {
    const session = (name: string) => fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const shape = (events: Record<string, unknown>[]) => events.map(e => {
      const name = String(e['hook_event_name']);
      return e['stop_hook_active'] === true ? `${name} (sent back)` : name;
    });

    // Rejecting an edit at a permission prompt: the before-edit hook ran, and nothing after it
    const denied = fixture('pre-tool-use-edit-denied-interactive.json');
    expect(denied['hook_event_name']).toBe('PreToolUse');
    expect(denied['permission_mode']).toBe('default');
    expect(denied).not.toHaveProperty('tool_response');

    // Esc after the first edit: no event of its own, and no Stop until the next prompt ends
    const esc = session('all-events-esc-then-continue.jsonl');
    expect(shape(esc)).toEqual([
      'PreToolUse', 'PostToolUse', 'PreToolUse', 'PostToolUse', 'PreToolUse', 'PostToolUse', 'Stop'
    ]);
    expect(new Set(esc.map(e => e['session_id'])).size).toBe(1);

    // A Stop hook sent the agent back: more edits, then a second Stop marked as sent back
    const sentBack = session('all-events-gate-send-back.jsonl');
    expect(shape(sentBack)).toEqual([
      'PreToolUse', 'PostToolUse', 'Stop', 'PreToolUse', 'PostToolUse', 'Stop (sent back)'
    ]);
    expect(new Set(sentBack.map(e => e['session_id'])).size).toBe(1);
  });

  it('Stop tells a first stop apart from one a hook sent back', () => {
    expect(fixture('stop.json')['stop_hook_active']).toBe(false);
    expect(fixture('stop-hook-active.json')['stop_hook_active']).toBe(true);
    expect(typeof fixture('stop.json')['session_id']).toBe('string');
  });
});
