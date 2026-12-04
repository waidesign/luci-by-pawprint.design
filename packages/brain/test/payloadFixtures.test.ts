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
});
