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

export interface UserProfile {
  role: ReviewerRole;
}

export function isReviewerRole(value: unknown): value is ReviewerRole {
  return typeof value === 'string' && (REVIEWER_ROLES as readonly string[]).includes(value);
}

export function userProfilePath(homeDir?: string): string {
  return path.join(homeDir ?? luciHome(), USER_PROFILE_FILE);
}

/** True when ~/.luci/profile.json exists and contains a valid role. */
export function hasSavedUserRole(homeDir?: string): boolean {
  const file = userProfilePath(homeDir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { role?: unknown };
    return isReviewerRole(raw?.role);
  } catch {
    return false;
  }
}

/** Read the user's saved role, falling back to "Designer" when unset or unreadable. */
export function readUserRole(homeDir?: string): ReviewerRole {
  const file = userProfilePath(homeDir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { role?: unknown };
    return isReviewerRole(raw?.role) ? raw.role : DEFAULT_USER_ROLE;
  } catch {
    return DEFAULT_USER_ROLE;
  }
}

export function readUserProfile(homeDir?: string): { role: ReviewerRole; saved: boolean } {
  const saved = hasSavedUserRole(homeDir);
  return { role: readUserRole(homeDir), saved };
}

/** Save the user's role to ~/.luci/profile.json (roles only, never personal names). */
export function writeUserRole(role: ReviewerRole, homeDir?: string): { role: ReviewerRole; file: string } {
  if (!isReviewerRole(role)) {
    throw new Error(`Invalid role "${String(role)}". Expected one of: ${REVIEWER_ROLES.join(', ')}`);
  }
  const file = userProfilePath(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify({ role }, null, 2)}\n`);
  return { role, file };
}
