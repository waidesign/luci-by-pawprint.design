/**
 * User-local role profile (~/.luci/profile.json, Brief 01 req. 25).
 * Stores roles only (validated against REVIEWER_ROLES, default "Designer") — never personal names.
 * Never written inside any project repo.
 */
import fs from 'node:fs';
import path from 'node:path';
import { REVIEWER_ROLES, type ReviewerRole } from '@luci-dev/format/feedback';
import { luciHome } from './paths.js';
import { writeAtomic } from '../feedback/feedbackStore.js';

export const USER_PROFILE_FILE = 'profile.json';
export const DEFAULT_USER_ROLE: ReviewerRole = 'Designer';

export interface UpdatePreferences {
  /** Check npm/GitHub Releases for newer Luci versions (default true, 24h cache, zero telemetry). */
  check: boolean;
  /** Automatically upgrade the Luci CLI when a newer version is found (default false, opt-in). */
  auto: boolean;
  /** Version explicitly dismissed/skipped by the user (e.g. "0.7.0"). */
  dismissedVersion: string | null;
}

export const DEFAULT_UPDATE_PREFERENCES: Readonly<UpdatePreferences> = {
  check: true,
  auto: false,
  dismissedVersion: null
};

export interface UserProfile {
  role: ReviewerRole;
  updates?: UpdatePreferences;
}

function readRawProfile(homeDir?: string): Record<string, unknown> {
  const file = userProfilePath(homeDir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function isReviewerRole(value: unknown): value is ReviewerRole {
  return typeof value === 'string' && (REVIEWER_ROLES as readonly string[]).includes(value);
}

export function userProfilePath(homeDir?: string): string {
  return path.join(homeDir ?? luciHome(), USER_PROFILE_FILE);
}

/** True when ~/.luci/profile.json exists and contains a valid role. */
export function hasSavedUserRole(homeDir?: string): boolean {
  return isReviewerRole(readRawProfile(homeDir)['role']);
}

/** Read the user's saved role, falling back to "Designer" when unset or unreadable. */
export function readUserRole(homeDir?: string): ReviewerRole {
  const role = readRawProfile(homeDir)['role'];
  return isReviewerRole(role) ? role : DEFAULT_USER_ROLE;
}

export function readUserProfile(homeDir?: string): { role: ReviewerRole; saved: boolean } {
  const saved = hasSavedUserRole(homeDir);
  return { role: readUserRole(homeDir), saved };
}

/** Read update check & auto-update preferences from ~/.luci/profile.json. */
export function readUpdatePreferences(homeDir?: string): UpdatePreferences {
  const raw = readRawProfile(homeDir)['updates'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_UPDATE_PREFERENCES };
  }
  const obj = raw as Record<string, unknown>;
  return {
    check: typeof obj['check'] === 'boolean' ? obj['check'] : DEFAULT_UPDATE_PREFERENCES.check,
    auto: typeof obj['auto'] === 'boolean' ? obj['auto'] : DEFAULT_UPDATE_PREFERENCES.auto,
    dismissedVersion: typeof obj['dismissedVersion'] === 'string' && obj['dismissedVersion'].trim()
      ? obj['dismissedVersion'].trim()
      : null
  };
}

/** Save update check / auto-update preferences to ~/.luci/profile.json (preserving role). */
export function writeUpdatePreferences(
  patch: Partial<UpdatePreferences>,
  homeDir?: string
): UpdatePreferences {
  const existing = readRawProfile(homeDir);
  const current = readUpdatePreferences(homeDir);
  const next: UpdatePreferences = {
    check: patch.check !== undefined ? Boolean(patch.check) : current.check,
    auto: patch.auto !== undefined ? Boolean(patch.auto) : current.auto,
    dismissedVersion: patch.dismissedVersion !== undefined
      ? (patch.dismissedVersion ? String(patch.dismissedVersion).trim() : null)
      : current.dismissedVersion
  };
  const payload: Record<string, unknown> = { ...existing, updates: next };
  const file = userProfilePath(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
  return next;
}

/** Save the user's role to ~/.luci/profile.json (roles only, never personal names; preserves update prefs). */
export function writeUserRole(role: ReviewerRole, homeDir?: string): { role: ReviewerRole; file: string } {
  if (!isReviewerRole(role)) {
    throw new Error(`Invalid role "${String(role)}". Expected one of: ${REVIEWER_ROLES.join(', ')}`);
  }
  const existing = readRawProfile(homeDir);
  const file = userProfilePath(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify({ ...existing, role }, null, 2)}\n`);
  return { role, file };
}
