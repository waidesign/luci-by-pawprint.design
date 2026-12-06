import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const ROOT_DIR = fileURLToPath(new URL('.', import.meta.url));
const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

const BROWSER_HELPER_LAUNCH_RE = /\bimport\s+\{[^}]*\blaunch\b[^}]*\}\s+from\s+['"][^'"]*\/?browser(?:\.js)?['"]/;
const BROWSER_HELPER_SITES_RE = /\bimport\s+\{[^}]*\bserveSites\b[^}]*\}\s+from\s+['"][^'"]*\/?browser(?:\.js)?['"]/;
const PROCESS_IMPORT_RE = /\bfrom\s+['"](?:(?:node:)?child_process|@modelcontextprotocol\/sdk\/client\/stdio(?:\.js)?)['"]/;

function discoverTestSuites(): { browserSuites: string[]; processSuites: string[] } {
  const packagesDir = path.join(ROOT_DIR, 'packages');
  const browserSuites: string[] = [];
  const processSuites: string[] = [];

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.test.ts') && !entry.name.endsWith('.perf.test.ts')) {
        const rel = path.relative(ROOT_DIR, full).replace(/\\/g, '/');
        const content = fs.readFileSync(full, 'utf8');
        if (entry.name.endsWith('.browser.test.ts') || BROWSER_HELPER_LAUNCH_RE.test(content)) {
          browserSuites.push(rel);
        } else if (
          entry.name.endsWith('.process.test.ts')
          || PROCESS_IMPORT_RE.test(content)
          || BROWSER_HELPER_SITES_RE.test(content)
        ) {
          processSuites.push(rel);
        }
      }
    }
  };

  for (const pkgEntry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkgEntry.isDirectory()) continue;
    const testDir = path.join(packagesDir, pkgEntry.name, 'test');
    if (fs.existsSync(testDir)) walk(testDir);
  }

  browserSuites.sort();
  processSuites.sort();
  return { browserSuites, processSuites };
}

const { browserSuites: BROWSER_SUITES, processSuites: PROCESS_SUITES } = discoverTestSuites();

const resolveConfig = {
  // Tests run against the TypeScript sources, so no build is needed first
  // Exact matches, so the subpath "@luci/format/capture" is not caught by "@luci/format"
  alias: [
    { find: /^@(luci|luci-dev)\/format\/capture$/, replacement: fileURLToPath(new URL('./packages/format/src/capture/index.ts', import.meta.url)) },
    { find: /^@(luci|luci-dev)\/format\/feedback$/, replacement: fileURLToPath(new URL('./packages/format/src/feedback/index.ts', import.meta.url)) },
    { find: /^@(luci|luci-dev)\/format\/figma$/, replacement: fileURLToPath(new URL('./packages/format/src/figma/index.ts', import.meta.url)) },
    { find: /^@(luci|luci-dev)\/format$/, replacement: pkg('format') },
    { find: /^@(luci|luci-dev)\/brain$/, replacement: pkg('brain') },
    { find: /^@(luci|luci-dev)\/skills$/, replacement: pkg('skills') },
    { find: /^@(luci|luci-dev)\/ui$/, replacement: pkg('ui') },
    { find: /^@(luci|luci-dev)\/capture$/, replacement: pkg('capture') },
    { find: /^@(luci|luci-dev)\/feedback$/, replacement: pkg('feedback') },
    { find: /^@(luci|luci-dev)\/toolbar$/, replacement: pkg('toolbar') },
    { find: /^@(luci|luci-dev)\/capture\/states$/, replacement: fileURLToPath(new URL('./packages/capture/src/states.ts', import.meta.url)) }
  ]
};

const sharedTest = {
  testTimeout: 30_000,
  hookTimeout: 60_000,
  // GitHub's shared macOS runners are slower and busier than a desktop: a browser test that loses a
  // timing race there gets two more tries. Never locally, so a flaky test still shows up on your machine
  retry: process.env['CI'] ? 2 : 0,
  setupFiles: ['./test-setup.ts']
};

export default defineConfig({
  resolve: resolveConfig,
  test: {
    ...sharedTest,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts'],
          exclude: ['packages/*/test/**/*.perf.test.ts', ...BROWSER_SUITES, ...PROCESS_SUITES],
          globalSetup: ['./test-global-setup.ts'],
          sequence: { groupOrder: 0 }
        }
      },
      {
        extends: true,
        test: {
          name: 'browser',
          include: BROWSER_SUITES,
          maxWorkers: 3,
          globalSetup: ['./test-global-setup.ts', './test-browser-setup.ts'],
          sequence: { groupOrder: 1 }
        }
      },
      {
        extends: true,
        test: {
          name: 'process',
          include: PROCESS_SUITES,
          maxWorkers: 3,
          globalSetup: ['./test-global-setup.ts'],
          sequence: { groupOrder: 1 }
        }
      }
    ]
  }
});
