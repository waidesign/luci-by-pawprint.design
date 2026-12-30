/**
 * The number in "This changed because Card is used in N places.": right when every use can be followed,
 * and no number for everything else.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapFreshness, sharedComponentUsage } from '@luci-dev/brain';
import { tempProject } from './helpers.js';

const CARD = `import './Card.css';
export interface CardProps { title: string }
export function Card({ title }: CardProps) {
  return <article className="card"><h3>{title}</h3></article>;
}
`;
const uses = (name: string, from: string, clause = '{ Card }', tag = 'Card') =>
  `import ${clause} from '${from}';\nexport function ${name}() {\n  return <section><p>The shared Card, don't miss it</p><${tag} title="a" /><${tag} title="Card">b</${tag}></section>;\n}\n`;
const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'app', dependencies: { react: '19.0.0', 'react-dom': '19.0.0' }, devDependencies: { vite: '8.0.0' } }),
  'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.body).render(<App />);\n",
  'src/App.tsx': "import { One } from './pages/One';\nimport { Two } from './pages/Two';\nexport function App() { return <><One /><Two /></>; }\n",
  'src/components/Card.tsx': CARD,
  'src/components/Card.css': '.card { padding: 12px; }\n',
  'src/pages/One.tsx': uses('One', '../components/Card'),
  'src/pages/Two.tsx': uses('Two', '../components/Card')
};
const HOME = 'src/components/Card.tsx';
const count = (extra: Record<string, string> = {}, options = {}) => sharedComponentUsage(tempProject({ ...BASE, ...extra }), [HOME], options);

describe('shared component usage: the number is right', () => {
  it('counts the files that render the component, each once', () => {
    expect(count()).toEqual({ Card: 2 });
    expect(count({ 'src/pages/Three.tsx': uses('Three', '../components/Card') })).toEqual({ Card: 3 });
  });

  it('follows re-exports, also through a second file and under another name', () => {
    expect(count({
      'src/components/index.ts': "export { Card } from './Card';\n",
      'src/ui.ts': "export * from './components';\nexport { Card as Tile } from './components/index';\n",
      'src/pages/Three.tsx': uses('Three', '../components'),
      'src/pages/Four.tsx': uses('Four', '../ui', '{ Tile }', 'Tile')
    })).toEqual({ Card: 4 });
  });

  it('follows an alias of tsconfig.json or a config it refers to, and .js written for .tsx', () => {
    expect(count({
      'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
      'tsconfig.app.json': '{\n  // the app\n  "compilerOptions": { "paths": { "@/*": ["./src/*"], } }\n}',
      'src/pages/Three.tsx': uses('Three', '@/components/Card'),
      'src/pages/Four.tsx': uses('Four', '../components/Card.js')
    })).toEqual({ Card: 4 });
  });

  it('follows a renamed and a default import', () => {
    expect(count({
      [HOME]: `${CARD}export default Card;\n`,
      'src/pages/Three.tsx': uses('Three', '../components/Card', '{ Card as Panel }', 'Panel'),
      'src/pages/Four.tsx': uses('Four', '../components/Card', 'Anything', 'Anything')
    })).toEqual({ Card: 4 });
  });

  it('does not count tests, stories, type imports, imports without a name, unused imports or another component', () => {
    expect(count({
      'src/components/Card.test.tsx': uses('T', './Card'),
      'src/components/Card.stories.tsx': uses('S', './Card'),
      'src/types.ts': "import type { CardProps, Card } from './components/Card';\nexport type P = CardProps & typeof Card;\n",
      'src/pages/Unused.tsx': "import { Card } from '../components/Card';\nexport function Unused() { return <p>No Card here</p>; }\n",
      'src/setup.ts': "import './components/Card';\n",
      'src/pages/Other.tsx': "export function CardList() { return <ul />; }\nexport function Other() { return <CardList />; }\n"
    })).toEqual({ Card: 2 });
  });

  it('does not count a default export, a type or a text that a re-export or a .ts file only seems to pass on', () => {
    expect(count({
      [HOME]: CARD.replace('export function', 'export default function'),
      'src/components/Panel.tsx': 'export default function Panel() { return <p />; }\n',
      'src/components/index.ts': "export * from './Card';\nexport { default } from './Panel';\n",
      'src/pages/One.tsx': uses('One', '../components/Card', 'Card'),
      'src/pages/Two.tsx': uses('Two', '../components/Card', 'Card'),
      'src/pages/Three.tsx': uses('Three', '../components', 'Panel', 'Panel')
    })).toEqual({ Card: 2 });
  });

  it('still counts a file with a text, a comment and an apostrophe next to the tag', () => {
    expect(count({
      'src/pages/Three.tsx': "import { Card } from '../components/Card'; // the shared one\n/* two of them */\nexport function Three() {\n  const cls = `card ${1 + 1}`;\n  return <section className={cls}>\n    <p>Don't miss it</p>\n    {/* first */}\n    <Card title=\"a\" />\n  </section>;\n}\n"
    })).toEqual({ Card: 3 });
  });

  it("does not take the text '.' for an import of the folder's index file", () => {
    expect(count({
      'src/components/index.ts': "export { Card } from './Card';\n",
      'src/components/slug.ts': "export const slug = (s: string) => s.split('.').join('/');\n"
    })).toEqual({ Card: 2 });
  });

  it('goes down when a file is removed', () => {
    const dir = tempProject({ ...BASE, 'src/pages/Three.tsx': uses('Three', '../components/Card') });
    expect(sharedComponentUsage(dir, [HOME])).toEqual({ Card: 3 });
    fs.rmSync(path.join(dir, 'src/pages/Three.tsx'));
    expect(sharedComponentUsage(dir, [HOME])).toEqual({ Card: 2 });
    // One place is not "other places": the sentence without a number says it better
    fs.rmSync(path.join(dir, 'src/pages/Two.tsx'));
    expect(sharedComponentUsage(dir, [HOME])).toEqual({});
  });
});

describe('shared component usage: no number when a use cannot be followed', () => {
  const three = (code: string) => count({ 'src/pages/Three.tsx': code });
  const cases: [string, () => Record<string, number>][] = [
    ['a dynamic import', () => three("import { lazy } from 'react';\nconst Lazy = lazy(() => import('../components/Card'));\nexport function Three() { return <Lazy />; }\n")],
    ['a dynamic import of a file that re-exports it', () => count({ 'src/ui.ts': "export * from './components/Card';\n", 'src/pages/Three.tsx': "export const load = () => import('../ui');\n" })],
    ["a dynamic import of the folder's index file", () => count({ 'src/components/index.ts': "export { Card } from './Card';\n", 'src/components/load.ts': "export const load = () => import('.');\n" })],
    ['a dynamic import with a variable', () => three('export const load = (p: string) => import(p);\n')],
    ['a dynamic import of its folder', () => three('export const load = (p: string) => import(`../components/${p}.tsx`);\n')],
    ['a glob of its folder', () => three("export const all = import.meta.glob('../components/*.tsx');\n")],
    ['require', () => three("export const C = require('../components/Card').Card;\n")],
    ['a namespace import', () => three("import * as UI from '../components/Card';\nexport function Three() { return <UI.Card title=\"a\" />; }\n")],
    ['use as a value', () => three("import { Card } from '../components/Card';\nexport const map = { card: Card };\nexport function Three() { return <Card title=\"a\" />; }\n")],
    ['a wrapper around it', () => three("import { memo } from 'react';\nimport { Card } from '../components/Card';\nexport const Fast = memo(Card);\n")],
    ['a re-export after an import', () => count({ 'src/ui.ts': "import { Card } from './components/Card';\nexport { Card };\n" })],
    ['an alias no config explains', () => three(uses('Three', '~/components/Card'))],
    ['a default import from an alias no config explains', () => three(uses('Three', '~ui', 'Tile', 'Tile'))],
    ['another component with its name', () => three('function Card() { return <i />; }\nexport function Three() { return <Card />; }\n')],
    ['a component of a package with its name', () => three(uses('Three', 'react'))],
    ['a tag that no import explains', () => three('export function Three() { return <Card />; }\n')],
    ['a use only in a comment', () => three("import { Card } from '../components/Card';\nexport function Three() { return <p>{/* <Card /> */}</p>; }\n")],
    ['another component with its name, used as a value', () => three('export const Card = () => null;\nexport const all = [Card];\n')],
    ['a component of a package with its name, used as a value', () => three("import { Card } from 'react';\nexport const all = [Card];\n")],
    ['another component of the project imported by its name', () => count({ 'src/Tile.tsx': 'export function Tile() { return <i />; }\n', 'src/pages/Three.tsx': "import { Tile as Card } from '../Tile';\nexport const all = [Card];\n" })],
    ['another export of its own file imported by its name', () => count({ [HOME]: `${CARD}export function Row() { return <i />; }\n`, 'src/pages/Three.tsx': "import { Row as Card } from '../components/Card';\nexport const all = [Card];\n" })],
    ['a re-export as a namespace', () => count({ 'src/ui.ts': "export * as UI from './components/Card';\n" })],
    ['an import in a comment', () => three("// import { Card } from '../components/Card';\nexport function Three() { return <p />; }\n")],
    ['a glob made elsewhere', () => three('const where = dirs();\nexport const all = import.meta.glob(where);\n')],
    ['a use in another part of its own file', () => count({ [HOME]: `${CARD}export function Row() { return <Card title="a" />; }\n` })],
    ['a use in a folder that may be a test', () => count({ 'src/test/Page.tsx': uses('Page', '../components/Card') })],
    ['a dynamic import by an alias no config explains', () => three("export const load = () => import('@/components/Card');\n")],
    ['a dynamic import put together from a text and a variable', () => count({ 'src/components/index.ts': 'export const x = 1;\n', 'src/pages/Three.tsx': "export const load = (p: string) => import('../components/' + p);\n" })],
    ['use as a value next to a comment', () => three("import { Card } from '../components/Card';\nexport const map = {\n  card: Card // the default\n};\nexport const other = /* x */ Card;\n")],
    ['use as a value next to a comment, in its own file', () => count({ [HOME]: `${CARD}export const all = {\n  card: Card // the default\n};\n` })],
    ['use as a value after a keyword', () => three("import { Card } from '../components/Card';\nexport const pick = () => { return Card; };\n")],
    ['a code sample in a text', () => three("export const sample = `\nimport { Card } from '../components/Card';\nexport const Page = () => <Card />;\n`;\n")],
    ['an import that only a text uses', () => three("import { Card } from '../components/Card';\nexport const sample = '<Card />';\n")],
    ['a type argument in a union', () => three("import { useRef } from 'react';\nimport { Card } from '../components/Card';\nexport function Three() { return <p>{String(useRef<Card | null>(null))}</p>; }\n")],
    ['a type argument', () => three("import { useRef } from 'react';\nimport { Card } from '../components/Card';\nexport function Three() { return <p>{String(useRef<Card>(null))}</p>; }\n")],
    ['an alias two configs explain differently', () => count({ 'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }', 'tsconfig.app.json': '{ "compilerOptions": { "paths": { "@/*": ["./old/*"] } } }', 'old/components/Card.tsx': 'export default () => <p />;\n', 'src/pages/Three.tsx': uses('Three', '@/components/Card', 'Any', 'Any') })],
    ['a package of its own that may re-export it', () => count({ 'package.json': JSON.stringify({ name: 'app', workspaces: ['kit'], dependencies: { react: '19.0.0', '@x/kit': 'workspace:*' } }), 'kit/package.json': JSON.stringify({ name: '@x/kit' }), 'kit/index.ts': "export { Card as Tile } from '../src/components/Card';\n", 'src/pages/Three.tsx': uses('Three', '@x/kit', '{ Tile }', 'Tile') })],
    ['a .vue file that names its file only', () => count({ 'src/pages/Three.vue': "<script setup>import Tile from '../components/card.tsx'</script><template><Tile /></template>\n" })],
    ['a .svelte file that uses it by another name', () => count({ 'src/ui.ts': "export { Card as Tile } from './components/Card';\n", 'src/pages/Three.svelte': "<script>import { Tile } from '../ui'</script><Tile />\n" })],
    ...['__fixtures__/Page.tsx', '__test__/Page.tsx', '__stories__/Page.tsx', 'spec/Page.tsx', 'playwright/Page.tsx', 'storybook/Page.tsx', 'test-utils/Page.tsx', 'storybook-static/Page.jsx', 'pages/dist/Page.jsx', 'Card.e2e.tsx', 'Card.fixture.tsx', 'Card.mock.tsx', 'Card.ct.tsx', 'Card-test.tsx', 'Card_test.tsx', 'CardStories.tsx', 'setupTests.tsx']
      .map((file): [string, () => Record<string, number>] => [`a use in src/${file}, which may be a test or a build`, () => count({ [`src/${file}`]: uses('Page', path.posix.relative(path.posix.dirname(`src/${file}`), 'src/components/Card').replace(/^(?!\.)/, './')) })]),
    ['an .mdx page that names it', () => count({ 'src/docs.mdx': "import { Card } from './components/Card'\n\n<Card />\n" })]
  ];
  it.each(cases)('%s', (_name, run) => {
    expect(run()).toEqual({});
  });

  it('too many files, too many bytes, or too much time', () => {
    const files = Object.keys(BASE).filter(f => f.endsWith('.tsx')).length;
    expect(count({}, { maxFiles: files })).toEqual({ Card: 2 });
    expect(count({}, { maxFiles: files - 1 })).toEqual({});
    expect(count({}, { maxBytes: 200 })).toEqual({});
    let clock = 0;
    expect(count({}, { maxMs: 5, now: () => (clock += 2) })).toEqual({});
  });

  it('a linked folder, where the same file has two names', () => {
    const dir = tempProject(BASE);
    fs.symlinkSync(path.join(dir, 'src/pages'), path.join(dir, 'src/linked'), 'junction');
    expect(sharedComponentUsage(dir, [HOME])).toEqual({});
  });

  it('part of a workspace, where other packages may use it', () => {
    const root = tempProject(Object.fromEntries(Object.entries(BASE).map(([f, t]) => [`packages/app/${f}`, t])));
    expect(sharedComponentUsage(path.join(root, 'packages/app'), [HOME])).toEqual({ Card: 2 });
    fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    expect(sharedComponentUsage(path.join(root, 'packages/app'), [HOME])).toEqual({});
  });
});

describe('shared component usage and the code map', () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Luci Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, stdio: 'pipe', encoding: 'utf8' }).trim();
  /** A map in Graphify's format in which these files import and call Card. */
  const mapped = (importers: string[]) => {
    const dir = tempProject({ ...BASE, 'src/pages/Three.tsx': 'export function Three() { return <p />; }\n' });
    git(dir, 'init', '-q');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'app');
    fs.mkdirSync(path.join(dir, 'graphify-out'));
    fs.writeFileSync(path.join(dir, 'graphify-out', 'graph.json'), JSON.stringify({
      built_at_commit: git(dir, 'rev-parse', 'HEAD'),
      nodes: [{ id: 'card', label: 'Card()', source_file: HOME }, ...importers.map(f => ({ id: f, label: path.basename(f), source_file: f }))],
      links: importers.map(f => ({ source: f, target: 'card', relation: 'imports', source_file: f }))
    }));
    return dir;
  };
  const later = (dir: string, file: string) => {
    const at = new Date(fs.statSync(path.join(dir, 'graphify-out', 'graph.json')).mtimeMs + 5000);
    fs.utimesSync(path.join(dir, file), at, at);
  };

  it('a current map that agrees keeps the number, also when it still lists a removed file', () => {
    expect(sharedComponentUsage(mapped(['src/pages/One.tsx', 'src/pages/Two.tsx']), [HOME])).toEqual({ Card: 2 });
    const dir = mapped(['src/pages/One.tsx', 'src/pages/Two.tsx', 'src/pages/Three.tsx']);
    fs.rmSync(path.join(dir, 'src/pages/Three.tsx'));
    expect(mapFreshness(dir).status).toBe('fresh');
    expect(sharedComponentUsage(dir, [HOME])).toEqual({ Card: 2 });
  });

  it('a map with empty entries is read without an error', () => {
    const dir = mapped(['src/pages/One.tsx', 'src/pages/Two.tsx']);
    const file = path.join(dir, 'graphify-out', 'graph.json');
    const map = JSON.parse(fs.readFileSync(file, 'utf8')) as { nodes: unknown[]; links: unknown[] };
    fs.writeFileSync(file, JSON.stringify({ ...map, nodes: [null, 1, ...map.nodes], links: [null, 'x', ...map.links] }));
    expect(sharedComponentUsage(dir, [HOME])).toEqual({ Card: 2 });
  });

  it('a current map that knows one more file takes the number away', () => {
    expect(sharedComponentUsage(mapped(['src/pages/One.tsx', 'src/pages/Two.tsx', 'src/pages/Three.tsx']), [HOME])).toEqual({});
  });

  it('a stale map is not used: the number comes from the files as they are now', () => {
    const dir = mapped(['src/pages/One.tsx', 'src/pages/Two.tsx', 'src/pages/Three.tsx']);
    fs.appendFileSync(path.join(dir, 'src/pages/Three.tsx'), '// changed\n');
    later(dir, 'src/pages/Three.tsx');
    expect(mapFreshness(dir).status).toBe('stale');
    expect(sharedComponentUsage(dir, [HOME])).toEqual({ Card: 2 });
  });
});
