/**
 * The app addresses the person allowed: `serve.allowedOrigins` in .luci/brain.json. Exact addresses
 * ("http://localhost:5173"), only on this computer; anything else in the list is ignored.
 */
import path from 'node:path';
import { MEMORY_FILES, PRODUCT } from '@luci-dev/format';
import { memoryDir, readBrainJsonObject, writeAtomic } from '@luci-dev/brain';

/**
 * The hosts a page on this computer can have: localhost, 127.0.0.1, [::1] or a *.localhost name.
 * A name has only letters, digits, "-" and "_": URLs also allow "*", "$", ";" and "`", and an address
 * is printed inside a command to copy.
 */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|(?:[a-z0-9_-]+\.)+localhost)$/;

function parse(address: string): URL | null {
  try { return new URL(address); } catch { return null; }
}

/** An origin a page on this machine has: http(s) on localhost, 127.0.0.1, [::1] or a *.localhost name. */
export function isLoopbackOrigin(origin: string): boolean {
  const u = parse(origin);
  return u !== null && (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOST.test(u.hostname);
}

/** The origin of an address someone typed or copied (its "/" at the end is fine); null when it is not one on this computer. */
export function localAddress(address: string): string | null {
  const u = parse(address);
  if (!u || !isLoopbackOrigin(address) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
  return u.origin;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The project's allowed addresses. Never throws: a file that can't be read allows nothing. */
export function readAllowedOrigins(projectDir: string): string[] {
  let serve: unknown;
  try { serve = readBrainJsonObject(projectDir)?.['serve']; } catch { return []; }
  const list = isRecord(serve) ? serve['allowedOrigins'] : undefined;
  if (!Array.isArray(list)) return [];
  return list.filter((entry): entry is string => typeof entry === 'string' && localAddress(entry) === entry);
}

/** Add an address to `serve.allowedOrigins`, leaving the rest of brain.json as it is. */
export function allowOrigin(projectDir: string, origin: string): void {
  if (readAllowedOrigins(projectDir).includes(origin)) return;
  const existing = readBrainJsonObject(projectDir);
  if (!existing) {
    throw new Error(`No ${PRODUCT.projectDir}/${MEMORY_FILES.brain} in ${projectDir}. Run \`${PRODUCT.command} init\` first.`);
  }
  const serve = isRecord(existing['serve']) ? existing['serve'] : {};
  const list = Array.isArray(serve['allowedOrigins']) ? serve['allowedOrigins'] as unknown[] : [];
  const next = { ...existing, serve: { ...serve, allowedOrigins: [...list, origin] } };
  writeAtomic(path.join(memoryDir(projectDir), MEMORY_FILES.brain), `${JSON.stringify(next, null, 2)}\n`);
}
