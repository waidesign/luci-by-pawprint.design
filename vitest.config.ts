import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

const BROWSER_SUITES = [
  'packages/capture/test/basket.test.ts',
  'packages/capture/test/blinkChangesUi.test.ts',
  'packages/capture/test/cascade.test.ts',
  'packages/capture/test/check.test.ts',
  'packages/capture/test/images.test.ts',
  'packages/capture/test/layout.test.ts',
  'packages/capture/test/loading.test.ts',
  'packages/capture/test/merge.test.ts',
  'packages/capture/test/onSpec.test.ts',
  'packages/capture/test/regressions.test.ts',
  'packages/capture/test/responsive.test.ts',
  'packages/capture/test/section.test.ts',
  'packages/capture/test/sites.test.ts',
  'packages/capture/test/states.test.ts',
  'packages/capture/test/toolbar.test.ts',
  'packages/toolbar/test/check.test.ts',
  'packages/toolbar/test/devToolbar.test.ts',
  'packages/toolbar/test/figma.test.ts',
  'packages/toolbar/test/figmaMetricsSection.test.ts',
  'packages/toolbar/test/layout.test.ts',
  'packages/toolbar/test/mobile.test.ts',
  'packages/toolbar/test/onSpec.test.ts',
  'packages/toolbar/test/responsive.test.ts',
  'packages/toolbar/test/teamFeedback.test.ts',
  'packages/feedback/test/anchor.test.ts',
  'packages/feedback/test/blink.test.ts',
  'packages/feedback/test/designRuleCheck.test.ts',
  'packages/feedback/test/feedback.test.ts',
  'packages/cli/test/toolbarSetup.test.ts'
];

const PROCESS_SUITES = [
  'packages/cli/test/doctor.test.ts',
  'packages/mcp/test/mcp.test.ts',
  'packages/cli/test/init.test.ts',
  'packages/cli/test/e2e-init.test.ts',
  'packages/cli/test/run.test.ts',
  'packages/cli/test/upgrade.test.ts',
  'packages/cli/test/capture.test.ts',
  'packages/cli/test/blinkContext.test.ts',
  'packages/extension/test/extension.test.ts',
  'packages/brain/test/agentGate.test.ts',
  'packages/brain/test/blinkHooks.test.ts',
  'packages/brain/test/codemap.test.ts',
  'packages/brain/test/crawl.test.ts',
  'packages/brain/test/updateChecker.test.ts'
];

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
          exclude: [...BROWSER_SUITES, ...PROCESS_SUITES],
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
