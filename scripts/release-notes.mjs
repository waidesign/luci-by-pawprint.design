// Extracts a version's release notes section from CHANGELOG.md (used by .github/workflows/release.yml).
// Usage: node scripts/release-notes.mjs <version> [--changelog <path>]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract the markdown body under `## <version>` (accepts optional leading `v` and trailing date/text)
 * from CHANGELOG.md up to the next `## ` heading. Returns empty string if not found.
 */
export function extractChangelogSection(changelogMarkdown, version) {
  const clean = String(version ?? '').trim().replace(/^v/i, '');
  if (!clean) return '';

  const lines = String(changelogMarkdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const headingRe = new RegExp(`^##\\s+v?${escapeRegExp(clean)}(?:$|\\s|\\()`, 'i');

  let collecting = false;
  const body = [];
  for (const line of lines) {
    if (!collecting) {
      if (headingRe.test(line.trim())) collecting = true;
      continue;
    }
    if (/^##\s+/.test(line.trim())) break;
    body.push(line.trimEnd());
  }

  return body.join('\n').trim();
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isCli && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  let version = '';
  let changelogPath = 'CHANGELOG.md';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--changelog') {
      changelogPath = args[++i] ?? changelogPath;
    } else if (!version) {
      version = args[i] ?? '';
    }
  }
  if (!version) {
    console.error('Usage: node scripts/release-notes.mjs <version> [--changelog <path>]');
    process.exit(1);
  }
  const resolved = path.resolve(changelogPath);
  const raw = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
  const notes = extractChangelogSection(raw, version);
  if (notes) {
    process.stdout.write(`${notes}\n`);
  }
}
