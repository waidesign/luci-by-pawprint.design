/**
 * `luci serve`'s bridge for tests whose pages run on any free local port: it answers every page on
 * this machine, as if the person had allowed its address. What `luci serve` really allows is tested
 * against src/serve/bridge.ts itself, in serveAccess.test.ts.
 */
import { startBridge as startRealBridge, type Bridge, type BridgeOptions } from '../src/serve/bridge.js';

export * from '../src/serve/bridge.js';

export const startBridge = (options: BridgeOptions): Promise<Bridge> => startRealBridge({ ...options, testLocalPages: true });
