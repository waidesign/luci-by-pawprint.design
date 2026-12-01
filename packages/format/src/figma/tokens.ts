/**
 * Figma variable / token matching, alias chain resolution, unclear-pair questions, and
 * variable-derived typography rules (v0.8, Brief 02 §3).
 * Pure and browser-safe. Never invents token names or silently guesses unclear pairs.
 */
import { colorKey, formatLength } from '../capture/values.js';
import {
  formatVariableValue,
  resolveVariableChain
} from './normalize.js';
import {
  quoteFigmaText,
  sanitizeFigmaLabel,
  tokenIdentityKey,
  type FigmaImportPayload,
  type FigmaNode,
  type FigmaQuestion,
  type FigmaTokenEntry,
  type FigmaTokensFile,
  type FigmaVariable
} from './schema.js';

export interface ProjectTokenCandidate {
  token: string;
  value: string;
}

export const STANDARD_FONT_WEIGHT_TABLE: Readonly<Record<string, number>> = {
  thin: 100,
  'extra light': 200,
  extralight: 200,
  light: 300,
  regular: 400,
  normal: 400,
  medium: 500,
  'semi bold': 600,
  semibold: 600,
  bold: 700,
  'extra bold': 800,
  extrabold: 800,
  black: 900
};

export interface TokenMatchSummary {
  tokensFile: FigmaTokensFile;
  usedTokenKeys: string[];
  mappedCount: number;
  unclearCount: number;
  questions: FigmaQuestion[];
  /** Human summary notes (e.g. semantic alias notes, non-imported modes). */
  notes: string[];
}

export function normalizeTokenSlug(name: string): string {
  return name
    .replace(/^--/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeComparableValue(val: string, varType: FigmaVariable['type']): string {
  const trimmed = val.trim();
  if (varType === 'COLOR') {
    return colorKey(trimmed) ?? trimmed.toLowerCase();
  }
  if (varType === 'FLOAT') {
    const px = formatLength(trimmed, { units: 'px' });
    return px.toLowerCase();
  }
  return trimmed.toLowerCase();
}

function extractCssVarName(raw: string | undefined): string | null {
  if (!raw) return null;
  const varCall = /var\(\s*(--[\w-]+)\s*\)/.exec(raw);
  if (varCall?.[1]) return varCall[1];
  const bare = /^(--[\w-]+)$/.exec(raw.trim());
  return bare?.[1] ?? null;
}

/** Collect all variables referenced by frame nodes' boundVariables plus their alias targets. */
export function collectUsedVariables(payload: FigmaImportPayload): FigmaVariable[] {
  const usedIds = new Set<string>();
  const byId = new Map(payload.variables.map(v => [v.id, v]));
  for (const node of payload.nodes) {
    if (!node.bound) continue;
    for (const ids of Object.values(node.bound)) {
      for (const id of ids) {
        let currId: string | undefined = id;
        let depth = 0;
        while (currId && depth < 16) {
          if (usedIds.has(currId)) break;
          usedIds.add(currId);
          const v = byId.get(currId);
          currId = v && typeof v.value === 'object' && v.value !== null && 'aliasOf' in v.value
            ? v.value.aliasOf
            : undefined;
          depth++;
        }
      }
    }
  }
  return payload.variables.filter(v => usedIds.has(v.id));
}

function fieldBoundVariables(payload: FigmaImportPayload): Map<string, { node: FigmaNode; field: string }[]> {
  const out = new Map<string, { node: FigmaNode; field: string }[]>();
  for (const node of payload.nodes) {
    if (!node.bound) continue;
    for (const [field, ids] of Object.entries(node.bound)) {
      for (const id of ids) {
        const list = out.get(id) ?? [];
        list.push({ node, field });
        out.set(id, list);
      }
    }
  }
  return out;
}

function detectFieldMismatch(field: string, varName: string): boolean {
  const f = field.toLowerCase();
  const n = varName.toLowerCase();
  if (f === 'fontsize' && /(line[-_]?height|leading|spacing|radius)/.test(n) && !/font[-_]?size|text[-_]?size/.test(n)) {
    return true;
  }
  if (f === 'lineheight' && /(font[-_]?size|radius)/.test(n) && !/line[-_]?height|leading/.test(n)) {
    return true;
  }
  if (/radius/.test(f) && /(spacing|gap|font|color)/.test(n) && !/radius|corner|round/.test(n)) {
    return true;
  }
  return false;
}

export interface MatchTokensOptions {
  existing?: FigmaTokensFile;
  /** Default true unless already confirmed once on the project. */
  fontWeightTableConfirmed?: boolean;
  now?: string;
}

/**
 * Match a Figma frame's used variables against project tokens:
 * 1) `codeSyntax.WEB`
 * 2) Normalized name AND value match both
 * 3) Anything else becomes an explicit question (never silently guessed).
 */
export function matchFigmaTokens(
  payload: FigmaImportPayload,
  projectTokens: readonly ProjectTokenCandidate[],
  options: MatchTokensOptions = {}
): TokenMatchSummary {
  const now = options.now ?? new Date().toISOString();
  const existing = options.existing ?? { version: 1, tokens: {} };
  const tokens: Record<string, FigmaTokenEntry> = { ...existing.tokens };
  const usedVars = collectUsedVariables(payload);
  const usages = fieldBoundVariables(payload);
  const questions: FigmaQuestion[] = [];
  const notes: string[] = [];
  const usedTokenKeys: string[] = [];
  let mappedCount = 0;
  let unclearCount = 0;
  let askedWeightTable = Boolean(options.fontWeightTableConfirmed);

  // Build lookup indexes of project tokens by normalized name & normalized value
  const projectNorm = projectTokens.map(pt => ({
    ...pt,
    normName: normalizeTokenSlug(pt.token),
    colorKey: colorKey(pt.value),
    pxValue: formatLength(pt.value, { units: 'px' }).toLowerCase()
  }));

  // Direct bindings vs alias targets
  const directlyBoundIds = new Set<string>();
  for (const n of payload.nodes) {
    if (!n.bound) continue;
    for (const ids of Object.values(n.bound)) {
      for (const id of ids) directlyBoundIds.add(id);
    }
  }

  const unimportedModes = new Map<string, { collection: string; importedMode: string; otherModes: Set<string> }>();

  for (const v of usedVars) {
    if (v.otherModes?.length) {
      const colLabel = sanitizeFigmaLabel(v.collection, 160);
      const modeLabel = sanitizeFigmaLabel(v.mode, 100);
      const mapKey = `${colLabel}::${modeLabel}`;
      let rec = unimportedModes.get(mapKey);
      if (!rec) {
        rec = { collection: colLabel, importedMode: modeLabel, otherModes: new Set<string>() };
        unimportedModes.set(mapKey, rec);
      }
      for (const om of v.otherModes) rec.otherModes.add(sanitizeFigmaLabel(om, 100));
    }
    const key = tokenIdentityKey(payload.figma.fileKey, v);
    usedTokenKeys.push(key);
    const label = sanitizeFigmaLabel(v.name, 160);
    const resolvedVal = formatVariableValue(v, payload.variables);
    const chain = resolveVariableChain(payload.variables, v.id);
    const aliasInfo = chain?.aliasOf
      ? {
        id: chain.aliasOf.id,
        label: sanitizeFigmaLabel(chain.aliasOf.name, 160),
        value: formatVariableValue(chain.aliasOf, payload.variables)
      }
      : null;

    if (aliasInfo) {
      notes.push(`Imported from Figma: ${quoteFigmaText(label, 160)} (alias of ${quoteFigmaText(aliasInfo.label, 160)}, ${quoteFigmaText(resolvedVal, 120)})`);
    }

    const prev = existing.tokens[key];
    const labelHistory = prev
      ? (prev.label !== label ? [...prev.labelHistory, prev.label] : [...prev.labelHistory])
      : [];

    // Preserve prior confirmed mapping or explicit skip while updating metadata & label history
    if (prev && (prev.status === 'mapped' || prev.status === 'skipped') && prev.code) {
      tokens[key] = {
        ...prev,
        key: v.key ?? prev.key,
        label,
        labelHistory,
        value: resolvedVal,
        aliasOf: aliasInfo
      };
      if (prev.status === 'mapped') mappedCount++;
      continue;
    }

    // Only prompt questions for variables directly bound to frame layers (not pure primitive alias targets unless bound)
    const directUses = usages.get(v.id) ?? [];
    const baseEntry: FigmaTokenEntry = {
      id: v.id,
      ...(v.key ? { key: v.key } : {}),
      fileKey: payload.figma.fileKey,
      remote: v.remote,
      label,
      labelHistory,
      collection: sanitizeFigmaLabel(v.collection, 160),
      mode: sanitizeFigmaLabel(v.mode, 100),
      ...(v.otherModes?.length ? { otherModes: v.otherModes.map(m => sanitizeFigmaLabel(m, 100)) } : {}),
      type: v.type,
      value: resolvedVal,
      aliasOf: aliasInfo,
      status: 'unclear'
    };

    // 1. Figma codeSyntax.WEB (automatic match, not stamped as human-confirmed)
    const syntaxToken = extractCssVarName(v.codeSyntax?.WEB);
    if (syntaxToken) {
      tokens[key] = {
        ...baseEntry,
        status: 'mapped',
        code: { token: syntaxToken, how: 'code-syntax' }
      };
      mappedCount++;
      continue;
    }

    // Check field-name mismatch first when bound directly (e.g. fontSize bound to line-height/4xl)
    const mismatchedUse = directUses.find(u => detectFieldMismatch(u.field, v.name));
    if (mismatchedUse && directlyBoundIds.has(v.id)) {
      const nodeLabel = sanitizeFigmaLabel(mismatchedUse.node.name, 80);
      const FIELD_LABELS: Readonly<Record<string, string>> = {
        fontSize: 'font size',
        lineHeight: 'line height',
        fontFamily: 'font family',
        fontWeight: 'font weight',
        fontStyle: 'font style',
        letterSpacing: 'letter spacing',
        paddingTop: 'top padding',
        paddingRight: 'right padding',
        paddingBottom: 'bottom padding',
        paddingLeft: 'left padding',
        itemSpacing: 'gap',
        topLeftRadius: 'corner radius',
        topRightRadius: 'corner radius',
        bottomRightRadius: 'corner radius',
        bottomLeftRadius: 'corner radius'
      };
      const fieldLabel = FIELD_LABELS[mismatchedUse.field] ?? mismatchedUse.field;
      const cleanVal = sanitizeFigmaLabel(resolvedVal, 120);
      tokens[key] = baseEntry;
      unclearCount++;
      questions.push({
        id: `q:field:${key}:${mismatchedUse.field}`,
        kind: 'field-mismatch',
        fileKey: payload.figma.fileKey,
        frameNodeId: payload.figma.frameNodeId,
        targetId: key,
        prompt: `${nodeLabel}'s ${fieldLabel} uses the variable ${quoteFigmaText(label, 160)} (${cleanVal}). Keep ${cleanVal} as the ${fieldLabel} rule?`,
        options: [
          { id: 'keep-value', label: 'Keep the value without a token', value: resolvedVal },
          { id: 'map-token', label: 'Map to a matching code token' },
          { id: 'skip', label: "Don't check" }
        ],
        allowCustomInput: true,
        createdAt: now
      });
      continue;
    }

    // Check font-weight word binding (e.g. fontStyle bound to "regular")
    const weightUse = directUses.find(u => u.field === 'fontStyle' || u.field === 'fontWeight');
    if (weightUse && v.type === 'STRING') {
      const weightWord = resolvedVal.trim().toLowerCase();
      const mappedWeight = STANDARD_FONT_WEIGHT_TABLE[weightWord];
      if (mappedWeight !== undefined) {
        if (!askedWeightTable) {
          askedWeightTable = true;
          tokens[key] = baseEntry;
          unclearCount++;
          questions.push({
            id: `q:weight-table:${payload.figma.fileKey}`,
            kind: 'font-weight-table',
            fileKey: payload.figma.fileKey,
            frameNodeId: payload.figma.frameNodeId,
            targetId: key,
            prompt: `Figma sets font weight with ${quoteFigmaText(resolvedVal, 80)} (${quoteFigmaText(label, 120)}). Use the standard font-weight scale (Thin 100 to Black 900; ${quoteFigmaText(resolvedVal, 80)} -> ${mappedWeight})?`,
            options: [
              { id: 'confirm-table', label: `Use standard weight table (${sanitizeFigmaLabel(resolvedVal, 80)} -> ${mappedWeight})`, value: String(mappedWeight) },
              { id: 'keep-value', label: 'Keep without a token' }
            ],
            createdAt: now
          });
          continue;
        }
      } else {
        tokens[key] = baseEntry;
        unclearCount++;
        questions.push({
          id: `q:weight:${key}`,
          kind: 'token-map',
          fileKey: payload.figma.fileKey,
          frameNodeId: payload.figma.frameNodeId,
          targetId: key,
          prompt: `Figma sets font weight with ${quoteFigmaText(resolvedVal, 80)} (${quoteFigmaText(label, 120)}), which isn't a standard CSS weight name. What numeric weight should Luci check?`,
          options: [
            { id: '400', label: '400 (Regular)', value: '400' },
            { id: '500', label: '500 (Medium)', value: '500' },
            { id: '600', label: '600 (Semi Bold)', value: '600' },
            { id: '700', label: '700 (Bold)', value: '700' },
            { id: 'skip', label: "Don't check" }
          ],
          allowCustomInput: true,
          createdAt: now
        });
        continue;
      }
    }

    // 2. Normalized name AND value match both
    const normLabel = normalizeTokenSlug(v.name);
    const normVal = normalizeComparableValue(resolvedVal, v.type);
    const sameName = projectNorm.filter(pt =>
      pt.normName === normLabel || pt.normName.endsWith(`-${normLabel}`)
    );
    const sameValue = projectNorm.filter(pt => {
      if (v.type === 'COLOR') return pt.colorKey !== null && pt.colorKey === normVal;
      if (v.type === 'FLOAT') return pt.pxValue === normVal;
      return pt.value.trim().toLowerCase() === normVal;
    });

    const exactBoth = sameName.filter(pt => sameValue.includes(pt));
    if (exactBoth.length === 1) {
      tokens[key] = {
        ...baseEntry,
        status: 'mapped',
        code: { token: exactBoth[0]!.token, how: 'name-and-value' }
      };
      mappedCount++;
      continue;
    }

    // Skip questions for alias targets that weren't directly bound to any layer property
    if (!directlyBoundIds.has(v.id)) {
      tokens[key] = baseEntry;
      continue;
    }

    // 3. Unclear pairs -> ask once, never guess
    tokens[key] = baseEntry;
    unclearCount++;
    const candidates = [...new Set([...exactBoth, ...sameValue, ...sameName])].slice(0, 5);
    if (candidates.length > 0) {
      const first = candidates[0]!;
      const prompt = candidates.length === 1
        ? `Is Figma's ${quoteFigmaText(label, 160)} (${quoteFigmaText(resolvedVal, 120)}) your ${first.token} (${first.value})?`
        : `Which code token matches Figma's ${quoteFigmaText(label, 160)} (${quoteFigmaText(resolvedVal, 120)})?`;
      questions.push({
        id: `q:tok:${key}`,
        kind: 'token-map',
        fileKey: payload.figma.fileKey,
        frameNodeId: payload.figma.frameNodeId,
        targetId: key,
        prompt,
        options: [
          ...candidates.map(c => ({ id: `use:${c.token}`, label: `Use ${c.token} (${c.value})`, value: c.token })),
          { id: 'keep-value', label: 'Keep value without a token' },
          { id: 'skip', label: "Don't check" }
        ],
        allowCustomInput: true,
        createdAt: now
      });
    } else {
      questions.push({
        id: `q:newtok:${key}`,
        kind: 'new-token',
        fileKey: payload.figma.fileKey,
        frameNodeId: payload.figma.frameNodeId,
        targetId: key,
        prompt: `No code token matches Figma's ${quoteFigmaText(label, 160)} (${quoteFigmaText(resolvedVal, 120)}). Add a new token, or check the value only?`,
        options: [
          { id: 'add-new', label: 'Add a new token (enter CSS variable name)' },
          { id: 'keep-value', label: 'Keep value without a token' },
          { id: 'skip', label: "Don't check" }
        ],
        allowCustomInput: true,
        createdAt: now
      });
    }
  }

  for (const info of unimportedModes.values()) {
    const others = [...info.otherModes].filter(Boolean);
    if (!others.length) continue;
    notes.push(
      `Other modes in ${quoteFigmaText(info.collection, 160)} (not imported; imported ${quoteFigmaText(info.importedMode, 100)}): ${others.map(m => quoteFigmaText(m, 100)).join(', ')}`
    );
  }

  return {
    tokensFile: { version: 1, tokens },
    usedTokenKeys,
    mappedCount,
    unclearCount,
    questions,
    notes
  };
}
