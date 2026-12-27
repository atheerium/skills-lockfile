import { readFile } from 'node:fs/promises';

/** Issue severities: errors fail verification, warnings fail only with `--strict`. */
export type IssueSeverity = 'error' | 'warning';

export interface Issue {
  severity: IssueSeverity;
  code: string;
  message: string;
  skill?: string;
}

/**
 * One entry of the upstream `skills-lock.json` (version 2). We only read the
 * fields we need and keep the rest untouched; unknown fields are allowed.
 */
export interface LockEntry {
  source?: unknown;
  sourceUrl?: unknown;
  ref?: unknown;
  commit?: unknown;
  sourceType?: unknown;
  skillPath?: unknown;
  skillName?: unknown;
  version?: unknown;
  via?: unknown;
  computedHash?: unknown;
  computedHashScope?: unknown;
  installMode?: unknown;
  subagents?: unknown;
  eveHash?: unknown;
  wellKnownDigest?: unknown;
  [key: string]: unknown;
}

export interface LockFile {
  version: number;
  skills: Record<string, LockEntry>;
}

export type LockReadErrorCode =
  | 'lock-not-found'
  | 'lock-unreadable'
  | 'lock-invalid-json'
  | 'lock-invalid-shape';

export type LockReadResult =
  | { ok: true; lock: LockFile; path: string }
  | { ok: false; path: string; code: LockReadErrorCode; message: string };

export const SUPPORTED_LOCK_VERSION = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
}

/** Read and validate the top-level shape of a `skills-lock.json` file. */
export async function readLockFile(path: string, displayPath: string = path): Promise<LockReadResult> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return {
        ok: false,
        path,
        code: 'lock-not-found',
        message: `${displayPath} not found. Install skills with \`npx skills add <owner/repo>\` so the lockfile is written, then commit it.`,
      };
    }
    return {
      ok: false,
      path,
      code: 'lock-unreadable',
      message: `cannot read ${displayPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return {
      ok: false,
      path,
      code: 'lock-invalid-json',
      message: `${displayPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      path,
      code: 'lock-invalid-shape',
      message: `${displayPath} must be a JSON object with "version" and "skills"`,
    };
  }
  const version = parsed.version;
  const skills = parsed.skills;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return {
      ok: false,
      path,
      code: 'lock-invalid-shape',
      message: `${displayPath} must have a positive integer "version"`,
    };
  }
  if (!isPlainObject(skills)) {
    return {
      ok: false,
      path,
      code: 'lock-invalid-shape',
      message: `${displayPath} must have a "skills" object`,
    };
  }

  return { ok: true, path, lock: { version, skills: skills as Record<string, LockEntry> } };
}

/** A lock key must be usable as a single directory name under `.agents/skills/`. */
export function isSafeSkillName(name: string): boolean {
  if (name.length === 0 || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  return true;
}

function isUnsafeRelativePath(value: string): boolean {
  if (value.includes('\0') || value.includes('\\')) return true;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return true;
  return value.split('/').includes('..');
}

function isHex(value: string, length: number): boolean {
  return new RegExp(`^[0-9a-fA-F]{${length}}$`).test(value);
}

/**
 * Audit the contents of a lockfile: version, entry shapes, hash presence,
 * commit pins, and path safety. Does not touch disk.
 */
export function validateLock(lock: LockFile): Issue[] {
  const issues: Issue[] = [];

  if (lock.version !== SUPPORTED_LOCK_VERSION) {
    issues.push({
      severity: 'error',
      code: lock.version === 1 ? 'legacy-lock' : 'unsupported-version',
      message:
        lock.version === 1
          ? 'skills-lock.json version 1 uses a legacy hash algorithm and cannot be verified. Run `npx skills install` (upstream) to upgrade it to version 2, then commit the result.'
          : `unsupported skills-lock.json version ${String(lock.version)} (this tool verifies version ${SUPPORTED_LOCK_VERSION})`,
    });
    return issues;
  }

  for (const [name, rawEntry] of Object.entries(lock.skills)) {
    if (!isPlainObject(rawEntry)) {
      issues.push({
        severity: 'error',
        code: 'invalid-entry',
        skill: name,
        message: `lock entry "${name}" is not an object`,
      });
      continue;
    }
    const entry = rawEntry as LockEntry;

    if (!isSafeSkillName(name)) {
      issues.push({
        severity: 'error',
        code: 'invalid-name',
        skill: name,
        message: `lock key "${name}" is not a safe skill directory name (no path separators, no "." or "..")`,
      });
    }

    const hash = entry.computedHash;
    if (hash === undefined || hash === '') {
      issues.push({
        severity: 'error',
        code: 'no-hash',
        skill: name,
        message: `"${name}" has no computedHash; run \`npx skills install\` (upstream) to refresh the lock entry`,
      });
    } else if (typeof hash !== 'string' || !isHex(hash, 64)) {
      issues.push({
        severity: 'error',
        code: 'invalid-hash',
        skill: name,
        message: `"${name}" has a computedHash that is not a 64-character hex SHA-256`,
      });
    }

    if (entry.computedHashScope !== undefined && entry.computedHashScope !== 'skill-file') {
      issues.push({
        severity: 'warning',
        code: 'unknown-hash-scope',
        skill: name,
        message: `"${name}" has unknown computedHashScope ${JSON.stringify(entry.computedHashScope)}; treating it as a whole-folder hash`,
      });
    }

    const commit = entry.commit;
    if (commit !== undefined && (typeof commit !== 'string' || !isHex(commit, 40))) {
      issues.push({
        severity: 'warning',
        code: 'invalid-commit',
        skill: name,
        message: `"${name}" has a commit that is not a 40-character hex SHA`,
      });
    }

    if (entry.sourceType === 'github') {
      const hasSource =
        (typeof entry.source === 'string' && entry.source.length > 0) ||
        (typeof entry.sourceUrl === 'string' && entry.sourceUrl.length > 0);
      if (!hasSource) {
        issues.push({
          severity: 'warning',
          code: 'missing-source',
          skill: name,
          message: `"${name}" is a GitHub skill without a source`,
        });
      }
      if (commit === undefined || commit === '') {
        issues.push({
          severity: 'warning',
          code: 'unpinned',
          skill: name,
          message: `"${name}" is not pinned to a commit; restores can resolve to different upstream content. Run \`npx skills update <name>\` (upstream) to record a commit`,
        });
      }
    }

    if (entry.skillPath !== undefined) {
      if (typeof entry.skillPath !== 'string') {
        issues.push({
          severity: 'warning',
          code: 'invalid-skill-path',
          skill: name,
          message: `"${name}" has a non-string skillPath`,
        });
      } else if (isUnsafeRelativePath(entry.skillPath)) {
        issues.push({
          severity: 'warning',
          code: 'unsafe-skill-path',
          skill: name,
          message: `"${name}" has a suspicious skillPath ${JSON.stringify(entry.skillPath)} (absolute path, backslash, or "..")`,
        });
      }
    }
  }

  return issues;
}
