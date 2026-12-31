import fs from 'node:fs';
import { createRequire } from 'node:module';
import { PRODUCT } from '@luci-dev/format';
import { findProjectRoot } from '@luci-dev/brain';
import { addressQuestions, terminalAnswers } from '../serve/addressQuestions.js';
import { readAllowedOrigins } from '../serve/allowedOrigins.js';
import { DEFAULT_PORT, EXTENSION_ID, startBridge } from '../serve/bridge.js';
import { isHelp, type Command } from '../context.js';
import { cliVersion } from '../version.js';
import { findAllToolbarTargets, findToolbarTarget, manualToolbarHelp, toolbarInstalledIn } from '../toolbarSetup.js';
import { offerToolbar } from './toolbar.js';
import { maybePromptForUpdate } from './upgrade.js';

export const SERVE_HELP = `serve [--port <n>] [--allow-extension <id>]
                        Connect the dev toolbar to this project (feedback and captures in ${PRODUCT.projectDir}/).
                        The app address you allowed and Luci's extension from the Chrome Web Store can connect.
                        Other web pages can't read or change your project.
                        --allow-extension adds a build you loaded yourself (its ID is in chrome://extensions)`;

/** The dev toolbar's browser script, from the @luci-dev/toolbar package; null until it is built. */
export function toolbarScriptPath(): string | null {
  try {
    const file = createRequire(import.meta.url).resolve('@luci-dev/toolbar/script');
    return fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

export const serveCommand: Command = async (args, ctx) => {
  if (isHelp(args)) {
    ctx.out(`Usage: ${PRODUCT.command} ${SERVE_HELP}`);
    return 0;
  }
  let port = DEFAULT_PORT;
  const extensionIds: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--port' && /^\d+$/.test(args[i + 1] ?? '')) port = Number(args[++i]);
    else if (/^--port=\d+$/.test(arg)) port = Number(arg.slice(7));
    else if (arg === '--allow-extension' || arg.startsWith('--allow-extension=')) {
      const id = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i] ?? '';
      if (!EXTENSION_ID.test(id)) {
        ctx.err(`Not an extension ID: ${id || '(none)'}. Copy it from chrome://extensions (32 letters, a to p).`);
        return 1;
      }
      extensionIds.push(id.toLowerCase());
    } else {
      ctx.err(`Unknown option: ${arg}\nUsage: ${PRODUCT.command} ${SERVE_HELP}`);
      return 1;
    }
  }
  if (port > 65535) { ctx.err(`Not a port: ${port}`); return 1; }

  if (ctx.isTTY) {
    await maybePromptForUpdate(ctx);
  }

  let bridge;
  const root = findProjectRoot(ctx.cwd).root;
  const questions = ctx.isTTY
    ? addressQuestions({ projectDir: root, read: ctx.ask ?? terminalAnswers(), out: ctx.out, err: ctx.err })
    : null;
  try {
    bridge = await startBridge({
      projectDir: root,
      port,
      version: cliVersion(),
      extensionIds,
      ...(questions ? { onUnknownAddress: questions.add } : {}),
      toolbarScript: () => { const f = toolbarScriptPath(); return f ? fs.readFileSync(f, 'utf8') : null; }
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      ctx.err(`Port ${port} is in use (maybe ${PRODUCT.command} serve is already running). Try \`${PRODUCT.command} serve --port ${port + 1}\`.`);
      return 1;
    }
    throw err;
  }

  ctx.out(`${PRODUCT.name} is connected to ${root}: ${bridge.url}`);
  if (!fs.existsSync(`${root}/${PRODUCT.projectDir}`)) ctx.out(`No ${PRODUCT.projectDir}/ here yet: run \`${PRODUCT.command} init\` first, or feedback cannot be saved.`);
  // The second chance to add the toolbar (missed or skipped at init): ask in a terminal, else say how
  const servedOn = Number(new URL(bridge.url).port);
  const installed = toolbarInstalledIn(ctx.cwd) || toolbarInstalledIn(root);
  if (installed) {
    ctx.out(`Dev toolbar: in ${installed.rel}. Open your app on this machine; Luci's button is in the bottom corner.`);
  } else if (ctx.isTTY && (findToolbarTarget(ctx.cwd) || findToolbarTarget(root))) {
    await offerToolbar({ ...ctx, cwd: findToolbarTarget(ctx.cwd) ? ctx.cwd : root }, servedOn);
  } else {
    const candidates = findAllToolbarTargets(ctx.cwd).length ? findAllToolbarTargets(ctx.cwd) : findAllToolbarTargets(root);
    const cmd = `${PRODUCT.command} toolbar${servedOn === DEFAULT_PORT ? '' : ` --port ${servedOn}`}`;
    if (candidates.length === 1) {
      ctx.out(`Warning: The dev toolbar is not in ${candidates[0]!.rel} yet. Nothing will appear on localhost until you add it.`);
      ctx.out(`Run \`${cmd}\`, or add this line by hand:`);
    } else if (candidates.length > 1) {
      ctx.out(`Warning: The dev toolbar is not in your app yet. Found multiple apps (${candidates.map(t => t.rel).join(', ')}); run \`${cmd}\` inside the app folder you want, or add this line by hand:`);
    } else {
      ctx.out(`Warning: The dev toolbar is not in your app yet. Add it with \`${cmd}\`, or by hand:`);
    }
    for (const line of manualToolbarHelp(servedOn).slice(1, 2)) ctx.out(line);
  }
  ctx.out(`Feedback goes to ${PRODUCT.projectDir}/feedback/, captures you save to ${PRODUCT.projectDir}/design/. Your agent reads them with ${PRODUCT.mcpServer}.`);
  if (!readAllowedOrigins(root).length) ctx.out(`No app address allowed yet. Open your app and answer here, or run \`${PRODUCT.command} toolbar allow <address>\`.`);
  ctx.out(`Your app and Luci's extension can connect${extensionIds.length ? ` (also the extension${extensionIds.length === 1 ? '' : 's'} you allowed: ${extensionIds.join(', ')})` : ''}. Other web pages can't read or change your project. Press Ctrl+C to stop.`);

  questions?.start();
  await new Promise<void>(resolve => {
    const stop = () => resolve();
    ctx.signal?.addEventListener('abort', stop, { once: true });
    if (!ctx.signal) {
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }
  });
  questions?.stop();
  await bridge.close();
  ctx.out('Stopped.');
  return 0;
};
