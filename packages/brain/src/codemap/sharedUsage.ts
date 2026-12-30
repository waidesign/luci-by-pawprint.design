/**
 * In how many places is a component used? The number in Blink's "This changed because Card is used in
 * 2 places." A place is one source file of the app that imports the component and renders it as a tag;
 * several tags in one file are one place, and tests, stories, re-exporting files and the component's own
 * file are none.
 *
 * A wrong number is worse than none, so a component gets one only when every way to reach it was followed:
 * relative and aliased imports and re-exports. It gets none when it is loaded with import() or a glob, used
 * as a value or shown in a text, imported as a namespace, when an import can't be resolved, another thing has its name, or the
 * project is too big to read. Imports are read from the files as they are now. The code map, when it is
 * current, can only take a number away: it doesn't record globs or imports it couldn't resolve.
 */
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { workspacePatterns } from '../detect/detector.js';
import { stripJsonComments } from '../hooks/agentGate.js';
import { locateGraph, mapFreshness } from './codeMap.js';

export const SHARED_USAGE_MAX_FILES = 600;
export const SHARED_USAGE_MAX_BYTES = 4 * 1024 * 1024;
export const SHARED_USAGE_MAX_MS = 150;

export interface SharedUsageOptions {
  maxFiles?: number;
  maxBytes?: number;
  maxMs?: number;
  /** A clock in ms. Replaced in tests. */
  now?: () => number;
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/i;
const TYPES_FILE = /\.d\.[cm]?ts$/i;
/** Files that can use a component in a syntax this scan doesn't read. */
const TEMPLATE_FILE = /\.(?:vue|svelte|astro|mdx)$/i;
const NO_JSX_FILE = /\.[cm]?ts$/i;
const ASSET = /\.(?:css|scss|sass|less|styl|svg|png|jpe?g|gif|webp|avif|ico|json|woff2?|ttf|otf|mp[34]|webm|wasm|txt|md|html|pdf)$/i;
const TEST_FILE = /\.(?:test|spec|stories|story|cy)\.[^/]+$|(?:^|\/)__(?:tests|mocks)__\//i;
/** Could be a test helper or part of the app: a use there leaves the number unknown. */
const MAYBE_TEST_FILE = /(?:^|\/)(?:tests?|specs?|testing|e2e|cypress|playwright|stories|storybook|fixtures?|mocks?|__\w+__)\/|(?:^|\/)test[-_]|[.\-_](?:tests?|specs?|unit|integration|e2e|ct|stories|story|fixtures?|mocks?)\.[^/.]+$/i;
/** CardStories.tsx, setupTests.tsx: the capital letter tells them from words such as "latest". */
const MAYBE_TEST_NAME = /(?:Tests?|Specs?|Stories|Story)\.[^/.]+$/;
/** Below the top a folder with such a name is source or a build: a use there leaves the number unknown too. */
const MAYBE_BUILD_FILE = /(?:^|\/)(?:dist|build|out|storybook-static)\//;
const SKIP_DIRS = new Set(['node_modules', 'graphify-out']);
/** Build output and static files, at the top of the project only: src/build/ is source. */
const SKIP_TOP_DIRS = new Set(['dist', 'build', 'out', 'coverage', 'public']);
const RESOLVE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.cjs', '.cts'];

const IMPORT_FROM = /(?<![\w$.])import\s+(type\s+(?!from\b))?([^'"`;()]*?)\s*from\s*(['"])([^'"\n]+)\3/g;
const EXPORT_FROM = /(?<![\w$.])export\s+(type\s+)?(\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"])([^'"\n]+)\3/g;
/** `import './Card';` runs the file and gives nothing to render. */
const IMPORT_ONLY = /(?<![\w$.])import\s*(['"])[^'"\n]+\1/g;
const LOADER_CALL = /(?<![\w$.])(?:import|require)\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)*(?!\s*(?:\/\*|['"]))(`[^`$]*)?/g;
/** import('./Card') and require('./Card'), and what stands after the text. */
const LOADER_TEXT = /(?<![\w$.])(?:import|require)\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)*(['"])([^'"\n]*)\1\s*(.)?/g;
const GLOB_CALL = /(?:import\.meta\.glob(?:Eager)?|require\.context)\b([\s\S]{0,400})/g;
/** Overlapping on purpose: an apostrophe in JSX text must not hide the string after it. */
const QUOTED_WORD = /(?<=(['"`]))([^'"`\s]{1,300})(?=\1)/g;

const KEYWORD_BEFORE = new Set(['return', 'default', 'extends', 'as', 'in', 'of', 'new', 'case', 'await', 'yield', 'satisfies', 'else', 'do', 'void', 'delete', 'instanceof', 'throw', 'export', 'import', 'keyof', 'is', 'implements', 'function', 'class', 'const', 'let', 'var']);
const KEYWORD_AFTER = new Set(['as', 'in', 'of', 'instanceof', 'satisfies', 'extends', 'implements', 'is']);

type Range = readonly [start: number, end: number];
interface ModuleLink {
  range: Range;
  spec: string;
  typeOnly: boolean;
  /** [name in the other file, name here]; `*` is everything. */
  names: [string, string][];
}
interface SourceText {
  rel: string;
  text: string;
  imports: ModuleLink[];
  reExports: ModuleLink[];
  /** Imports that give no name. */
  importOnly: Range[];
}
type Resolved = { file: string } | 'package' | 'asset' | 'unknown';

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const slash = (p: string): string => p.replace(/\\/g, '/');

/** "{ A, b as C, type D }" as [A, A], [b, C]; types leave no code behind. */
function readNames(list: string): [string, string][] {
  const out: [string, string][] = [];
  for (const part of list.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ' ').replace(/[{}]/g, ' ').split(',')) {
    const m = /^\s*(type\s+(?!as\b))?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
    if (m && !m[1]) out.push([m[2]!, m[3] ?? m[2]!]);
  }
  return out;
}

function readImportClause(clause: string): [string, string][] {
  const names: [string, string][] = [];
  const braces = /\{[^}]*\}/.exec(clause)?.[0];
  if (braces) names.push(...readNames(braces));
  const rest = clause.replace(/\{[^}]*\}/, ' ');
  const star = /\*\s*as\s+([\w$]+)/.exec(rest);
  if (star) names.push(['*', star[1]!]);
  const first = /^\s*([\w$]+)/.exec(rest);
  if (first) names.push(['default', first[1]!]);
  return names;
}

function parseSource(rel: string, text: string): SourceText {
  const range = (m: RegExpMatchArray): Range => [m.index!, m.index! + m[0].length];
  return {
    rel,
    text,
    imports: [...text.matchAll(IMPORT_FROM)].map(m => ({ range: range(m), spec: m[4]!, typeOnly: Boolean(m[1]), names: readImportClause(m[2]!) })),
    reExports: [...text.matchAll(EXPORT_FROM)].map(m => ({
      range: range(m),
      spec: m[4]!,
      typeOnly: Boolean(m[1]),
      names: m[2]!.startsWith('*') ? [['*', /as\s+([\w$]+)/.exec(m[2]!)?.[1] ?? '*']] : readNames(m[2]!)
    })),
    importOnly: [...text.matchAll(IMPORT_ONLY)].map(range)
  };
}

const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\w])\/\/.*$/gm, '$1');

/** The same code with every text filled with "x", so an import or a tag in a code sample is gone. */
const withoutTexts = (text: string): string =>
  text.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, t => `${t[0]}${'x'.repeat(t.length - 2)}${t[0]}`);

/** Where `<Name ...>` and `</Name>` stand, without type arguments such as `useRef<Name>`. */
function readTags(source: { rel: string; text: string }, name: string): { ranges: Range[]; renders: boolean } {
  const ranges: Range[] = [];
  let renders = false;
  if (NO_JSX_FILE.test(source.rel)) return { ranges, renders };
  for (const m of source.text.matchAll(new RegExp(`<(/?)\\s*${escapeRe(name)}(?=([\\s/>]))`, 'g'))) {
    // "Hi<Name />" in a text is a tag; "Hi<Name>" could be a type argument
    if (!m[1] && m[2] === '>' && /[\w$]/.test(source.text[m.index - 1] ?? '')) continue;
    // useRef<Name | null>
    if (!m[1] && /^\s*[|&,[]/.test(source.text.slice(m.index + m[0].length, m.index + m[0].length + 80))) continue;
    ranges.push([m.index, m.index + m[0].length]);
    renders ||= !m[1];
  }
  return { ranges, renders };
}

/** Is the name used as something else than a type or a word in a text, outside `skip`? Then other code may render it. */
function usedAsValue(text: string, name: string, skip: readonly Range[], own = false): boolean {
  for (const m of text.matchAll(new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, 'g'))) {
    const start = m.index, end = start + name.length;
    if (skip.some(([a, b]) => start >= a && end <= b)) continue;
    const before = text.slice(Math.max(0, start - 80), start), after = text.slice(end, end + 80);
    const prev = /([\w$]+|[^\s\w$])[ \t]*$/.exec(before)?.[1] ?? '';
    const next = /^[ \t]*([\w$]+|[^\s\w$])/.exec(after)?.[1] ?? '';
    if (prev === '.' || prev === 'typeof') continue;
    if (own && ['function', 'class', 'const', 'let', 'var'].includes(prev)) continue;
    if (own && /^\.(?:displayName|propTypes|defaultProps)\s*=(?!=)/.test(after)) continue;
    // Words of a text, a path or a string
    if (/^[\w$]/.test(prev) && !KEYWORD_BEFORE.has(prev)) continue;
    if (/^[\w$]/.test(next) && !KEYWORD_AFTER.has(next)) continue;
    if (/['"`/*#@-]/.test(prev) || /['"`/*-]/.test(next)) continue;
    if (prev === '>' && next === '<' && !/=>\s*$/.test(before)) continue;
    if (next === ':' && (prev === '{' || prev === ',')) continue;
    return true;
  }
  return false;
}

interface PathAlias { pattern: string; targets: string[] }

/** `paths` and `baseUrl` of the project's own TypeScript or JavaScript config, as project-relative targets. */
function readAliases(projectDir: string): { aliases: PathAlias[]; baseUrls: string[] } {
  const byPattern = new Map<string, string[]>();
  const baseUrls = new Set<string>();
  const seen = new Set<string>();
  const read = (file: string, depth: number): void => {
    if (depth > 5 || seen.has(file)) return;
    seen.add(file);
    let config: Record<string, unknown>;
    try {
      config = JSON.parse(stripJsonComments(fs.readFileSync(file, 'utf8')).replace(/,(\s*[}\]])/g, '$1')) as Record<string, unknown>;
    } catch {
      return;
    }
    const dir = path.dirname(file);
    const options = (config['compilerOptions'] ?? {}) as { baseUrl?: unknown; paths?: unknown };
    const base = typeof options.baseUrl === 'string' ? path.resolve(dir, options.baseUrl) : null;
    if (base) baseUrls.add(slash(path.relative(projectDir, base)));
    for (const [pattern, targets] of Object.entries((options.paths ?? {}) as Record<string, unknown>)) {
      const list = Array.isArray(targets)
        ? targets.filter((t): t is string => typeof t === 'string').map(t => slash(path.relative(projectDir, path.resolve(base ?? dir, t))))
        : [];
      const known = byPattern.get(pattern);
      // Two configs that say different things: not resolved
      byPattern.set(pattern, known && known.join('\n') !== list.join('\n') ? [] : list);
    }
    const parents = Array.isArray(config['extends']) ? config['extends'] : [config['extends']];
    const references = Array.isArray(config['references']) ? config['references'].map(r => (r as { path?: unknown })?.path) : [];
    for (const next of [...parents, ...references]) {
      if (typeof next !== 'string' || !next.startsWith('.')) continue;
      const target = path.resolve(dir, next);
      read(fs.existsSync(target) && fs.statSync(target).isDirectory() ? path.join(target, 'tsconfig.json') : target.endsWith('.json') ? target : `${target}.json`, depth + 1);
    }
  };
  for (const name of ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json']) read(path.join(projectDir, name), 0);
  const aliases = [...byPattern].map(([pattern, targets]) => ({ pattern, targets }));
  // The longest text before the `*` wins, as in TypeScript
  aliases.sort((a, b) => b.pattern.split('*')[0]!.length - a.pattern.split('*')[0]!.length);
  return { aliases, baseUrls: [...baseUrls] };
}

/** Part of a workspace above it? Then other packages may use the component too, and they aren't read. */
function insideWorkspace(projectDir: string): boolean {
  for (let dir = projectDir; ;) {
    if (fs.existsSync(path.join(dir, '.git'))) return false;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
    let pkg: { workspaces?: unknown } | null = null;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { workspaces?: unknown };
    } catch {
      // No package.json here
    }
    if (pkg?.workspaces || workspacePatterns(dir, null).length > 0) return true;
  }
}

interface ProjectSources {
  sources: SourceText[];
  templates: { rel: string; text: string }[];
  resolve: (fromRel: string, spec: string) => Resolved;
}

/** Every source file of the project, or null when that is too much or part of it can't be read. */
function readSources(projectDir: string, over: () => boolean, maxFiles: number, maxBytes: number): ProjectSources | null {
  const sources: SourceText[] = [];
  const templates: { rel: string; text: string }[] = [];
  const files = new Set<string>();
  const packages = new Set<string>();
  const ownPackages = new Set<string>();
  let bytes = 0;

  const readPackage = (file: string): boolean => {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (typeof pkg['name'] === 'string') ownPackages.add(pkg['name']);
      for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const name of Object.keys((pkg[key] ?? {}) as Record<string, unknown>)) packages.add(name);
      }
      return true;
    } catch {
      return false;
    }
  };

  const walk = (relDir: string): boolean => {
    if (over()) return false;
    for (const entry of fs.readdirSync(path.join(projectDir, relDir), { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name) || (!relDir && SKIP_TOP_DIRS.has(entry.name))) continue;
      if (entry.isDirectory()) {
        if (!walk(rel)) return false;
        continue;
      }
      if (entry.isSymbolicLink()) {
        // A linked folder or file can be used under two names
        const target = fs.statSync(path.join(projectDir, rel), { throwIfNoEntry: false });
        if (target?.isDirectory() || SOURCE_FILE.test(entry.name)) return false;
        continue;
      }
      if (entry.name === 'package.json' && !readPackage(path.join(projectDir, rel))) return false;
      const isSource = SOURCE_FILE.test(entry.name) && !TYPES_FILE.test(entry.name);
      if (!isSource && !TEMPLATE_FILE.test(entry.name)) continue;
      if (files.size + templates.length >= maxFiles) return false;
      const text = fs.readFileSync(path.join(projectDir, rel), 'utf8');
      bytes += text.length;
      if (bytes > maxBytes) return false;
      if (!isSource) {
        templates.push({ rel, text });
        continue;
      }
      files.add(rel);
      if (!TEST_FILE.test(rel)) sources.push(parseSource(rel, text));
    }
    return true;
  };
  try {
    if (!walk('')) return null;
  } catch {
    return null;
  }

  const { aliases, baseUrls } = readAliases(projectDir);
  const builtins = new Set(builtinModules);
  const onDisk = (rel: string): string | null => {
    const base = path.posix.normalize(rel).replace(/\/$/, '');
    if (files.has(base)) return base;
    // TypeScript projects may write "./Card.js" for Card.tsx
    const asWritten = /\.([cm]?)jsx?$/.exec(base);
    const stem = asWritten ? base.slice(0, asWritten.index) : null;
    const candidates = [
      ...RESOLVE_EXTENSIONS.map(ext => `${base}${ext}`),
      ...(stem ? [`${stem}.${asWritten![1]}ts`, `${stem}.tsx`] : []),
      ...RESOLVE_EXTENSIONS.map(ext => (base === '.' ? `index${ext}` : `${base}/index${ext}`))
    ];
    return candidates.find(c => files.has(c)) ?? null;
  };
  const resolveNew = (fromDir: string, spec: string): Resolved => {
    const bare = spec.replace(/[?#].*$/, '') || spec;
    const found = (rel: string): Resolved => {
      const file = onDisk(rel);
      return file ? { file } : ASSET.test(bare) ? 'asset' : 'unknown';
    };
    if (/^\.{1,2}(?:\/|$)/.test(bare)) return found(path.posix.join(fromDir, bare));
    if (bare.startsWith('/')) return found(bare.slice(1));
    for (const { pattern, targets } of aliases) {
      const [head, tail] = pattern.split('*') as [string, string | undefined];
      const fits = tail === undefined ? bare === head : bare.startsWith(head) && bare.endsWith(tail) && bare.length >= head.length + tail.length;
      if (!fits) continue;
      const middle = tail === undefined ? '' : bare.slice(head.length, bare.length - tail.length);
      const hit = targets.map(t => found(t.replace('*', () => middle))).find(r => r !== 'unknown');
      if (hit) return hit;
      // "*": ["./src/*"] also matches every package
      if (head !== '') return 'unknown';
    }
    if (bare.startsWith('node:') || bare.startsWith('virtual:')) return 'package';
    const name = bare.split('/').slice(0, bare.startsWith('@') ? 2 : 1).join('/');
    if (ownPackages.has(name)) return 'unknown';
    if (packages.has(name) || builtins.has(name)) return 'package';
    for (const base of baseUrls) {
      const hit = found(path.posix.join(base, bare));
      if (hit !== 'unknown') return hit;
    }
    return ASSET.test(bare) ? 'asset' : 'unknown';
  };
  const cache = new Map<string, Resolved>();
  const resolve = (fromRel: string, spec: string): Resolved => {
    const dir = path.posix.dirname(fromRel);
    const key = /^\.{1,2}(?:\/|$)/.test(spec) ? `${dir}\0${spec}` : `\0${spec}`;
    let hit = cache.get(key);
    if (!hit) cache.set(key, hit = resolveNew(dir, spec));
    return hit;
  };
  return { sources, templates, resolve };
}

/** The components a file exports: the name in the file, and the names other files import it by. */
function exportedComponents(source: SourceText): { exported: Map<string, Set<string>>; ranges: Range[] } {
  const exported = new Map<string, Set<string>>();
  const ranges: Range[] = [];
  const add = (local: string, as: string) => {
    if (/^[A-Z]/.test(local)) exported.set(local, (exported.get(local) ?? new Set()).add(as));
  };
  for (const m of source.text.matchAll(/(?<![\w$.])export\s+(default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function|class|const|let|var)\s+([A-Z][\w$]*)/g)) {
    add(m[2]!, m[1] ? 'default' : m[2]!);
  }
  for (const m of source.text.matchAll(/(?<![\w$.])export\s+default\s+([A-Z][\w$]*)[ \t]*(?=;|\r?\n|$)/g)) {
    add(m[1]!, 'default');
    ranges.push([m.index, m.index + m[0].length]);
  }
  for (const m of source.text.matchAll(/(?<![\w$.])export\s*\{([^}]*)\}(?!\s*from\b)/g)) {
    for (const [local, as] of readNames(m[1]!)) add(local, as);
    ranges.push([m.index, m.index + m[0].length]);
  }
  return { exported, ranges };
}

/** The files that render `component` of `home`, or null when a use can't be followed. */
function placesOf(project: ProjectSources, home: SourceText, component: string, exportNames: ReadonlySet<string>, ownRanges: readonly Range[]): { places: Set<string>; followed: Set<string> } | null {
  const { sources, templates, resolve } = project;
  const ownTags = readTags(home, component);
  if (ownTags.renders || usedAsValue(home.text, component, ownRanges, true)) return null;
  // Again without the comments: one next to a value hides it
  const plainHome = parseSource(home.rel, withoutComments(home.text));
  if (usedAsValue(plainHome.text, component, exportedComponents(plainHome).ranges, true)) return null;

  // Every file it can be imported from, and the names it has there
  const reachable = new Map<string, Set<string>>([[home.rel, new Set(exportNames)]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const source of sources) {
      for (const link of source.reExports) {
        if (link.typeOnly) continue;
        const target = resolve(source.rel, link.spec);
        const names = typeof target === 'object' ? reachable.get(target.file) : undefined;
        if (!names) continue;
        for (const [from, as] of link.names) {
          if (from === '*' && as !== '*') return null;
          for (const name of from === '*' ? [...names].filter(n => n !== 'default') : names.has(from) ? [as] : []) {
            const known = reachable.get(source.rel) ?? new Set<string>();
            if (known.has(name)) continue;
            reachable.set(source.rel, known.add(name));
            grew = true;
          }
        }
      }
    }
  }
  const allNames = new Set([component, ...[...reachable.values()].flatMap(names => [...names])]);
  const declaresIt = new RegExp(`(?<![\\w$.])(?:function\\*?|class|const|let|var)\\s+${escapeRe(component)}(?![\\w$])`);
  const wordOf = (rel: string) => path.posix.basename(rel.replace(/\/index\.[^/]+$/, '')).replace(/\..*$/, '').toLowerCase();
  const homeWord = wordOf(home.rel);
  const anyWord = [...reachable.keys()].map(wordOf);

  for (const t of templates) {
    if (new RegExp(`(?<![\\w$])${escapeRe(component)}(?![\\w$])`).test(t.text) || anyWord.some(word => t.text.toLowerCase().includes(word))) return null;
  }

  const places = new Set<string>(), followed = new Set<string>();
  for (const source of sources) {
    const { rel, text } = source;
    const links = [...source.imports, ...source.reExports];
    const statements = [...links.map(l => l.range), ...source.importOnly];
    if (source !== home && declaresIt.test(text)) return null;

    // import('./Card'), require('./Card'), and any other text that names one of its files
    for (const m of text.matchAll(QUOTED_WORD)) {
      const word = m[2]!;
      if (statements.some(([a, b]) => m.index >= a && m.index < b)) continue;
      if (!/[./@~#]/.test(word)) continue;
      // '.' and '/' are mostly just characters; as a module they are the folder's index file
      if (/^[./]+$/.test(word) && !/(?:import|require)\s*\(\s*['"`]$/.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
      const target = resolve(rel, word);
      if (typeof target === 'object' && reachable.has(target.file)) return null;
    }
    // import('@/Card') by an alias nothing explains, and import('./sections/' + name)
    for (const m of text.matchAll(LOADER_TEXT)) {
      if ((m[3] !== ')' && m[3] !== ',') || resolve(rel, m[2]!) === 'unknown') return null;
    }
    // import(`./sections/${name}`) and import.meta.glob('./sections/*.tsx') can reach what is under ./sections/
    const starts: string[] = [];
    for (const m of text.matchAll(LOADER_CALL)) starts.push(m[1]?.slice(1) ?? '');
    for (const m of text.matchAll(GLOB_CALL)) {
      const patterns = [...m[1]!.matchAll(/(['"`])([^'"`\n]*)\1/g)].map(p => p[2]!).filter(p => p.includes('/') && !p.startsWith('!') && !ASSET.test(p));
      if (!/['"`]/.test(m[1]!)) return null;
      starts.push(...patterns.map(p => p.split(/[*{(?[]/)[0]!));
    }
    for (const start of starts) {
      const under = start.startsWith('/') ? start.slice(1) : /^\.{1,2}\//.test(start) ? path.posix.join(path.posix.dirname(rel), start) : null;
      if (under === null || under.startsWith('..')) return null;
      if ([...reachable.keys()].some(file => under === './' || under === '' || file.startsWith(under))) return null;
    }

    const locals = new Set<string>();
    for (const link of links) {
      const target = resolve(rel, link.spec);
      if (link.typeOnly) {
        if (isReachable(target, reachable)) followed.add(rel);
        continue;
      }
      const isImport = source.imports.includes(link);
      if (typeof target === 'object') {
        const names = reachable.get(target.file);
        if (names && isImport) {
          followed.add(rel);
          for (const [from, as] of link.names) {
            if (from === '*') return null;
            if (names.has(from)) locals.add(as);
            else if (as === component) return null;
          }
          continue;
        }
      } else if (target === 'unknown') {
        const spec = link.spec.toLowerCase();
        if (link.names.some(([from]) => from === '*' || from === 'default' || allNames.has(from)) || spec.includes(homeWord)) return null;
      }
      // Something else with its name: Blink knows a component by its name only
      if (link.names.some(([, as]) => as === component) && !isReachable(target, reachable)) return null;
    }
    if (source !== home && !locals.has(component) && readTags(source, component).renders) return null;

    if (locals.size === 0) continue;
    const plain = parseSource(rel, withoutComments(text));
    const code = parseSource(rel, withoutTexts(plain.text));
    const importsIt = (source: SourceText, local: string) => source.imports.some(l => l.names.some(([, as]) => as === local));
    let renders = false;
    for (const local of locals) {
      if (!importsIt(plain, local) || !importsIt(code, local)) return null;
      const tags = readTags(source, local);
      if (usedAsValue(text, local, [...links.map(l => l.range), ...tags.ranges])) return null;
      // Again without the comments: one next to a value hides it
      const plainTags = readTags(plain, local);
      if (usedAsValue(plain.text, local, [...[...plain.imports, ...plain.reExports].map(l => l.range), ...plainTags.ranges])) return null;
      // Only in a comment or a text, or not clear which
      if (tags.renders !== plainTags.renders || tags.renders !== readTags(code, local).renders) return null;
      renders ||= tags.renders;
    }
    if (!renders) continue;
    if (MAYBE_TEST_FILE.test(rel) || MAYBE_TEST_NAME.test(rel) || MAYBE_BUILD_FILE.test(rel)) return null;
    places.add(rel);
  }
  return { places, followed };
}

const isReachable = (target: Resolved, reachable: ReadonlyMap<string, Set<string>>): boolean =>
  typeof target === 'object' && reachable.has(target.file);

/** The files the code map says import or call a component, current or not; null without a map. */
function readMapImporters(projectDir: string): ((home: string, component: string) => Set<string>) | null {
  const graph = locateGraph(projectDir);
  if (!graph) return null;
  try {
    const data = JSON.parse(fs.readFileSync(graph.jsonPath, 'utf8')) as { nodes?: unknown; links?: unknown };
    if (!Array.isArray(data.nodes) || !Array.isArray(data.links)) return null;
    const isEntry = (e: unknown): e is Record<string, unknown> => typeof e === 'object' && e !== null;
    const nodes = data.nodes.filter(isEntry), links = data.links.filter(isEntry);
    return (home, component) => {
      const ids = new Set(nodes
        .filter(n => typeof n['source_file'] === 'string' && slash(n['source_file']) === home && (n['label'] === component || n['label'] === `${component}()`))
        .map(n => n['id']));
      return new Set(links
        .filter(l => ids.has(l['target']) && l['relation'] !== 'contains' && l['relation'] !== 're_exports' && typeof l['source_file'] === 'string')
        .map(l => slash(l['source_file'] as string)));
    };
  } catch {
    return null;
  }
}

/**
 * For the components these files export: name to number of places, only where the number is certain and
 * at least 2. `componentFiles` are project-relative with `/`.
 */
export function sharedComponentUsage(projectDir: string, componentFiles: readonly string[], options: SharedUsageOptions = {}): Record<string, number> {
  const homes = new Set(componentFiles.filter(f => SOURCE_FILE.test(f) && !TEST_FILE.test(f)));
  if (!homes.size || insideWorkspace(projectDir)) return {};
  const now = options.now ?? (() => performance.now());
  const deadline = now() + (options.maxMs ?? SHARED_USAGE_MAX_MS);
  const over = () => now() > deadline;
  const project = readSources(projectDir, over, options.maxFiles ?? SHARED_USAGE_MAX_FILES, options.maxBytes ?? SHARED_USAGE_MAX_BYTES);
  if (!project) return {};

  const counts: Record<string, number> = {};
  const uncertain = new Set<string>();
  let mapImporters: ReturnType<typeof readMapImporters> | undefined;
  let mapIsCurrent: boolean | undefined;
  for (const home of project.sources.filter(s => homes.has(s.rel))) {
    const { exported, ranges } = exportedComponents(home);
    for (const [component, exportNames] of exported) {
      if (over()) return {};
      const found = placesOf(project, home, component, exportNames, ranges);
      if (!found || found.places.size < 2) continue;
      if (mapImporters === undefined) mapImporters = readMapImporters(projectDir);
      const known = mapImporters?.(home.rel, component);
      // A file the map lists and the disk no longer has is not a use
      const missed = [...known ?? []].some(f => f !== home.rel && !found.followed.has(f) && project.sources.some(s => s.rel === f));
      // Asking git whether the map is current takes longer than the count, so only when the map knows more
      if (missed) mapIsCurrent ??= mapFreshness(projectDir).status === 'fresh';
      if ((missed && mapIsCurrent) || component in counts) uncertain.add(component);
      counts[component] = found.places.size;
    }
  }
  for (const name of uncertain) delete counts[name];
  return counts;
}
