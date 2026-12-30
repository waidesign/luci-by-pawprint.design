import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Button, COLLAR_NAME_MIN_SIZE, COPY, FACE_SVG, ICON_NAMES, ICON_SVG, LUCI_VERSION, Icon, IconColour, PALETTE, POSE_SVG, ROLES_BAR, ROLES_DARK, ROLES_LIGHT, faceSvg, mascotSvg, shortcutFor } from '@luci-dev/ui';

const brand = (file: string) => readFileSync(fileURLToPath(new URL(`../../../brand/${file}`, import.meta.url)), 'utf8');

/** A role's colour as hex: its palette step, or the kit's literal value. */
function hexOf(value: string): string {
  const ref = /^var\(--luci-color-([a-z0-9-]+)\)$/.exec(value)?.[1];
  if (ref) return (PALETTE as Record<string, string>)[ref]!;
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  throw new Error(`not an opaque colour: ${value}`);
}
const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(hexOf(a)), lum(hexOf(b))];
  return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100;
};
/** A see-through fill (a kit colour at an opacity) laid over an opaque role, as hex. */
function over(fill: string, base: string): string {
  const m = /^color-mix\(in srgb, (var\(--luci-color-[a-z0-9-]+\)) (\d+)%, transparent\)$/.exec(fill);
  if (!m) return hexOf(fill);
  const p = Number(m[2]) / 100;
  const [f, b] = [hexOf(m[1]!), hexOf(base)].map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
  return '#' + f!.map((v, i) => Math.round(v * p + b![i]! * (1 - p)).toString(16).padStart(2, '0')).join('');
}

describe('Luci\'s version and repository', () => {
  it('has one version: LUCI_VERSION is the root\'s and every shipped package\'s', () => {
    const version = (rel: string) => (JSON.parse(readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8')) as { version?: string }).version;
    for (const rel of ['package.json', 'packages/cli/package.json', 'packages/extension/package.json', 'packages/mcp/package.json']) {
      expect(version(rel), rel).toBe(LUCI_VERSION);
    }
    expect(LUCI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('carries GitHub\'s mark from the kit, filled in the text colour', () => {
    expect(ICON_SVG.github).toBe(brand('icons/github-mark.svg').trim());
    expect(ICON_SVG.github).toMatch(/fill="currentColor"/);
    expect(ICON_SVG.github).not.toMatch(/#[0-9a-f]{3,6}\b/i);
  });
});

describe('@luci-dev/ui is generated from the brand kit', () => {
  it('has every palette colour of brand/luci-tokens.json, unchanged', () => {
    const kit = JSON.parse(brand('luci-tokens.json')) as { color: Record<string, Record<string, string>> };
    for (const [scale, steps] of Object.entries(kit.color)) {
      if (scale === 'roles') continue;
      for (const [step, hex] of Object.entries(steps)) expect((PALETTE as Record<string, string>)[`${scale}-${step}`]).toBe(hex);
    }
    // The kit's role list agrees with the generated light roles
    for (const [role, token] of [['surface', 'surface'], ['ink', 'ink'], ['textSecondary', 'ink-secondary'], ['primary', 'primary'], ['onPrimary', 'on-primary'], ['link', 'link'], ['accent', 'accent']] as const) {
      expect(hexOf(ROLES_LIGHT[token])).toBe(kit.color['roles']![role]);
    }
  });

  it('inlines the kit\'s layered art and animations unchanged (run `pnpm brand:sync` after the kit changes)', () => {
    expect(POSE_SVG.sit).toBe(brand('layered/luci-sit.svg').trim());
    expect(FACE_SVG.calm).toBe(brand('layered/luci-face-calm.svg').trim());
    expect(readFileSync(fileURLToPath(new URL('../src/mascot/luci-animations.css', import.meta.url)), 'utf8')).toBe(brand('luci-animations.css'));
  });
});

describe('contrast (WCAG AA, the brand kit, section 9)', () => {
  // Text on background pairs the components use: [what, text, background]
  const pairs = (r: Record<string, string>): [string, string, string][] => [
    ['ink on surface', r['ink']!, r['surface']!],
    ['ink on raised', r['ink']!, r['surface-raised']!],
    ['ink on sunken', r['ink']!, r['surface-sunken']!],
    ['secondary on surface', r['ink-secondary']!, r['surface']!],
    ['secondary on raised', r['ink-secondary']!, r['surface-raised']!],
    ['secondary on sunken', r['ink-secondary']!, r['surface-sunken']!],
    ['on-primary on primary', r['on-primary']!, r['primary']!],
    ['link on surface', r['link']!, r['surface']!],
    ['link on raised', r['link']!, r['surface-raised']!],
    ['on-accent on accent', r['on-accent']!, r['accent']!],
    // Status fills: in dark they are see-through (Lucas, 11 Dec), so each is checked laid over the surface and a raised card
    ...(['surface', 'surface-raised'] as const).map((base): [string, string, string] => [`warning on ${base}`, r['warning']!, over(r['warning-bg']!, r[base]!)]),
    // Danger on its fill passes since the light fill became danger-50 (Lucas, 11 Dec)
    ...(['surface', 'surface-raised'] as const).map((base): [string, string, string] => [`danger on danger-bg on ${base}`, r['danger']!, over(r['danger-bg']!, r[base]!)])
  ];
  // The kit's own pairs below 4.5:1, kept as the kit gives them until the brand owner decides
  const KIT_GAPS: Record<string, number> = {
    'on-primary on primary-hover': 4.13,
    'success': 4.49,
    'danger on danger-hover': 3.9,
    'info': 4.48
  };
  const gaps = (r: Record<string, string>): [string, string, string][] => [
    ['on-primary on primary-hover', r['on-primary']!, r['primary-hover']!],
    ['success', r['success']!, r['success-bg']!],
    ['danger on danger-hover', r['danger']!, r['danger-hover']!],
    ['info', r['info']!, r['info-bg']!]
  ];

  for (const [theme, roles] of [['light', ROLES_LIGHT], ['dark', ROLES_DARK]] as const) {
    it(`every text pair passes 4.5:1 in the ${theme} theme`, () => {
      for (const [what, fg, bg] of pairs(roles)) expect(ratio(fg, bg), `${theme}: ${what}`).toBeGreaterThanOrEqual(4.5);
    });
  }
  it('the dark toolbar pill passes 4.5:1', () => {
    expect(ratio(ROLES_BAR['bar-ink'], ROLES_BAR.bar)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(ROLES_BAR['bar-ink-secondary'], ROLES_BAR.bar)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(ROLES_BAR['on-tool-active'], ROLES_BAR['tool-active'])).toBeGreaterThanOrEqual(4.5);
  });
  it('the kit pairs under 4.5:1 are known and no worse', () => {
    for (const [what, fg, bg] of gaps(ROLES_LIGHT)) expect(ratio(fg, bg), what).toBeGreaterThanOrEqual(KIT_GAPS[what]!);
  });
});

describe('copy follows the voice rules (brand/BRAND.md section 2)', () => {
  const strings = (v: unknown): string[] => (typeof v === 'string' ? [v]
    : typeof v === 'function' ? [String((v as (...a: number[]) => string)(3, 6))]
    : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
  it('has no exclamation marks, emoji, "oops", "yay" or "buddy"', () => {
    const all = strings(COPY);
    expect(all.length).toBeGreaterThan(10);
    for (const s of all) {
      expect(s, s).not.toMatch(/!/);
      expect(s, s).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(s, s).not.toMatch(/\b(oops|oopsie|yay|buddy)\b/i);
    }
    expect(COPY.common.done(6, 6)).toBe('Done. 6 of 6 applied.');
  });
});

describe('icons (the brand kit, section 7)', () => {
  const pascal = (s: string) => s.split('-').map(p => p[0]!.toUpperCase() + p.slice(1)).join('');
  it('icons.ts exports exactly the approved icons of brand/luci-icons.json', async () => {
    const kit = JSON.parse(brand('luci-icons.json')) as { icons: Record<string, { lucide?: string }> };
    const ui = await import('@luci-dev/ui') as Record<string, unknown>;
    const approved = Object.entries(kit.icons).filter(([, v]) => v.lucide);
    expect(Object.keys(ICON_NAMES).sort()).toEqual(approved.map(([n]) => n).sort());
    for (const [name] of approved) expect(typeof ui[`Icon${pascal(name)}`], name).toBe('function');
  });
  it('the Icon wrapper applies the kit style: 1.75 stroke, currentColor, hidden, 20 px by default', () => {
    const v = Icon({ icon: IconColour }) as unknown as { type: unknown; props: Record<string, unknown> };
    expect(v.type).toBe(IconColour);
    expect(v.props).toMatchObject({ size: 20, strokeWidth: 1.75, color: 'currentColor', 'aria-hidden': 'true' });
    expect((Icon({ icon: IconColour, size: 'toolbar' }) as unknown as { props: { size: number } }).props.size).toBe(22);
    expect((Icon({ icon: IconColour, size: 'compact' }) as unknown as { props: { size: number } }).props.size).toBe(16);
  });
  it('nothing imports lucide directly: only the generated icons.ts', () => {
    const root = fileURLToPath(new URL('../../../packages/', import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', '.output', '.wxt', 'library', 'fixtures'].includes(e.name) || e.name.startsWith('.output')) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx|js|mjs)$/.test(e.name) && !p.replace(/\\/g, '/').endsWith('packages/ui/src/icons.ts')
          && /from\s+['"]lucide-(preact|react)/.test(readFileSync(p, 'utf8'))) offenders.push(p);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

describe('shortcuts', () => {
  const key = (k: string, extra: Partial<KeyboardEvent> = {}, target: object = { tagName: 'BODY' }) =>
    ({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false, composedPath: () => [target], ...extra }) as unknown as KeyboardEvent;
  const list = [{ key: 'C', run: () => {} }, { key: 'T', run: () => {}, enabled: false }];
  it('a plain letter runs its shortcut, in either case', () => {
    expect(shortcutFor(key('c'), list)?.key).toBe('C');
    expect(shortcutFor(key('C'), list)?.key).toBe('C');
  });
  it('never while typing, with a modifier, on repeat, or when switched off', () => {
    expect(shortcutFor(key('c', {}, { tagName: 'INPUT' }), list)).toBeUndefined();
    expect(shortcutFor(key('c', {}, { tagName: 'TEXTAREA' }), list)).toBeUndefined();
    expect(shortcutFor(key('c', {}, { tagName: 'DIV', isContentEditable: true }), list)).toBeUndefined();
    for (const m of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey', 'repeat'] as const) expect(shortcutFor(key('c', { [m]: true }), list), m).toBeUndefined();
    expect(shortcutFor(key('t'), list)).toBeUndefined();
  });
});

describe('Mascot', () => {
  it('is decorative by default and labelled when meaningful', () => {
    expect(mascotSvg('peek')).toMatch(/^<svg[^>]*aria-hidden="true"/);
    expect(mascotSvg('peek')).not.toMatch(/^<svg[^>]*role="img"/);
    expect(mascotSvg('peek', { label: 'Luci watching' })).toMatch(/^<svg[^>]*role="img" aria-label="Luci watching"/);
    // No fixed pixel size: the wrapper sets it
    expect(mascotSvg('sit')).not.toMatch(/^<svg[^>]*\swidth="/);
  });
  it('"hello" is the sitting pose with the greeting class; animated={false} holds him still', () => {
    expect(mascotSvg('hello')).toMatch(/^<svg[^>]*class="luci luci-pose-sit luci-hello"/);
    expect(mascotSvg('sit', { animated: false })).toMatch(/^<svg[^>]*class="luci luci-pose-sit luci-still"/);
  });
  it('gives each instance its own clip-path ids, so the same pose can appear twice', () => {
    const ids = (svg: string) => [...svg.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
    const a = mascotSvg('head'), b = mascotSvg('head');
    expect(ids(a).length).toBeGreaterThan(0);
    expect(ids(a).some(id => ids(b).includes(id))).toBe(false);
    // Every reference points at an id of the same instance
    for (const ref of [...a.matchAll(/url\(#([^)]+)\)/g)].map(m => m[1])) expect(ids(a)).toContain(ref);
    expect(faceSvg('calm')).toMatch(/^<svg[^>]*aria-hidden="true"/);
  });
  it('has a pose for every tool in BRAND.md section 5, each with its loop in luci-animations.css', () => {
    const table = brand('BRAND.md').split('Each tool has its own pose')[1]!.split('\n\n')[1]!;
    const files = [...table.matchAll(/`mascot\/luci-([a-z]+)\.svg`/g)].map(m => m[1]!);
    expect(files).toEqual(['press', 'read', 'swatch', 'measure', 'compare', 'note', 'arrange', 'place', 'sketch']);
    const css = brand('luci-animations.css');
    for (const pose of files) {
      expect(POSE_SVG[pose as keyof typeof POSE_SVG], pose).toMatch(new RegExp(`^<svg[^>]*class="luci luci-pose-${pose}"`));
      expect(css, pose).toContain(`.luci-pose-${pose} `);
    }
  });
  it('has a pose for every mode in BRAND.md section 5, each with its loop in luci-animations.css', () => {
    const table = brand('BRAND.md').split('Each mode has its own pose')[1]!.split('\n\n')[1]!;
    const files = [...table.matchAll(/`mascot\/luci-([a-z]+)\.svg`/g)].map(m => m[1]!);
    expect(files).toEqual(['frame', 'listen']);
    const css = brand('luci-animations.css');
    for (const pose of files) {
      expect(POSE_SVG[pose as keyof typeof POSE_SVG], pose).toMatch(new RegExp(`^<svg[^>]*class="luci luci-pose-${pose}"`));
      expect(css, pose).toContain(`.luci-pose-${pose} `);
    }
    // Listening's notes stay visible when he is still (reduced motion, animated={false})
    expect(POSE_SVG.listen.match(/class="luci-bubble /g)).toHaveLength(2);
    expect(POSE_SVG.listen).not.toMatch(/luci-bubble[^>]*opacity/);
  });
  it('keeps "Lucifer" on the collar of front views, and drops it below the size it can be read at', () => {
    for (const pose of ['sit', 'slowblink', 'measure', 'annoyed', 'press', 'read', 'swatch', 'compare', 'note', 'arrange', 'place', 'sketch', 'frame', 'listen'] as const) {
      expect(POSE_SVG[pose], pose).toMatch(/<g class="luci-collar"><rect[^>]*\/><g class="luci-name"/);
    }
    // The back view has the collar but no name
    expect(POSE_SVG.turned).toContain('luci-collar');
    expect(POSE_SVG.turned).not.toContain('luci-name');
    expect(mascotSvg('sit')).toContain('luci-name');
    const small = mascotSvg('sit', { name: false });
    expect(small).not.toContain('luci-name');
    expect(small).toContain('luci-tag');
    expect(COLLAR_NAME_MIN_SIZE).toBe(200);
  });
});

describe('Button tooltips (accessibility and card overflow)', () => {
  it('supports tipAlign left, right, or center', () => {
    const left = Button({ iconOnly: true, label: 'Copy', tipAlign: 'left' }) as unknown as { props: Record<string, unknown> };
    expect(left.props['data-tip']).toBe('Copy');
    expect(left.props['data-tip-align']).toBe('left');

    const right = Button({ iconOnly: true, label: 'Export', tipAlign: 'right' }) as unknown as { props: Record<string, unknown> };
    expect(right.props['data-tip-align']).toBe('right');

    const center = Button({ iconOnly: true, label: 'Center', tipAlign: 'center' }) as unknown as { props: Record<string, unknown> };
    expect(center.props['data-tip-align']).toBeUndefined();
  });
});

describe('Hand re-test fixes (Batch 10b)', () => {
  it('re-test Words: the approved On spec, Figma and Changes words are in the BRAND.md Words table and in the code', () => {
    const repo = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');
    const wordsTable = brand('BRAND.md').split('### Words')[1]!.split('## 3. Colour')[0]!;
    const rows = wordsTable
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.startsWith('| ') && !line.startsWith('| ---') && !line.startsWith('| Term or phrase |'));
    const firstCell = (row: string): string => {
      const end = row.indexOf(' |', 2);
      return end === -1 ? '' : row.slice(2, end);
    };

    const expectedFirstCells = [
      "`Changes not checked: the page reloaded during your agent's turn.`",
      "`Changes not checked: the window size changed during your agent's turn.`",
      '`Your agent stopped mid-turn. Luci checks after your next turn, or press Keep changes.`',
      "`Changes not checked: your agent edited <file>, but the page didn't update.`",
      "`<N> changes not checked. <file> was changed by a command, so Luci couldn't check it.`",
      "`Luci can't check this style change from <file> yet.`",
      '`What changed on this page (N)`',
      '`Changed differently from the other <Component>.`',
      '`Rule added` / `Undo`',
      '`Add a new rule`',
      '`Re-check` / `Checking` / `Checked`',
      '`Hide pins on page` / `Show pins on page`',
      '`Copy report` / `Copied`',
      '`Close On spec` / `Close On spec panel`',
      '`Checking components…`',
      '`<summary> · Checked just now · Role: <role>`',
      '`No components checked yet. Save a component rule in Capture or edit a ruled component.`',
      '`Widths: <widths>`',
      '`Checked as <variant>` / `Checked at <widths>`',
      '`Excuse` / `Save excuse`',
      '`Send back`',
      '`Rule removed` / `Dismiss`',
      '`Open Figma questions` / `Change match`',
      '`Inspect where this saved rule came from and its decision history`',
      '`Delete this rule file and its history entry`',
      '`Capture this component right now as a saved rule in .luci/design/`',
      '`Save role and continue`',
      '`Custom selector or token name` / `Save answer`',
      '`Accept all`',
      '`Accepted`, `Rejected`, `Local override kept`, `Figma value used`, `Matched again`, `Rule removed`, `Kept as manual rule`, `Restored`, `Kept removed`',
      '`Imported rules (N)`',
      '`Needs a match` / `Waiting for a build` / `Imported from Figma`',
      '`<N> frames · <N> layers · <N> tokens`',
      '`Tokens changed`, `Components changed`, `Renamed`, `Back in Figma`, `Removed in Luci`, `Needs a match`, `New in Figma`, `Code component moved`, `Local overrides`',
      '`No Figma imports yet. Ask your agent to import a frame using get_figma_import_script and import_design.`',
      "`Not built yet` / `Don't check this layer`"
    ];

    expect(expectedFirstCells).toHaveLength(36);
    for (const cell of expectedFirstCells) {
      const matching = rows.filter(r => firstCell(r) === cell);
      expect(matching, cell).toHaveLength(1);
      expect(matching[0], cell).not.toMatch(/!|\u2014/);
    }

    expect(wordsTable).toContain('`Changes not checked: the page reloaded.`');

    const sourceChecks: Array<[string, string[]]> = [
      ['packages/format/src/capture/blinkCollateral.ts', [
        "Changes not checked: the page reloaded during your agent's turn.",
        "Changes not checked: the window size changed during your agent's turn.",
        'Your agent stopped mid-turn. Luci checks after your next turn, or press Keep changes.',
        "but the page didn't update.",
        "was changed by a command, so Luci couldn't check it.",
        "Luci can't check this style change from",
        "Luci can't check these style changes from",
        'What changed on this page (',
        'Changed differently from the other ${component}.'
      ]],
      ['packages/capture/src/ui/onSpec.tsx', [
        'Hide pins on page',
        'Show pins on page',
        'Copy report',
        'Copied',
        'Close On spec',
        'Close On spec panel',
        'Re-run On spec checks right now',
        'Checking…',
        'Checked just now',
        'Checking components…',
        'No components checked yet. Save a component rule in Capture or edit a ruled component.',
        'Widths: ',
        'Reason (required)',
        'Why is this difference intentional?',
        'Save excuse',
        'Note for your agent (optional)',
        'Inspect where this saved rule came from and its decision history',
        'Delete this rule file and its history entry',
        'Capture this component right now as a saved rule in .luci/design/',
        'Save role and continue'
      ]],
      ['packages/capture/src/ui/figmaPanel.tsx', [
        'Custom selector or token name',
        'Save answer',
        'Accept all',
        'Local override kept',
        'Figma value used',
        'Matched again',
        'Kept as manual rule',
        'Kept removed',
        'Code component moved',
        'No Figma imports yet. Ask your agent to import a frame using get_figma_import_script and import_design.'
      ]],
      ['packages/format/src/figma/match.ts', [
        'Not built yet',
        "Don't check this layer"
      ]]
    ];

    for (const [rel, expectedStrings] of sourceChecks) {
      const src = repo(rel);
      for (const str of expectedStrings) {
        expect(src, `${rel}: ${str}`).toContain(str);
      }
    }

    const onSpecSrc = repo('packages/capture/src/ui/onSpec.tsx');
    expect(onSpecSrc).not.toContain('Hide on-page component pins');
    expect(onSpecSrc).not.toContain('Show on-page component pins');
    expect(onSpecSrc).not.toContain('Save role &amp; continue');
    expect(onSpecSrc).not.toContain('Save role & continue');
  });

  it('re-test 11 Words: the two Preview lines are in the BRAND.md Words table and in the code', () => {
    const repo = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');
    const wordsTable = brand('BRAND.md').split('### Words')[1]!.split('## 3. Colour')[0]!;
    const previewLine = 'Your agent is still working. Final results show when it finishes.';
    for (const term of ['`Preview: `', `\`${previewLine}\``]) {
      const rows = wordsTable.split(/\r?\n/).filter(line => line.startsWith(`| ${term} |`));
      expect(rows, term).toHaveLength(1);
      expect(rows[0], term).not.toMatch(/!|\u2014/);
    }
    const source = repo('packages/format/src/capture/blinkCollateral.ts');
    expect(source).toContain('`Preview: ${');
    expect(source).toContain(previewLine);
  });

  it('re-test 11 Words: the Blink button and result pill words are in the BRAND.md Words table, sections 8 and 9, and in the code', () => {
    const repo = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');
    const doc = brand('BRAND.md');
    const wordsTable = doc.split('### Words')[1]!.split('## 3. Colour')[0]!;
    for (const term of ['Blink', 'Checking…', 'Open', 'Dismiss']) {
      const rows = wordsTable.split(/\r?\n/).filter(line => line.startsWith(`| \`${term}\` |`));
      expect(rows, term).toHaveLength(1);
      expect(rows[0], term).not.toMatch(/!|\u2014/);
    }
    expect(repo('packages/capture/src/ui/blinkButton.tsx')).toContain('label="Blink"');
    const onSpec = repo('packages/capture/src/ui/onSpec.tsx');
    expect(onSpec).toContain('<span data-part="result-text">Checking…</span>');
    expect(onSpec).toContain('data-action="open-result" onClick={togglePanel}>Open</button>');
    expect(onSpec).toContain('data-action="dismiss-result" aria-label="Dismiss" data-tip="Dismiss"');
    // The approved lines in sections 8 and 9
    expect(doc).toContain('- **Blink button and result pill:** The approved Lucide `paw-print` icon (`IconOnSpec`) is a toolbar button, just before Close.');
    expect(doc).toContain('Clean state: `12/12 on spec · Only the changes you asked for.`, or `12/12 on spec` when Luci hasn\'t checked an agent\'s changes.');
    expect(doc).toContain('on the toolbar\'s Blink button, in the result pill, On spec list, and optional hover badge');
    expect(doc).not.toContain('after-edit pill');
  });
});
