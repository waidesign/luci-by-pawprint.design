/**
 * Lightweight code-side component scanner & rename/move detector for Figma bindings (v0.8, Brief 02 §4.4).
 * Uses `graphify-out/graph.json` when available, otherwise scans UI component files with regex.
 * Zero new dependencies, zero network calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  CodeComponentCandidate,
  FigmaLayersFile,
  FigmaQuestion
} from '@luci-dev/format/figma';
import { locateGraph } from '../codemap/codeMap.js';

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit',
  '.output', 'coverage', '.luci', 'graphify-out', 'out'
]);
const SOURCE_EXT = /\.(tsx|jsx|ts|js|vue|svelte)$/i;
const MAX_SCAN_FILES = 600;

function readGraphComponents(projectDir: string): CodeComponentCandidate[] | null {
  const graph = locateGraph(projectDir);
  if (!graph) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(graph.jsonPath, 'utf8')) as { nodes?: unknown[] };
    if (!Array.isArray(raw.nodes)) return null;
    const seen = new Map<string, CodeComponentCandidate>();
    for (const node of raw.nodes) {
      if (!node || typeof node !== 'object') continue;
      const rec = node as Record<string, unknown>;
      const label = typeof rec['label'] === 'string' ? rec['label'] : typeof rec['name'] === 'string' ? rec['name'] : '';
      const file = typeof rec['file'] === 'string' ? rec['file'] : typeof rec['path'] === 'string' ? rec['path'] : '';
      if (!/^[A-Z][A-Za-z0-9]*$/.test(label) || !file || !SOURCE_EXT.test(file)) continue;
      const rel = path.isAbsolute(file) ? path.relative(projectDir, file).replace(/\\/g, '/') : file.replace(/\\/g, '/');
      const key = `${label}::${rel}`;
      if (!seen.has(key)) seen.set(key, { name: label, file: rel });
    }
    return seen.size > 0 ? [...seen.values()] : null;
  } catch {
    return null;
  }
}

/** Extract exported PascalCase component names from one file's source text. */
export function extractExportedComponents(fileRel: string, source: string): string[] {
  const names = new Set<string>();
  const add = (n: string | undefined) => {
    if (n && /^[A-Z][A-Za-z0-9]*$/.test(n)) names.add(n);
  };

  if (/\.(vue|svelte)$/i.test(fileRel)) {
    const base = path.basename(fileRel, path.extname(fileRel));
    add(base);
  }

  for (const m of source.matchAll(/export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Z][A-Za-z0-9]*)\b/g)) add(m[1]);
  for (const m of source.matchAll(/export\s+(?:const|let|class)\s+([A-Z][A-Za-z0-9]*)\b/g)) add(m[1]);
  for (const m of source.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1]!.split(',')) {
      const alias = part.split(/\s+as\s+/i).pop()?.trim();
      add(alias);
    }
  }
  return [...names];
}

/** Discover UI component exports in the project (`graph.json` when present, else regex scan). */
export function scanCodeComponents(projectDir: string): CodeComponentCandidate[] {
  const fromGraph = readGraphComponents(projectDir);
  if (fromGraph) return fromGraph;

  const out: CodeComponentCandidate[] = [];
  const queue = [projectDir];
  let filesVisited = 0;

  while (queue.length > 0 && filesVisited < MAX_SCAN_FILES) {
    const dir = queue.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (filesVisited >= MAX_SCAN_FILES) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) queue.push(full);
        continue;
      }
      if (!entry.isFile() || !SOURCE_EXT.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
      if (/\.(test|spec)\.[jt]sx?$/i.test(entry.name)) continue;
      filesVisited++;
      let text: string;
      try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
      const rel = path.relative(projectDir, full).replace(/\\/g, '/');
      for (const name of extractExportedComponents(rel, text)) {
        out.push({ name, file: rel });
      }
    }
  }

  return out;
}

/**
 * Detect moved files or renamed component exports for matched Figma layer bindings.
 * Asked once cleanly; never auto-rewrites silently.
 */
export function detectCodeComponentChanges(
  projectDir: string,
  layersFile: FigmaLayersFile,
  now = new Date().toISOString()
): FigmaQuestion[] {
  const current = scanCodeComponents(projectDir);
  const byName = new Map<string, CodeComponentCandidate[]>();
  const byFile = new Map<string, string[]>();

  for (const c of current) {
    const nameList = byName.get(c.name) ?? [];
    nameList.push(c);
    byName.set(c.name, nameList);
    if (c.file) {
      const fList = byFile.get(c.file) ?? [];
      fList.push(c.name);
      byFile.set(c.file, fList);
    }
  }

  const questions: FigmaQuestion[] = [];

  for (const [layerKey, layer] of Object.entries(layersFile.layers)) {
    if (layer.status !== 'matched' || !layer.match?.code?.component || !layer.match.code.file) continue;
    const expectedComp = layer.match.code.component;
    const expectedFile = layer.match.code.file.replace(/\\/g, '/');
    const fullExpected = path.join(projectDir, expectedFile);
    const fileExists = fs.existsSync(fullExpected);

    if (!fileExists) {
      const movedHits = (byName.get(expectedComp) ?? []).filter(c => c.file && c.file !== expectedFile);
      if (movedHits.length === 1) {
        const nextFile = movedHits[0]!.file!;
        questions.push({
          id: `q:code-moved:${layerKey}`,
          kind: 'code-moved',
          fileKey: layer.fileKey,
          frameNodeId: layer.frame,
          targetId: layerKey,
          prompt: `${expectedComp} moved to ${nextFile}?`,
          options: [
            { id: 'confirm', label: `Yes, moved to ${nextFile}`, value: nextFile },
            { id: 'skip', label: 'No, mark No rule until updated' }
          ],
          createdAt: now
        });
      }
      continue;
    }

    const fileExports = byFile.get(expectedFile) ?? extractExportedComponents(expectedFile, fs.readFileSync(fullExpected, 'utf8'));
    if (!fileExports.includes(expectedComp)) {
      const otherExports = fileExports.filter(n => n !== expectedComp);
      if (otherExports.length === 1) {
        const nextName = otherExports[0]!;
        questions.push({
          id: `q:code-renamed:${layerKey}`,
          kind: 'code-renamed',
          fileKey: layer.fileKey,
          frameNodeId: layer.frame,
          targetId: layerKey,
          prompt: `${expectedComp} renamed to ${nextName}?`,
          options: [
            { id: 'confirm', label: `Yes, renamed to ${nextName}`, value: nextName },
            { id: 'skip', label: 'No, keep asking later' }
          ],
          createdAt: now
        });
      }
    }
  }

  return questions;
}
