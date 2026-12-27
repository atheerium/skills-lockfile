import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { computeSkillFolderHash, hashSkillFiles } from './hash.js';
import {
  SUPPORTED_LOCK_VERSION,
  isSafeSkillName,
  readLockFile,
  validateLock,
  type Issue,
  type LockEntry,
} from './lock.js';

export type SkillStatus = 'ok' | 'modified' | 'missing' | 'untracked' | 'invalid';

export interface SkillResult {
  name: string;
  status: SkillStatus;
  source?: string;
  sourceType?: string;
  commit?: string;
  expectedHash?: string;
  actualHash?: string;
  detail?: string;
}

export interface VerifySummary {
  total: number;
  ok: number;
  modified: number;
  missing: number;
  untracked: number;
  invalid: number;
  errors: number;
  warnings: number;
}

export interface VerifyReport {
  ok: boolean;
  dir: string;
  lockfile: string;
  skillsDir: string;
  lockVersion: number | null;
  summary: VerifySummary;
  skills: SkillResult[];
  issues: Issue[];
}

export interface VerifyOptions {
  /** Project root (or directory containing `skills-lock.json`). Defaults to cwd. */
  dir: string;
  /** Override lockfile path. */
  lockPath?: string;
  /** Override skills directory. Defaults to `<dir>/.agents/skills`. */
  skillsDir?: string;
  /** Do not fail on installed skills that are absent from the lockfile. */
  allowUntracked?: boolean;
  /** Treat lockfile warnings (unpinned commits, unsafe paths) as failures. */
  strict?: boolean;
}

function displayPath(target: string, base: string): string {
  const rel = relative(base, target);
  if (rel === '') return '.';
  if (rel.startsWith('..') || isAbsolute(rel)) return target;
  return rel.split('\\').join('/');
}

/** Find the SKILL.md entry inside a directory (case-insensitive), or null. */
export async function findSkillMd(dir: string): Promise<string | null> {
  const entries = await readdir(dir).catch(() => null);
  if (!entries) return null;
  return entries.find((entry) => entry.toLowerCase() === 'skill.md') ?? null;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function hashInstalledSkill(
  skillDir: string,
  skillMdFile: string,
  entry: LockEntry
): Promise<string> {
  if (entry.computedHashScope === 'skill-file') {
    // Upstream hashes the root skill file under the literal path "SKILL.md".
    const content = await readFile(join(skillDir, skillMdFile));
    return hashSkillFiles([{ path: 'SKILL.md', content }]);
  }
  return computeSkillFolderHash(skillDir);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Verify installed skills against `skills-lock.json`. Read-only and offline:
 * it never writes to disk and never touches the network.
 */
export async function verifySkills(options: VerifyOptions): Promise<VerifyReport> {
  const dir = resolve(options.dir);
  const lockPath = resolve(options.lockPath ?? join(dir, 'skills-lock.json'));
  const skillsDir = resolve(options.skillsDir ?? join(dir, '.agents', 'skills'));
  const lockDisplay = displayPath(lockPath, dir);
  const skillsDisplay = displayPath(skillsDir, dir);

  const skills: SkillResult[] = [];
  const issues: Issue[] = [];
  let lockVersion: number | null = null;

  const read = await readLockFile(lockPath, lockDisplay);
  if (!read.ok) {
    issues.push({ severity: 'error', code: read.code, message: read.message });
    return finalize({ dir, lockfile: lockDisplay, skillsDir: skillsDisplay, lockVersion, skills, issues, options });
  }

  const lock = read.lock;
  lockVersion = lock.version;
  issues.push(...validateLock(lock));

  const supported = lock.version === SUPPORTED_LOCK_VERSION;

  if (supported) {
    for (const name of Object.keys(lock.skills).sort(compareStrings)) {
      const entry = lock.skills[name];
      if (entry === undefined || entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        skills.push({ name, status: 'invalid', detail: 'lock entry is not an object' });
        continue;
      }

      const result: SkillResult = {
        name,
        status: 'ok',
        source: stringField(entry.source) ?? stringField(entry.sourceUrl),
        sourceType: stringField(entry.sourceType),
        commit: stringField(entry.commit),
        expectedHash: stringField(entry.computedHash),
      };

      if (!isSafeSkillName(name)) {
        result.status = 'invalid';
        result.detail = 'unsafe skill name in lockfile';
        skills.push(result);
        continue;
      }

      const expected = stringField(entry.computedHash);
      if (expected === undefined || !/^[0-9a-fA-F]{64}$/.test(expected)) {
        result.status = 'invalid';
        result.detail = 'missing or invalid computedHash in lockfile';
        skills.push(result);
        continue;
      }
      result.expectedHash = expected.toLowerCase();

      const skillDir = join(skillsDir, name);
      if (!(await isDirectory(skillDir))) {
        result.status = 'missing';
        result.detail = `not installed at ${displayPath(skillDir, dir)}`;
        skills.push(result);
        continue;
      }
      const skillMdFile = await findSkillMd(skillDir);
      if (!skillMdFile) {
        result.status = 'missing';
        result.detail = `no SKILL.md in ${displayPath(skillDir, dir)}`;
        skills.push(result);
        continue;
      }

      try {
        const actual = await hashInstalledSkill(skillDir, skillMdFile, entry);
        result.actualHash = actual;
        if (actual !== result.expectedHash) {
          result.status = 'modified';
          result.detail = 'installed files differ from computedHash in lockfile';
        }
      } catch (error) {
        result.status = 'invalid';
        result.detail = `cannot hash installed skill: ${error instanceof Error ? error.message : String(error)}`;
      }
      skills.push(result);
    }
  }

  // Installed skill directories that have no lock entry.
  const installedEntries = await readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  const untrackedNames: string[] = [];
  for (const entry of installedEntries) {
    if (Object.hasOwn(lock.skills, entry.name)) continue;
    if (entry.name === '.' || entry.name === '..') continue;
    const fullPath = join(skillsDir, entry.name);
    if (!(await isDirectory(fullPath))) continue;
    if (!(await findSkillMd(fullPath))) continue;
    untrackedNames.push(entry.name);
  }
  for (const name of untrackedNames.sort(compareStrings)) {
    skills.push({
      name,
      status: 'untracked',
      detail: 'installed skill is not recorded in the lockfile',
    });
  }

  return finalize({ dir, lockfile: lockDisplay, skillsDir: skillsDisplay, lockVersion, skills, issues, options });
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface FinalizeInput {
  dir: string;
  lockfile: string;
  skillsDir: string;
  lockVersion: number | null;
  skills: SkillResult[];
  issues: Issue[];
  options: VerifyOptions;
}

function finalize(input: FinalizeInput): VerifyReport {
  const skillOrder: Record<SkillStatus, number> = {
    modified: 0,
    missing: 1,
    invalid: 2,
    untracked: 3,
    ok: 4,
  };
  const skills = [...input.skills].sort((a, b) => {
    const byStatus = skillOrder[a.status] - skillOrder[b.status];
    return byStatus !== 0 ? byStatus : compareStrings(a.name, b.name);
  });

  const summary: VerifySummary = {
    total: skills.length,
    ok: 0,
    modified: 0,
    missing: 0,
    untracked: 0,
    invalid: 0,
    errors: input.issues.filter((issue) => issue.severity === 'error').length,
    warnings: input.issues.filter((issue) => issue.severity === 'warning').length,
  };
  for (const skill of skills) summary[skill.status] += 1;

  const failing =
    summary.errors > 0 ||
    summary.modified > 0 ||
    summary.missing > 0 ||
    summary.invalid > 0 ||
    (summary.untracked > 0 && !input.options.allowUntracked) ||
    (input.options.strict === true && summary.warnings > 0);

  return {
    ok: !failing,
    dir: input.dir,
    lockfile: input.lockfile,
    skillsDir: input.skillsDir,
    lockVersion: input.lockVersion,
    summary,
    skills,
    issues: input.issues,
  };
}
