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

  it('Stop tells a first stop apart from one a hook sent back', () => {
    expect(fixture('stop.json')['stop_hook_active']).toBe(false);
    expect(fixture('stop-hook-active.json')['stop_hook_active']).toBe(true);
    expect(typeof fixture('stop.json')['session_id']).toBe('string');
  });
});
