/**
 * Computes grouped Figma re-import diffs against the last accepted snapshot (v0.8, Brief 02 §4 & §5).
 * Produces: tokens-changed, components-changed, renamed, needs-match, new-in-figma, local-overrides.
 * Pure and browser-safe.
 */
import { formatVariableValue, normalizeFigmaPayload, selectComponentNodes } from './normalize.js';
import { scoreClosestOrphanLayers, scoreClosestOrphanTokens } from './match.js';
import {
  layerIdentityKey,
  sanitizeFigmaLabel,
  tokenIdentityKey,
  type FigmaDiffGroup,
  type FigmaDiffItem,
  type FigmaImportPayload,
  type FigmaImportSnapshot,
  type FigmaLayerEntry,
  type FigmaLayersFile,
  type FigmaNode,
  type FigmaPendingDiff,
  type FigmaTokensFile
} from './schema.js';

export interface ComputeDiffOptions {
  now?: string;
}

function fnv1aHex(text: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function ruleNameFromFile(ruleFile: string): string {
  const base = ruleFile.replace(/^\.luci\/design\//, '').split('/').pop() ?? ruleFile;
  return base
    .replace(/\.design\.md$/i, '')
    .replace(/^[^.]+\.(?:component|section|system|token|page|collection)\./i, '');
}

function findLayerNodeInPayload(
  payload: FigmaImportPayload,
  fileKey: string,
  layer: FigmaLayerEntry
): FigmaNode | undefined {
  const expectedKey = layerIdentityKey(layer.fileKey, {
    id: layer.nodeId,
    component: layer.kind === 'component' && layer.componentKey
      ? { key: layer.componentKey, name: layer.label, remote: true }
      : undefined
  });
  return payload.nodes.find(n => layerIdentityKey(fileKey, n) === expectedKey)
    ?? payload.nodes.find(n => n.id === layer.nodeId);
}

/** Deterministic fingerprint of a removed rule's layers in a Figma payload so unchanged Keep-removed choices stay quiet. */
export function computeRemovedLayersFingerprint(
  payload: FigmaImportPayload,
  layers: readonly FigmaLayerEntry[]
): string {
  const byParent = new Map<string, FigmaNode[]>();
  for (const n of payload.nodes) {
    if (!n.parentId) continue;
    const list = byParent.get(n.parentId) ?? [];
    list.push(n);
    byParent.set(n.parentId, list);
  }
  const varById = new Map(payload.variables.map(v => [v.id, v]));
  const serializeSubtree = (node: FigmaNode, depth: number): unknown => {
    if (depth > 8) return null;
    const boundSummary = node.bound
      ? Object.entries(node.bound).sort((a, b) => a[0].localeCompare(b[0])).map(([field, ids]) => [
          field,
          ids.map(id => {
            const v = varById.get(id);
            return v ? { name: v.name, type: v.type, val: formatVariableValue(v, payload.variables) } : { id };
          })
        ])
      : undefined;
    return {
      id: node.id,
      name: node.name,
      type: node.type,
      component: node.component ?? null,
      size: node.size ?? null,
      layout: node.layout ?? null,
      style: node.style ?? null,
      text: node.text ?? null,
      bound: boundSummary ?? null,
      children: (byParent.get(node.id) ?? []).map(c => serializeSubtree(c, depth + 1))
    };
  };
  const parts = [...layers]
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    .map(layer => {
      const node = findLayerNodeInPayload(payload, payload.figma.fileKey, layer);
      return node ? serializeSubtree(node, 0) : { missing: layer.nodeId };
    });
  const canonical = JSON.stringify(parts);
  return `${canonical.length}:${fnv1aHex(canonical, 0x811c9dc5)}${fnv1aHex(canonical, 0x9e3779b1)}`;
}

/**
 * Compare a new Figma import payload against the prior accepted snapshot and saved layer/token mappings.
 * Never mutates `.luci/design/` or saved mappings directly; returns pending items for human accept/reject.
 */
export function computeFigmaReimportDiff(
  prevSnapshot: FigmaImportSnapshot,
  nextPayload: FigmaImportPayload,
  layersFile: FigmaLayersFile,
  tokensFile: FigmaTokensFile,
  options: ComputeDiffOptions = {}
): FigmaPendingDiff {
  const now = options.now ?? new Date().toISOString();
  const fileKey = nextPayload.figma.fileKey;
  const frameId = nextPayload.figma.frameNodeId;
  const items: FigmaDiffItem[] = [];

  const prevOut = normalizeFigmaPayload(prevSnapshot.payload, { layersFile, tokensFile });
  const nextOut = normalizeFigmaPayload(nextPayload, { layersFile, tokensFile });

  // Index new nodes and variables by identity key
  const nextVarByKey = new Map<string, (typeof nextPayload.variables)[number]>();
  for (const v of nextPayload.variables) {
    nextVarByKey.set(tokenIdentityKey(fileKey, v), v);
  }
  const prevVarByKey = new Map<string, (typeof prevSnapshot.payload.variables)[number]>();
  for (const v of prevSnapshot.payload.variables) {
    prevVarByKey.set(tokenIdentityKey(fileKey, v), v);
  }

  const nextCompByKey = new Map(nextOut.components.map(c => [c.layerKey, c]));
  const prevCompByKey = new Map(prevOut.components.map(c => [c.layerKey, c]));

  // Map tokenKey -> Map(compFile -> displayName: code component name, else rule name)
  const affectedByToken = new Map<string, Map<string, string>>();
  for (const n of nextPayload.nodes) {
    if (!n.bound) continue;
    const lKey = layerIdentityKey(fileKey, n);
    const layerEntry = layersFile.layers[lKey];
    const nextComp = nextCompByKey.get(lKey);
    const compFile = nextComp?.fileName ?? layerEntry?.match?.rule;
    if (!compFile) continue;
    const codeName = layerEntry?.match?.code?.component;
    for (const ids of Object.values(n.bound)) {
      for (const vid of ids) {
        const v = nextPayload.variables.find(x => x.id === vid);
        if (!v) continue;
        const tk = tokenIdentityKey(fileKey, v);
        const byFile = affectedByToken.get(tk) ?? new Map<string, string>();
        const prevName = byFile.get(compFile);
        byFile.set(compFile, codeName ?? prevName ?? ruleNameFromFile(compFile));
        affectedByToken.set(tk, byFile);
      }
    }
  }

  const mappedTokenKeys = new Set(Object.keys(tokensFile.tokens));
  const existingVarIds = nextPayload.existingVariableIds ? new Set(nextPayload.existingVariableIds) : null;
  const missingVarIds = nextPayload.missingVariableIds ? new Set(nextPayload.missingVariableIds) : null;
  const overriddenTokenProps = new Set<string>();
  for (const t of Object.values(tokensFile.tokens)) {
    if (!t.override) continue;
    if (t.code?.token) overriddenTokenProps.add(t.code.token);
    overriddenTokenProps.add(t.label);
  }
  // 1. Tokens: changed, renamed, orphaned (needs match), new
  for (const [tk, prevEntry] of Object.entries(tokensFile.tokens)) {
    if (prevEntry.fileKey !== fileKey || prevEntry.status === 'skipped') continue;
    const nextVar = nextVarByKey.get(tk);
    if (!nextVar) {
      // Only flag a variable as missing if Figma says it no longer exists;
      // a variable that is merely unused in this frame (present in existingVariableIds) is not missing.
      const figmaSaysMissing = missingVarIds !== null || existingVarIds !== null
        ? Boolean(missingVarIds?.has(prevEntry.id) || (existingVarIds !== null && !existingVarIds.has(prevEntry.id)))
        : prevVarByKey.has(tk);
      if (figmaSaysMissing) {
        const suggestions = scoreClosestOrphanTokens(prevEntry, nextPayload, mappedTokenKeys);
        items.push({
          id: `diff:tok-orphan:${tk}`,
          group: 'needs-match',
          title: `Variable ${sanitizeFigmaLabel(prevEntry.label, 160)} is missing in Figma`,
          detail: `${sanitizeFigmaLabel(prevEntry.label, 160)} (${sanitizeFigmaLabel(prevEntry.value, 120)}) was deleted or recreated in another collection. Components use the value only until matched.`,
          targetKey: tk,
          before: prevEntry.value,
          suggestions,
          decision: 'pending'
        });
      } else if (prevEntry.status === 'orphaned' && existingVarIds?.has(prevEntry.id)) {
        items.push({
          id: `diff:tok-restored:${tk}`,
          group: 'back-in-figma',
          title: `Back in Figma: ${sanitizeFigmaLabel(prevEntry.label, 160)} (same Figma ID)`,
          detail: 'Same Figma variable ID; previous mapping restored.',
          targetKey: tk,
          decision: 'accepted'
        });
      }
      continue;
    }

    const nextLabel = sanitizeFigmaLabel(nextVar.name, 160);
    if (prevEntry.status === 'orphaned') {
      items.push({
        id: `diff:tok-restored:${tk}`,
        group: 'back-in-figma',
        title: `Back in Figma: ${nextLabel} (same Figma ID)`,
        detail: 'Same Figma variable ID; previous mapping restored.',
        targetKey: tk,
        decision: 'accepted'
      });
    }
    if (nextLabel !== prevEntry.label) {
      items.push({
        id: `diff:tok-rename:${tk}`,
        group: 'renamed',
        title: `Renamed variable: ${sanitizeFigmaLabel(prevEntry.label, 160)} -> ${nextLabel}`,
        detail: 'Same Figma variable ID; label updated without re-asking.',
        targetKey: tk,
        before: prevEntry.label,
        after: nextLabel,
        decision: 'accepted'
      });
    }

    const nextVal = formatVariableValue(nextVar, nextPayload.variables);
    if (prevEntry.override) {
      const nowMatches = nextVal === prevEntry.override.localValue;
      const affected = [...(affectedByToken.get(tk)?.keys() ?? [])];
      items.push({
        id: `diff:tok-ov:${tk}`,
        group: 'local-overrides',
        title: nowMatches
          ? `Token ${nextLabel}: Figma now matches your override (${sanitizeFigmaLabel(prevEntry.override.localValue, 120)}). Remove the label?`
          : `Local override on token ${nextLabel}: ${sanitizeFigmaLabel(prevEntry.override.localValue, 120)} (Figma: ${sanitizeFigmaLabel(nextVal, 120)})`,
        detail: `${sanitizeFigmaLabel(prevEntry.override.reason, 400)} (${prevEntry.override.role}, ${prevEntry.override.at.slice(0, 10)})`,
        targetKey: tk,
        before: nextVal,
        after: prevEntry.override.localValue,
        affectedComponents: affected,
        decision: 'pending'
      });
    } else if (nextVal !== prevEntry.value) {
      const byFile = affectedByToken.get(tk);
      const affected = [...(byFile?.keys() ?? [])];
      const affectedNames = [...(byFile?.values() ?? [])];
      items.push({
        id: `diff:tok-change:${tk}`,
        group: 'tokens-changed',
        title: `${nextLabel} ${sanitizeFigmaLabel(prevEntry.value, 120)} -> ${sanitizeFigmaLabel(nextVal, 120)}`,
        detail: affected.length
          ? `${affected.length} component${affected.length === 1 ? '' : 's'} affected (${affectedNames.join(', ')}).`
          : '0 components affected.',
        targetKey: tk,
        before: prevEntry.value,
        after: nextVal,
        affectedComponents: affected,
        decision: 'pending'
      });
    }
  }

  for (const [tk, nextVar] of nextVarByKey.entries()) {
    if (!prevVarByKey.has(tk) && !tokensFile.tokens[tk]) {
      const label = sanitizeFigmaLabel(nextVar.name, 160);
      const collection = sanitizeFigmaLabel(nextVar.collection, 160);
      const val = formatVariableValue(nextVar, nextPayload.variables);
      items.push({
        id: `diff:tok-new:${tk}`,
        group: 'new-in-figma',
        title: `New variable: ${label} (${sanitizeFigmaLabel(val, 120)})`,
        detail: `New ${nextVar.type.toLowerCase()} variable in ${collection}.`,
        targetKey: tk,
        after: val,
        decision: 'pending'
      });
    }
  }

  // 2. Layers: changed, renamed, orphaned (needs match), new, overrides
  const nextAllNodes = nextPayload.nodes;
  const nextNodeByIdentity = new Map<string, (typeof nextAllNodes)[number]>();
  for (const n of nextAllNodes) nextNodeByIdentity.set(layerIdentityKey(fileKey, n), n);

  const mappedLayerKeys = new Set(Object.keys(layersFile.layers));

  for (const [lk, layer] of Object.entries(layersFile.layers)) {
    if (layer.fileKey !== fileKey || layer.frame !== frameId || layer.status === 'skipped') continue;
    const nextNode = nextNodeByIdentity.get(lk);
    if (!nextNode) {
      const suggestions = scoreClosestOrphanLayers(layer, nextPayload, mappedLayerKeys, {
        prevNodes: prevSnapshot.payload.nodes
      });
      items.push({
        id: `diff:layer-orphan:${lk}`,
        group: 'needs-match',
        title: `Needs a match: ${sanitizeFigmaLabel(layer.label)}`,
        detail: 'Layer ID is no longer in this frame (deleted, duplicated, or detached). On spec shows No rule until confirmed.',
        targetKey: lk,
        ...(layer.match?.rule ? { ruleFile: layer.match.rule } : {}),
        suggestions,
        decision: 'pending'
      });
      continue;
    }

    const nextLabel = sanitizeFigmaLabel(nextNode.component?.name ?? nextNode.name);
    if (layer.status === 'orphaned') {
      items.push({
        id: `diff:layer-restored:${lk}`,
        group: 'back-in-figma',
        title: `Back in Figma: ${nextLabel} (same Figma ID)`,
        detail: 'Same Figma ID; previous rule and match restored.',
        targetKey: lk,
        ...(layer.match?.rule ? { ruleFile: layer.match.rule } : {}),
        decision: 'accepted'
      });
    }
    if (nextLabel !== layer.label) {
      items.push({
        id: `diff:layer-rename:${lk}`,
        group: 'renamed',
        title: `Renamed: ${sanitizeFigmaLabel(layer.label)} -> ${nextLabel}`,
        detail: 'Same Figma ID; checks continue using the same rule.',
        targetKey: lk,
        ...(layer.match?.rule ? { ruleFile: layer.match.rule } : {}),
        before: layer.label,
        after: nextLabel,
        decision: 'accepted'
      });
    }

    const prevComp = prevCompByKey.get(lk);
    const nextComp = nextCompByKey.get(lk);
    if (prevComp && nextComp) {
      const prevMap = new Map(prevComp.capture.anatomy[0]!.styles.map(s => [s.property, s.value.computed]));
      const nextMap = new Map(nextComp.capture.anatomy[0]!.styles.map(s => [s.property, s.value.computed]));
      const allProps = new Set([...prevMap.keys(), ...nextMap.keys()]);
      const affectedName = layer.match?.code?.component
        ?? (layer.match?.rule ? ruleNameFromFile(layer.match.rule) : nextLabel);
      for (const prop of allProps) {
        if (prop === 'width' || prop === 'height') continue;
        const before = prevMap.get(prop);
        const after = nextMap.get(prop);
        if (before !== after) {
          const ov = layer.overrides.find(o => o.part === 'container' && o.property === prop);
          if (ov) continue; // Handled in local-overrides group below
          items.push({
            id: `diff:comp:${lk}:${prop}`,
            group: 'components-changed',
            title: `${nextLabel} ${prop} ${before ?? 'unset'} -> ${after ?? 'unset'}`,
            detail: `1 component affected (${affectedName}). Changed in Figma frame ${sanitizeFigmaLabel(prevSnapshot.frameLabel)}.`,
            targetKey: lk,
            ...(layer.match?.rule ? { ruleFile: layer.match.rule } : {}),
            part: 'container',
            property: prop,
            before: before ?? 'unset',
            after: after ?? 'unset',
            decision: 'pending'
          });
        }
      }
    }

    // Always list every active local override on every re-import diff (token overrides are listed once above)
    for (const ov of layer.overrides) {
      if ((ov.part === 'tokens' || ov.property.startsWith('--')) && overriddenTokenProps.has(ov.property)) continue;
      const currentVal = nextComp?.capture.anatomy.find(p => p.part === ov.part)?.styles.find(s => s.property === ov.property)?.value.computed;
      const nowMatches = currentVal === ov.localValue;
      items.push({
        id: `diff:ov:${lk}:${ov.part}:${ov.property}`,
        group: 'local-overrides',
        title: nowMatches
          ? `${sanitizeFigmaLabel(layer.label)} ${ov.property}: Figma now matches your override (${sanitizeFigmaLabel(ov.localValue, 120)}). Remove the label?`
          : `Local override on ${sanitizeFigmaLabel(layer.label)}: ${ov.property} = ${sanitizeFigmaLabel(ov.localValue, 120)} (Figma: ${sanitizeFigmaLabel(currentVal ?? ov.figmaValue, 120)})`,
        detail: `${sanitizeFigmaLabel(ov.reason, 400)} (${ov.role}, ${ov.at.slice(0, 10)})`,
        targetKey: lk,
        ...(layer.match?.rule ? { ruleFile: layer.match.rule } : {}),
        part: ov.part,
        property: ov.property,
        before: currentVal ?? ov.figmaValue,
        after: ov.localValue,
        decision: 'pending'
      });
    }
  }

  const removedLayerKeys = new Set<string>();
  for (const [removedKey, entry] of Object.entries(layersFile.removed ?? {})) {
    if (entry.fileKey !== fileKey || entry.frame !== frameId) continue;
    let presentCount = 0;
    let activeInLayers = false;
    for (const rl of entry.layers) {
      const rlIdentity = layerIdentityKey(rl.fileKey, {
        id: rl.nodeId,
        component: rl.kind === 'component' && rl.componentKey
          ? { key: rl.componentKey, name: rl.label, remote: true }
          : undefined
      });
      removedLayerKeys.add(rlIdentity);
      removedLayerKeys.add(layerIdentityKey(rl.fileKey, { id: rl.nodeId }));
      if (layersFile.layers[rlIdentity] || layersFile.layers[layerIdentityKey(rl.fileKey, { id: rl.nodeId })]) {
        activeInLayers = true;
      }
      if (nextNodeByIdentity.has(rlIdentity) || nextNodeByIdentity.has(layerIdentityKey(fileKey, { id: rl.nodeId }))) {
        presentCount += 1;
      }
    }
    if (presentCount > 0 && !activeInLayers) {
      const nextFp = computeRemovedLayersFingerprint(nextPayload, entry.layers);
      if (!entry.keptRemoved || (entry.figmaFingerprint && nextFp !== entry.figmaFingerprint)) {
        items.push({
          id: `diff:removed-restore:${removedKey}`,
          group: 'removed-in-luci',
          title: `Removed in Luci: ${sanitizeFigmaLabel(entry.label)}`,
          detail: 'Restore it from Figma?',
          targetKey: removedKey,
          ruleFile: entry.ruleFile,
          decision: 'pending'
        });
      }
    }
  }

  for (const node of selectComponentNodes(nextPayload)) {
    const lk = layerIdentityKey(fileKey, node);
    const nodeLk = layerIdentityKey(fileKey, { id: node.id });
    if (!prevCompByKey.has(lk) && !layersFile.layers[lk] && !removedLayerKeys.has(lk) && !removedLayerKeys.has(nodeLk)) {
      const label = sanitizeFigmaLabel(node.component?.name ?? node.name);
      items.push({
        id: `diff:layer-new:${lk}`,
        group: 'new-in-figma',
        title: `New layer: ${label}`,
        detail: 'Add this component as a Figma design rule?',
        targetKey: lk,
        decision: 'pending'
      });
    }
  }

  const root = nextPayload.nodes.find(n => n.id === frameId);
  return {
    version: 1,
    fileKey,
    frameNodeId: frameId,
    importedAt: now,
    snapshot: {
      version: 1,
      fileKey,
      frameNodeId: frameId,
      fileLabel: sanitizeFigmaLabel(nextPayload.figma.fileLabel ?? fileKey),
      frameLabel: sanitizeFigmaLabel(root?.name ?? frameId),
      importedAt: now,
      payload: nextPayload
    },
    items
  };
}

const GROUP_HEADINGS: Readonly<Record<FigmaDiffGroup, string>> = {
  'tokens-changed': 'Tokens changed',
  'components-changed': 'Components changed',
  renamed: 'Renamed (auto-updated)',
  'back-in-figma': 'Back in Figma (auto-updated)',
  'removed-in-luci': 'Removed in Luci',
  'needs-match': 'Needs a match (No rule until confirmed)',
  'new-in-figma': 'New in Figma',
  'code-moved': 'Code moved or renamed',
  'local-overrides': 'Local overrides'
};

export function formatFigmaDiffSummary(items: readonly FigmaDiffItem[]): string {
  if (!items.length) return 'No changes from the last accepted Figma import.';
  const lines: string[] = [];
  for (const group of Object.keys(GROUP_HEADINGS) as FigmaDiffGroup[]) {
    const groupItems = items.filter(i => i.group === group);
    if (!groupItems.length) continue;
    lines.push(`${GROUP_HEADINGS[group]} (${groupItems.length}):`);
    for (const item of groupItems) {
      lines.push(`- ${item.title}`);
      if (item.suggestions?.length) {
        lines.push(`  Suggestions: ${item.suggestions.map(s => `${s.label} (${s.detail ?? ''})`).join('; ')}`);
      }
    }
  }
  return lines.join('\n');
}
