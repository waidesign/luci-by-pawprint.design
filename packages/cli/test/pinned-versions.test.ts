import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

interface Manifest {
  name: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  bundleDependencies?: string[];
}
const manifest = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Manifest;

/** Luci's own packages: folder and package.json by name. */
const own = new Map(fs.readdirSync(PACKAGES)
  .map(name => path.join(PACKAGES, name))
  .filter(dir => fs.existsSync(path.join(dir, 'package.json')))
  .map(dir => [manifest(dir).name, { dir, json: manifest(dir) }]));

/** The installed folder of a dependency, looked up from the package that asks for it. */
function installed(from: string, name: string): string {
  for (let dir = fs.realpathSync(from); ; dir = path.dirname(dir)) {
    const found = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(found, 'package.json'))) return fs.realpathSync(found);
    if (dir === path.dirname(dir)) throw new Error(`${name} is not installed (asked for by ${from})`);
  }
}

/**
 * Every version npm would pick itself when a person installs this package, as "who: dependency@range".
 * Packages that travel inside another one (bundleDependencies) are not picked by npm, so they don't count.
 */
function loose(name: string): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const exact = new Set<string>();
  const peers: [who: string, dep: string, range: string][] = [];
  const visit = (dir: string, json: Manifest) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    for (const [dep, range] of Object.entries({ ...json.dependencies, ...json.optionalDependencies })) {
      if (json.bundleDependencies?.includes(dep)) continue;
      const luci = own.get(dep);
      if (luci) {
        if (range !== 'workspace:*') found.add(`${json.name}: ${dep}@${range}`);
        visit(luci.dir, luci.json);
        continue;
      }
      if (EXACT.test(range)) exact.add(dep);
      else found.add(`${json.name}: ${dep}@${range}`);
      const at = installed(dir, dep);
      visit(at, manifest(at));
    }
    for (const [dep, range] of Object.entries(json.peerDependencies ?? {})) {
      if (!json.peerDependenciesMeta?.[dep]?.optional) peers.push([json.name, dep, range]);
    }
  };
  const start = own.get(name)!;
  visit(start.dir, start.json);
  // A peer is fine when the same tree asks for it at one exact version
  for (const [who, dep, range] of peers) if (!exact.has(dep) && !EXACT.test(range)) found.add(`${who}: ${dep}@${range} (peer)`);
  return [...found].sort();
}

describe('people install the versions Luci was tested with', () => {
  const published = [...own.values()].filter(p => !p.json.private).map(p => p.json);

  it('no public package asks npm for a loose outside version, itself or through what it installs', () => {
    expect(published.length).toBe(9);
    expect(Object.fromEntries(published.map(p => [p.name, loose(p.name)]))).toEqual(Object.fromEntries(published.map(p => [p.name, []])));
    // Also what travels inside a package: its own package.json names one exact version
    for (const p of published) for (const dep of p.bundleDependencies ?? []) expect(p.dependencies?.[dep], `${p.name}: ${dep}`).toMatch(EXACT);
  });
});
