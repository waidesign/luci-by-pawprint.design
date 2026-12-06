import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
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
  },
  test: {
    testTimeout: 180_000,
    hookTimeout: 60_000,
    maxWorkers: 1,
    setupFiles: ['./test-setup.ts'],
    globalSetup: ['./test-global-setup.ts', './test-browser-setup.ts'],
    include: ['packages/*/test/**/*.perf.test.ts']
  }
});
