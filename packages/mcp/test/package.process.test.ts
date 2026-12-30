import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const run = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });

interface Listed { version: string; from?: string; dependencies?: Record<string, Listed> }

/** `name@version` of every outside package below these, read from pnpm-lock.yaml. */
function fromLockfile(deps: Record<string, Listed>, out = new Set<string>()): Set<string> {
  for (const [name, dep] of Object.entries(deps)) {
    if (!dep.version.startsWith('link:')) out.add(`${dep.from ?? name}@${dep.version}`);
    fromLockfile(dep.dependencies ?? {}, out);
  }
  return out;
}

/** The folder of every package inside a node_modules folder, nested ones too. */
function packagesIn(nodeModules: string): string[] {
  if (!fs.existsSync(nodeModules)) return [];
  return fs.readdirSync(nodeModules)
    .flatMap(name => (name.startsWith('@') ? fs.readdirSync(path.join(nodeModules, name)).map(sub => path.join(name, sub)) : [name]))
    .map(name => path.join(nodeModules, name))
    .flatMap(dir => [dir, ...packagesIn(path.join(dir, 'node_modules'))]);
}

describe('the @luci-dev/mcp package people install', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-pack-'));
  let inside: { dir: string; name: string; version: string }[] = [];

  beforeAll(() => {
    run('node', ['scripts/release.mjs', 'pack', tmp]);
    const file = fs.readdirSync(tmp).find(name => name.startsWith('luci-dev-mcp-'))!;
    execFileSync('tar', ['-xzf', path.join(tmp, file), '-C', tmp]);
    inside = packagesIn(path.join(tmp, 'package', 'node_modules')).map(dir => {
      const json = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name: string; version: string };
      return { dir, name: json.name, version: json.version };
    });
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('carries every outside package it needs, at the version in pnpm-lock.yaml', () => {
    const [mcp] = JSON.parse(run('pnpm', ['ls', '--prod', '--depth', 'Infinity', '--json', '--lockfile-only', '--filter', '@luci-dev/mcp'])) as [{ dependencies: Record<string, Listed> }];
    const own = Object.fromEntries(Object.entries(mcp.dependencies).filter(([, dep]) => !dep.version.startsWith('link:')));
    expect([...new Set(inside.map(p => `${p.name}@${p.version}`))].sort()).toEqual([...fromLockfile(own)].sort());
  });

  it('has a licence file for each of them, and THIRD_PARTY_NOTICES.md names them all', () => {
    expect(inside.length).toBeGreaterThan(0);
    expect(inside.filter(p => !fs.readdirSync(p.dir).some(file => /^licen[sc]e/i.test(file))).map(p => p.name)).toEqual([]);
    const notices = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    const section = notices.split('\n## ').find(part => part.startsWith('Packages inside `@luci-dev/mcp`')) ?? '';
    const named = [...section.matchAll(/^\| [^|]+ \| (.+) \|$/gm)].flatMap(row => [...row[1]!.matchAll(/`([^`]+)`/g)].map(m => m[1]!));
    expect(named.sort()).toEqual([...new Set(inside.map(p => p.name))].sort());
  });
});
