import { PRODUCT } from '@luci-dev/format';
import {
  getUpdateStatus,
  readUpdatePreferences,
  runCliUpgrade,
  writeUpdatePreferences,
  type UpdateStatus
} from '@luci-dev/brain';
import { isHelp, type CliContext, type Command } from '../context.js';
import { createLineAsker } from '../onboarding.js';
import { cliVersion } from '../version.js';

export const UPGRADE_HELP = `upgrade [--check] [--notes] [--yes] [--auto on|off] [--check-updates on|off]
                        Check for a newer version of ${PRODUCT.name}, view release notes, upgrade the CLI, or toggle auto-update.`;

function parseOnOff(val: string | undefined): boolean | null {
  const v = (val ?? '').trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === 'yes' || v === '1') return true;
  if (v === 'off' || v === 'false' || v === 'no' || v === '0') return false;
  return null;
}

function printReleaseNotes(ctx: CliContext, status: UpdateStatus): void {
  if (status.releaseNotes) {
    ctx.out('\nWhat\'s new:');
    for (const line of status.releaseNotes.split('\n').slice(0, 8)) {
      ctx.out(`  ${line}`);
    }
  }
  ctx.out(`Release notes: ${status.releaseUrl}`);
}

/**
 * Check for a newer Luci CLI before starting an interactive command (`luci serve`, `luci init`).
 * - Uses the 24h local cache so normal startups add ~0ms.
 * - If auto-update is On (opt-in) and this is a global install, upgrades automatically.
 * - If interactive (TTY) and not dismissed for this version, prints highlights and asks `[Y/n/skip]`.
 * - Never blocks or throws when offline or in non-TTY / test environments.
 */
export async function maybePromptForUpdate(ctx: CliContext): Promise<{ upgraded: boolean }> {
  const prefs = readUpdatePreferences();
  if (!prefs.check) return { upgraded: false };
  // Never block non-interactive runs on a network request; use cache only unless TTY or test fetchImpl
  const status = await getUpdateStatus({
    currentVersion: cliVersion(),
    cacheOnly: !ctx.isTTY && !ctx.fetchImpl,
    timeoutMs: 1500,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    ...(ctx.entryFile ? { entryFile: ctx.entryFile } : {})
  });
  if (!status.updateAvailable || !status.latestVersion || status.dismissed) {
    return { upgraded: false };
  }

  // Opt-in auto-update
  if (status.preferences.auto && status.install.canSelfUpdate) {
    ctx.out(`Updating ${PRODUCT.name} from ${status.currentVersion} to ${status.latestVersion} (auto-update is on)…`);
    const res = runCliUpgrade({
      targetVersion: status.latestVersion,
      ...(ctx.entryFile ? { entryFile: ctx.entryFile } : {}),
      ...(ctx.upgradeRunner ? { runner: ctx.upgradeRunner } : {})
    });
    if (res.ok) {
      ctx.out(res.message);
      return { upgraded: true };
    }
    ctx.out(res.message);
    return { upgraded: false };
  }

  ctx.out(`\n${PRODUCT.name} ${status.latestVersion} is available (you have ${status.currentVersion}).`);
  printReleaseNotes(ctx, status);

  if (!ctx.isTTY && !ctx.ask) {
    ctx.out(`Run \`${PRODUCT.command} upgrade\` (or \`${status.install.command}\`) to update.\n`);
    return { upgraded: false };
  }

  const asker = ctx.ask ? null : createLineAsker();
  try {
    const prompt = status.install.canSelfUpdate
      ? `Update ${PRODUCT.name} to ${status.latestVersion} now? [Y/n/skip] `
      : `Dismiss this notice for ${status.latestVersion}? [y/N] `;
    const answer = String((await (ctx.ask ?? asker!.ask)(prompt)) ?? '').trim().toLowerCase();
    if (!status.install.canSelfUpdate) {
      if (answer === 'y' || answer === 'yes') {
        writeUpdatePreferences({ dismissedVersion: status.latestVersion });
        ctx.out(`Skipped notice for ${status.latestVersion}.\n`);
      }
      return { upgraded: false };
    }
    if (answer === 'skip' || answer === 's') {
      writeUpdatePreferences({ dismissedVersion: status.latestVersion });
      ctx.out(`Skipped ${status.latestVersion}. You can still update anytime with \`${PRODUCT.command} upgrade\`.\n`);
      return { upgraded: false };
    }
    if (answer === '' || answer === 'y' || answer === 'yes') {
      ctx.out(`Updating ${PRODUCT.name} to ${status.latestVersion}…`);
      const res = runCliUpgrade({
        targetVersion: status.latestVersion,
        ...(ctx.entryFile ? { entryFile: ctx.entryFile } : {}),
        ...(ctx.upgradeRunner ? { runner: ctx.upgradeRunner } : {})
      });
      ctx.out(res.message);
      if (res.error) ctx.err(res.error);
      ctx.out('');
      return { upgraded: res.ok };
    }
    ctx.out('');
    return { upgraded: false };
  } finally {
    asker?.close();
  }
}

export const upgradeCommand: Command = async (args, ctx) => {
  if (isHelp(args)) {
    ctx.out(`Usage: ${PRODUCT.command} ${UPGRADE_HELP}`);
    return 0;
  }

  let checkOnly = false;
  let notesOnly = false;
  let yes = false;
  let setAuto: boolean | null = null;
  let setCheck: boolean | null = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--check' || a === 'check') checkOnly = true;
    else if (a === '--notes' || a === 'notes') notesOnly = true;
    else if (a === '--yes' || a === '-y') yes = true;
    else if (a === '--auto' || a.startsWith('--auto=')) {
      const val = a === '--auto' ? args[++i] : a.slice('--auto='.length);
      const parsed = parseOnOff(val);
      if (parsed === null) {
        ctx.err(`Expected --auto on|off, got "${val ?? ''}".`);
        return 1;
      }
      setAuto = parsed;
    } else if (a === '--check-updates' || a.startsWith('--check-updates=')) {
      const val = a === '--check-updates' ? args[++i] : a.slice('--check-updates='.length);
      const parsed = parseOnOff(val);
      if (parsed === null) {
        ctx.err(`Expected --check-updates on|off, got "${val ?? ''}".`);
        return 1;
      }
      setCheck = parsed;
    } else {
      ctx.err(`Unknown option for upgrade: ${a}\nUsage: ${PRODUCT.command} ${UPGRADE_HELP}`);
      return 1;
    }
  }

  if (setAuto !== null || setCheck !== null) {
    const next = writeUpdatePreferences({
      ...(setAuto !== null ? { auto: setAuto } : {}),
      ...(setCheck !== null ? { check: setCheck } : {})
    });
    ctx.out(`Update preferences saved (~/.luci/profile.json):`);
    ctx.out(`  Check for updates: ${next.check ? 'on' : 'off'}`);
    ctx.out(`  Auto-update CLI:   ${next.auto ? 'on' : 'off'}`);
    return 0;
  }

  const current = cliVersion();
  const status = await getUpdateStatus({
    currentVersion: current,
    force: true,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    ...(ctx.entryFile ? { entryFile: ctx.entryFile } : {})
  });

  if (!status.latestVersion) {
    ctx.out(`${PRODUCT.name} ${current || '(unknown)'} — could not reach npm to check for updates (offline or blocked).`);
    ctx.out(`Release notes: ${status.releaseUrl}`);
    return 0;
  }

  if (!status.updateAvailable) {
    ctx.out(`${PRODUCT.name} ${current} is up to date (latest: ${status.latestVersion}).`);
    ctx.out(`Check for updates: ${status.preferences.check ? 'on' : 'off'} · Auto-update CLI: ${status.preferences.auto ? 'on' : 'off'}`);
    return 0;
  }

  ctx.out(`${PRODUCT.name} ${status.latestVersion} is available (you have ${status.currentVersion}).`);
  printReleaseNotes(ctx, status);

  if (checkOnly || notesOnly) {
    ctx.out(`\nRun \`${PRODUCT.command} upgrade\` (or \`${status.install.command}\`) to update.`);
    return 0;
  }

  if (!status.install.canSelfUpdate) {
    ctx.out(`\n${PRODUCT.name} is running from a local development checkout. Run \`${status.install.command}\` to update a global install.`);
    return 0;
  }

  let proceed = yes;
  if (!proceed) {
    if (!ctx.isTTY && !ctx.ask) {
      ctx.out(`\nRun \`${PRODUCT.command} upgrade --yes\` or \`${status.install.command}\` to update non-interactively.`);
      return 0;
    }
    const asker = ctx.ask ? null : createLineAsker();
    try {
      const answer = String((await (ctx.ask ?? asker!.ask)(`\nUpdate ${PRODUCT.name} from ${status.currentVersion} to ${status.latestVersion} now? [Y/n/skip] `)) ?? '').trim().toLowerCase();
      if (answer === 'skip' || answer === 's') {
        writeUpdatePreferences({ dismissedVersion: status.latestVersion });
        ctx.out(`Skipped ${status.latestVersion}.`);
        return 0;
      }
      proceed = answer === '' || answer === 'y' || answer === 'yes';
    } finally {
      asker?.close();
    }
  }

  if (!proceed) {
    ctx.out('Update cancelled.');
    return 0;
  }

  ctx.out(`Updating ${PRODUCT.name} to ${status.latestVersion}…`);
  const res = runCliUpgrade({
    targetVersion: status.latestVersion,
    ...(ctx.entryFile ? { entryFile: ctx.entryFile } : {}),
    ...(ctx.upgradeRunner ? { runner: ctx.upgradeRunner } : {})
  });
  ctx.out(res.message);
  if (res.error) ctx.err(res.error);
  return res.ok ? 0 : 1;
};
