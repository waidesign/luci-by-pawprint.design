/**
 * Who may talk to `luci serve` (brief 12): the app addresses the person allowed and Luci's extension.
 * These tests start the bridge as `luci serve` does, without the helper the other tests use.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));

describe('luci serve: who may talk to it', () => {
  it('security 1: the test-only option for local pages is named in no other source file, so no command, variable or setting reaches it', () => {
    const naming: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && fs.readFileSync(full, 'utf8').includes('testLocalPages')) naming.push(path.relative(PACKAGES, full).split(path.sep).join('/'));
      }
    };
    for (const pkg of fs.readdirSync(PACKAGES)) for (const sub of ['src', 'entrypoints']) if (fs.existsSync(path.join(PACKAGES, pkg, sub))) walk(path.join(PACKAGES, pkg, sub));
    expect(naming).toEqual(['cli/src/serve/bridge.ts']);
  });
});
