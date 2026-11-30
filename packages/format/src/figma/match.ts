/**
 * Figma layer identity matching, structure signature grouping, duplicated-file detection,
 * and closest-match scoring for orphaned layers and variables (v0.8, Brief 02 §2 & §4.3).
 * Pure and browser-safe.
 */
import { formatVariableValue, selectComponentNodes } from './normalize.js';
import { normalizeTokenSlug } from './tokens.js';
import {
  layerIdentityKey,
  normalizeFrameNodeId,
  quoteFigmaText,
  sanitizeFigmaLabel,
  tokenIdentityKey,
  type FigmaImportPayload,
  type FigmaLayerEntry,
  type FigmaLayersFile,
  type FigmaNode,
  type FigmaQuestion,
  type FigmaQuestionOption,
  type FigmaTokenEntry,
  type FigmaTokensFile,
  type FigmaVariable
} from './schema.js';

export interface CodeComponentCandidate {
  name: string;
  file?: string;
  selector?: string;
}

/** Normalize component / layer names for step-2 first-match comparison ("Stat Card" === "StatCard" === "stat-card"). */
export function normalizeComponentName(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** Deterministic structural signature of a node subtree (child types, normalized labels, depth, layout direction). */
export function computeStructureSignature(nodes: readonly FigmaNode[], rootId: string): string {
  const byParent = new Map<string, FigmaNode[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    const list = byParent.get(n.parentId) ?? [];
    list.push(n);
    byParent.set(n.parentId, list);
  }
  const byId = new Map(nodes.map(n => [n.id, n]));
  const root = byId.get(rootId);
  if (!root) return '';

  const tokens: string[] = [];
  const walk = (n: FigmaNode, depth: number) => {
    if (depth > 4) return;
    const dir = n.layout?.mode ?? 'NONE';
    const label = normalizeComponentName(sanitizeFigmaLabel(n.name));
    tokens.push(`${depth}:${n.type}:${dir}:${label}`);
    for (const child of byParent.get(n.id) ?? []) {
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return tokens.join('|').slice(0, 480);
}

function signatureTokens(sig: string): Set<string> {
  if (!sig) return new Set();
  return new Set(sig.split('|').filter(Boolean));
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function labelSimilarity(a: string, b: string): number {
  const sa = normalizeComponentName(a);
  const sb = normalizeComponentName(b);
  if (!sa && !sb) return 1;
  if (sa === sb) return 1;
  if (!sa || !sb) return 0;
  const bigrams = (s: string) => {
    const out = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  };
  return jaccard(bigrams(sa), bigrams(sb));
}

/** Detect if a newly encountered fileKey looks like a duplicate of a previously imported file (same frame ID & label). */
export function detectDuplicateFileOffer(
  layersFile: FigmaLayersFile,
  payload: FigmaImportPayload
): { sourceFileKey: string; sourceFileLabel: string; question: FigmaQuestion } | null {
  if (layersFile.files[payload.figma.fileKey]) return null;
  const frameId = normalizeFrameNodeId(payload.figma.frameNodeId);
  const root = payload.nodes.find(n => n.id === frameId);
  const frameLabel = normalizeComponentName(sanitizeFigmaLabel(root?.name ?? ''));
  for (const [existingKey, info] of Object.entries(layersFile.files)) {
    const prevFrame = info.frames[frameId];
    if (!prevFrame) continue;
    if (!frameLabel || normalizeComponentName(prevFrame.label) === frameLabel) {
      return {
        sourceFileKey: existingKey,
        sourceFileLabel: info.label,
        question: {
          id: `q:dup:${payload.figma.fileKey}:${frameId}`,
          kind: 'duplicate-file',
          fileKey: payload.figma.fileKey,
          frameNodeId: frameId,
          targetId: existingKey,
          prompt: `This looks like a copy of ${quoteFigmaText(info.label)}. Use the same layer and token matches?`,
          options: [
            { id: 'reuse', label: `Yes, reuse matches from ${quoteFigmaText(info.label)}`, value: existingKey },
            { id: 'fresh', label: 'No, start fresh' }
          ],
          createdAt: new Date().toISOString()
        }
      };
    }
  }
  return null;
}

export interface GroupProposal {
  groupKey: string;
  label: string;
  nodes: FigmaNode[];
  question: FigmaQuestion;
}

/** Find sets of non-instance layers that share the same label and structural signature (e.g. 4 Stat Card frames). */
export function proposeSameNameGroups(
  payload: FigmaImportPayload,
  layersFile?: FigmaLayersFile,
  now = new Date().toISOString()
): GroupProposal[] {
  const candidates = selectComponentNodes(payload).filter(
    n => n.type !== 'INSTANCE' && !n.component
  );
  const buckets = new Map<string, { label: string; sig: string; nodes: FigmaNode[] }>();
  for (const n of candidates) {
    const key = layerIdentityKey(payload.figma.fileKey, n);
    if (layersFile?.layers[key]?.group !== undefined) continue;
    const label = sanitizeFigmaLabel(n.name);
    const sig = computeStructureSignature(payload.nodes, n.id);
    const bucketKey = `${normalizeComponentName(label)}::${sig}`;
    const existing = buckets.get(bucketKey) ?? { label, sig, nodes: [] };
    existing.nodes.push(n);
    buckets.set(bucketKey, existing);
  }
  const out: GroupProposal[] = [];
  for (const [, bucket] of buckets.entries()) {
    if (bucket.nodes.length < 2) continue;
    const groupSlug = normalizeTokenSlug(bucket.label);
    out.push({
      groupKey: groupSlug,
      label: bucket.label,
      nodes: bucket.nodes,
      question: {
        id: `q:group:${payload.figma.fileKey}:${payload.figma.frameNodeId}:${groupSlug}`,
        kind: 'group-frames',
        fileKey: payload.figma.fileKey,
        frameNodeId: payload.figma.frameNodeId,
        targetId: bucket.nodes.map(n => layerIdentityKey(payload.figma.fileKey, n)).join(','),
        prompt: `${bucket.nodes.length} frames called ${quoteFigmaText(bucket.label)} have the same structure. Are they one component in your code?`,
        options: [
          { id: 'one-component', label: 'Yes, one component', value: groupSlug },
          { id: 'separate', label: 'No, keep separate' }
        ],
        createdAt: now
      }
    });
  }
  return out;
}

export interface LayerMatchResult {
  matched: { layerKey: string; node: FigmaNode; how: 'code-connect' | 'name'; component: string; file?: string; selector?: string }[];
  unmatched: { layerKey: string; node: FigmaNode; question: FigmaQuestion }[];
}

/**
 * Perform first-pass matching for component candidates:
 * 1) Code Connect (`node.codeConnect`)
 * 2) Unique normalized name match against project code components
 * 3) Zero or multiple matches -> ask the person once
 */
export function matchLayersFirstPass(
  payload: FigmaImportPayload,
  codeCandidates: readonly CodeComponentCandidate[],
  existingLayers?: FigmaLayersFile,
  now = new Date().toISOString()
): LayerMatchResult {
  const candidates = selectComponentNodes(payload);
  const byNorm = new Map<string, CodeComponentCandidate[]>();
  for (const c of codeCandidates) {
    const norm = normalizeComponentName(c.name);
    if (!norm) continue;
    const list = byNorm.get(norm) ?? [];
    list.push(c);
    byNorm.set(norm, list);
  }

  const matched: LayerMatchResult['matched'] = [];
  const unmatched: LayerMatchResult['unmatched'] = [];
  const seenKeys = new Set<string>();

  for (const node of candidates) {
    const layerKey = layerIdentityKey(payload.figma.fileKey, node);
    if (seenKeys.has(layerKey)) continue;
    seenKeys.add(layerKey);

    const prev = existingLayers?.layers[layerKey];
    if (prev && (prev.status === 'matched' || prev.status === 'skipped' || prev.status === 'waiting-for-build')) {
      continue;
    }

    const label = sanitizeFigmaLabel(node.component?.name ?? node.name);

    // 1) Code Connect
    if (node.codeConnect) {
      matched.push({
        layerKey,
        node,
        how: 'code-connect',
        component: sanitizeFigmaLabel(node.codeConnect.componentName, 200),
        file: sanitizeFigmaLabel(node.codeConnect.source, 400).replace(/\s+/g, '')
      });
      continue;
    }

    // 2) Exact unique normalized name
    const norm = normalizeComponentName(label);
    const hits = byNorm.get(norm) ?? [];
    if (hits.length === 1) {
      const hit = hits[0]!;
      matched.push({
        layerKey,
        node,
        how: 'name',
        component: hit.name,
        ...(hit.file ? { file: hit.file } : {}),
        ...(hit.selector ? { selector: hit.selector } : {})
      });
      continue;
    }

    // 3) Zero or ambiguous matches -> ask once in toolbar/CLI
    const candidateOptions: FigmaQuestionOption[] = hits.slice(0, 6).map(h => ({
      id: `code:${h.name}`,
      label: h.file ? `${h.name} (${h.file})` : h.name,
      value: h.name,
      ...(h.file ? { detail: h.file } : {})
    }));
    unmatched.push({
      layerKey,
      node,
      question: {
        id: `q:layer:${layerKey}`,
        kind: 'layer-match',
        fileKey: payload.figma.fileKey,
        frameNodeId: payload.figma.frameNodeId,
        targetId: layerKey,
        prompt: `Which part of your app builds ${quoteFigmaText(label)}?`,
        options: [
          ...candidateOptions,
          { id: 'waiting-for-build', label: 'Not built yet' },
          { id: 'skip', label: "Don't check this layer" }
        ],
        allowCustomInput: true,
        allowPointOnPage: true,
        createdAt: now
      }
    });
  }

  return { matched, unmatched };
}

/**
 * Score candidate replacement nodes for an orphaned layer (deleted, replaced, duplicated, or detached).
 * `detachedFrom` matching the orphan's component/node ID is the strongest signal; otherwise weighted
 * sum of structure signature (0.4), label similarity (0.3), same parent (0.2), and size ratio (0.1).
 */
export function scoreClosestOrphanLayers(
  orphan: FigmaLayerEntry,
  payload: FigmaImportPayload,
  alreadyMappedKeys: ReadonlySet<string>
): FigmaQuestionOption[] {
  const orphanSig = signatureTokens(orphan.signature ?? '');
  const scored: { score: number; option: FigmaQuestionOption }[] = [];

  for (const node of payload.nodes) {
    if (node.id === payload.figma.frameNodeId) continue;
    const key = layerIdentityKey(payload.figma.fileKey, node);
    if (alreadyMappedKeys.has(key)) continue;

    const reasons: string[] = [];
    let score = 0;

    if (node.detachedFrom) {
      if (
        (node.detachedFrom.type === 'library' && node.detachedFrom.componentKey === orphan.componentKey) ||
        (node.detachedFrom.type === 'local' && node.detachedFrom.componentId === orphan.nodeId)
      ) {
        score += 1.0;
        reasons.push(`detached from ${orphan.label}`);
      }
    }

    const candSig = signatureTokens(computeStructureSignature(payload.nodes, node.id));
    const sigScore = jaccard(orphanSig, candSig);
    if (sigScore > 0.25) {
      score += sigScore * 0.4;
      reasons.push('matching structure');
    }

    const lblScore = labelSimilarity(orphan.label, node.name);
    if (lblScore > 0.25) {
      score += lblScore * 0.3;
      reasons.push('similar name');
    }

    if (node.parentId === orphan.frame) {
      score += 0.2;
      reasons.push('same frame');
    }

    if (node.size && node.size.width > 0 && node.size.height > 0) {
      score += 0.05;
    }

    if (score >= 0.2) {
      const label = sanitizeFigmaLabel(node.name);
      scored.push({
        score,
        option: {
          id: `rematch:${key}`,
          label: `${label} (${node.id})`,
          detail: reasons.join(', ') || 'candidate in frame',
          score: Number(score.toFixed(3)),
          value: key
        }
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(s => s.option);
}

/**
 * Score candidate replacement variables for an orphaned token (deleted, recreated, or recreated in another collection).
 * Weights: normalized label ignoring collection (0.5), resolved value & type (0.3), scopes (0.1), collection (0.1).
 */
export function scoreClosestOrphanTokens(
  orphan: FigmaTokenEntry,
  payload: FigmaImportPayload,
  alreadyMappedKeys: ReadonlySet<string>
): FigmaQuestionOption[] {
  const orphanBase = orphan.label.split('/').pop() ?? orphan.label;
  const scored: { score: number; option: FigmaQuestionOption }[] = [];

  for (const v of payload.variables) {
    const key = tokenIdentityKey(payload.figma.fileKey, v);
    if (alreadyMappedKeys.has(key)) continue;

    let score = 0;
    const reasons: string[] = [];

    const candBase = v.name.split('/').pop() ?? v.name;
    if (normalizeTokenSlug(v.name) === normalizeTokenSlug(orphan.label)) {
      score += 0.5;
      reasons.push('same name');
    } else if (normalizeTokenSlug(candBase) === normalizeTokenSlug(orphanBase)) {
      score += 0.4;
      reasons.push('same token suffix');
    }

    const candVal = formatVariableValue(v, payload.variables);
    if (v.type === orphan.type && candVal.toLowerCase() === orphan.value.toLowerCase()) {
      score += 0.3;
      reasons.push(`same value (${candVal})`);
    }

    if (v.collection === orphan.collection) {
      score += 0.1;
      reasons.push('same collection');
    }

    if (v.scopes?.length) {
      score += 0.05;
    }

    if (score >= 0.3) {
      const label = sanitizeFigmaLabel(v.name, 160);
      scored.push({
        score,
        option: {
          id: `rematch-tok:${key}`,
          label: `${label} in ${v.collection} (${candVal})`,
          detail: reasons.join(', '),
          score: Number(score.toFixed(3)),
          value: key
        }
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(s => s.option);
}
