import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { resolveCacheDir, type CacheOptions } from './cache.js';
import {
  SUPPORTED_LOCK_VERSION,
  readLockFile,
  validateLock,
  type Issue,
  type LockFile,
  type LockEntry,
} from './lock.js';

export const DEFAULT_API_BASE = 'https://api.github.com';
export const DEFAULT_TIMEOUT_MS = 20_000;

export interface DriftOptions extends CacheOptions {
  /** Project root containing `skills-lock.json`. Defaults to cwd. */
  dir: string;
  lockPath?: string;
  /** Use only cached upstream results; never touches the network. */
  offline?: boolean;
  /** GitHub API base URL (override for tests or GitHub Enterprise). */
  apiBase?: string;
  /** GitHub token; defaults to $GITHUB_TOKEN / $GH_TOKEN. */
  token?: string | null;
  /** Inject a fetch implementation (tests). */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type DriftStatus = 'current' | 'outdated' | 'skipped' | 'error';

export interface DriftResult {
  name: string;
  status: DriftStatus;
  source?: string;
  skillPath?: string;
  commit?: string;
  latestCommit?: string;
  compareUrl?: string;
  cached?: boolean;
  reason?: string;
  error?: string;
}

export interface DriftReport {
  ok: boolean;
  exitCode: 0 | 1 | 2;
  dir: string;
  lockfile: string;
  api: string;
  offline: boolean;
  summary: { total: number; current: number; outdated: number; skipped: number; errors: number };
  results: DriftResult[];
  issues: Issue[];
}

export interface GitHubRepo {
  owner: string;
  repo: string;
}

function displayPath(target: string, base: string): string {
  const rel = relative(base, target);
  if (rel === '' ) return '.';
  if (rel.startsWith('..') || isAbsolute(rel)) return target;
  return rel.split('\\').join('/');
}

function parseShorthand(value: string): GitHubRepo | null {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(value.trim());
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo };
}

function parseGitHubUrl(value: string): GitHubRepo | null {
  const trimmed = value.trim();
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (ssh?.[1] && ssh[2]) return { owner: ssh[1], repo: ssh[2] };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') return null;
  // Reject URLs that may carry credentials or signed tokens.
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1]?.replace(/\.git$/, '');
  if (!owner || !repo) return null;
  return { owner, repo };
}

/** Resolve the GitHub `owner/repo` of a lock entry, or null when it is not a GitHub source. */
export function parseGitHubSource(entry: LockEntry): GitHubRepo | null {
  const sourceType = typeof entry.sourceType === 'string' ? entry.sourceType : undefined;
  if (sourceType !== undefined && sourceType !== 'github') return null;

  if (typeof entry.source === 'string' && entry.source.length > 0) {
    const shorthand = parseShorthand(entry.source);
    if (shorthand) return shorthand;
    const fromSourceUrl = parseGitHubUrl(entry.source);
    if (fromSourceUrl) return fromSourceUrl;
  }
  if (typeof entry.sourceUrl === 'string') {
    const fromUrl = parseGitHubUrl(entry.sourceUrl);
    if (fromUrl) return fromUrl;
  }
  if (sourceType === undefined) return null;
  return null;
}

/** Directory of the skill inside the repo, or undefined for a root/unknown path. */
export function skillRepoDir(skillPath: unknown): string | undefined {
  if (typeof skillPath !== 'string') return undefined;
  const trimmed = skillPath.replace(/^\.\//, '').replace(/\/+$/, '');
  if (trimmed === '' || trimmed === '.' || trimmed.startsWith('/') || trimmed.includes('\\')) return undefined;
  if (trimmed.split('/').includes('..') || trimmed.includes('\0')) return undefined;
  const slash = trimmed.lastIndexOf('/');
  if (slash <= 0) return undefined;
  return trimmed.slice(0, slash);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface CacheRecord {
  key: string;
  owner: string;
  repo: string;
  path: string | null;
  latestCommit: string;
  checkedAt: string;
}

function cachePath(cacheDir: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex');
  return join(cacheDir, 'drift', `${digest}.json`);
}

async function readCache(cacheDir: string, key: string): Promise<CacheRecord | null> {
  try {
    const raw = await readFile(cachePath(cacheDir, key), 'utf8');
    const parsed = JSON.parse(raw) as Partial<CacheRecord>;
    if (parsed.key !== key) return null;
    if (typeof parsed.latestCommit !== 'string' || !/^[0-9a-f]{40}$/i.test(parsed.latestCommit)) return null;
    return parsed as CacheRecord;
  } catch {
    return null;
  }
}

async function writeCache(cacheDir: string, record: CacheRecord): Promise<void> {
  try {
    const file = cachePath(cacheDir, record.key);
    await mkdir(join(cacheDir, 'drift'), { recursive: true });
    await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  } catch {
    // Cache writes are best effort; failing to cache must not fail the check.
  }
}

class DriftHttpError extends Error {}

async function fetchLatestCommit(
  repo: GitHubRepo,
  repoDir: string | undefined,
  options: {
    apiBase: string;
    token: string | null;
    fetchImpl: typeof fetch;
    timeoutMs: number;
  }
): Promise<string> {
  const base = options.apiBase.replace(/\/+$/, '');
  const params = new URLSearchParams({ per_page: '1' });
  if (repoDir !== undefined) params.set('path', repoDir);
  const url = `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/commits?${params.toString()}`;

  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'skills-lockfile',
    'x-github-api-version': '2022-11-28',
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  let response: Response;
  try {
    response = await options.fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DriftHttpError(`request failed: ${message}`);
  }

  if (!response.ok) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    const body = (await response.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ').trim();
    if ((response.status === 403 || response.status === 429) && remaining === '0') {
      throw new DriftHttpError(
        'GitHub API rate limit exceeded; set GITHUB_TOKEN to raise the limit, or run with --offline to use cached results'
      );
    }
    if (response.status === 404) {
      throw new DriftHttpError(
        'repository or commit path not found (private repositories need GITHUB_TOKEN)'
      );
    }
    throw new DriftHttpError(`GitHub API returned HTTP ${response.status}${body ? `: ${body}` : ''}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new DriftHttpError('GitHub API returned invalid JSON');
  }
  if (!Array.isArray(payload)) {
    throw new DriftHttpError('GitHub API returned an unexpected response shape');
  }
  const first = payload[0] as { sha?: unknown } | undefined;
  if (!first) {
    throw new DriftHttpError(
      repoDir === undefined
        ? 'no commits found on the default branch'
        : `no commits found for path "${repoDir}" on the default branch`
    );
  }
  if (typeof first.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(first.sha)) {
    throw new DriftHttpError('GitHub API response has no usable commit sha');
  }
  return first.sha.toLowerCase();
}

function skippedReason(entry: LockEntry): string | null {
  const sourceType = typeof entry.sourceType === 'string' ? entry.sourceType : undefined;
  if (sourceType !== undefined && sourceType !== 'github') {
    return `not a GitHub source (sourceType: ${sourceType})`;
  }
  return null;
}

/**
 * Detect upstream drift: for every GitHub-sourced lock entry pinned to a
 * commit, ask GitHub for the latest commit touching that skill's path on the
 * default branch. Results are cached under `<cache>/drift/` for `--offline`.
 */
export async function detectDrift(options: DriftOptions): Promise<DriftReport> {
  const dir = resolve(options.dir);
  const lockPath = resolve(options.lockPath ?? join(dir, 'skills-lock.json'));
  const lockDisplay = displayPath(lockPath, dir);
  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const offline = options.offline === true;
  const cacheDir = resolveCacheDir(options);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = options.token !== undefined ? options.token : (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? null);

  const results: DriftResult[] = [];
  const issues: Issue[] = [];

  const read = await readLockFile(lockPath, lockDisplay);
  if (!read.ok) {
    issues.push({ severity: 'error', code: read.code, message: read.message });
    return finalize(dir, lockDisplay, apiBase, offline, results, issues);
  }

  const lock: LockFile = read.lock;
  issues.push(...validateLock(lock));
  if (lock.version !== SUPPORTED_LOCK_VERSION) {
    return finalize(dir, lockDisplay, apiBase, offline, results, issues);
  }

  for (const name of Object.keys(lock.skills).sort(compareStrings)) {
    const rawEntry = lock.skills[name];
    if (rawEntry === null || rawEntry === undefined || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      results.push({ name, status: 'error', error: 'lock entry is not an object' });
      continue;
    }
    const entry = rawEntry;
    const source = typeof entry.source === 'string' ? entry.source : undefined;
    const skillPath = typeof entry.skillPath === 'string' ? entry.skillPath : undefined;

    const skip = skippedReason(entry);
    if (skip !== null) {
      results.push({ name, status: 'skipped', source, skillPath, reason: skip });
      continue;
    }

    const repo = parseGitHubSource(entry);
    if (!repo) {
      results.push({
        name,
        status: 'skipped',
        source,
        skillPath,
        reason: 'cannot resolve a GitHub owner/repo from this lock entry',
      });
      continue;
    }

    const commit = typeof entry.commit === 'string' ? entry.commit.toLowerCase() : undefined;
    if (commit === undefined || !/^[0-9a-f]{40}$/.test(commit)) {
      results.push({
        name,
        status: 'skipped',
        source: `${repo.owner}/${repo.repo}`,
        skillPath,
        commit,
        reason: 'no commit pin in lockfile (run `npx skills update <name>` to record one)',
      });
      continue;
    }

    const repoDir = skillRepoDir(skillPath);
    const cacheKey = `${apiBase}\n${repo.owner}/${repo.repo}\n${repoDir ?? ''}`;
    const base: DriftResult = {
      name,
      status: 'current',
      source: `${repo.owner}/${repo.repo}`,
      skillPath,
      commit,
    };

    let latestCommit: string | undefined;
    let cached = false;

    if (offline) {
      const record = await readCache(cacheDir, cacheKey);
      if (!record) {
        results.push({
          ...base,
          status: 'skipped',
          reason: 'offline and no cached upstream result',
        });
        continue;
      }
      latestCommit = record.latestCommit.toLowerCase();
      cached = true;
    } else {
      try {
        latestCommit = await fetchLatestCommit(repo, repoDir, { apiBase, token, fetchImpl, timeoutMs });
      } catch (error) {
        results.push({
          ...base,
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      await writeCache(cacheDir, {
        key: cacheKey,
        owner: repo.owner,
        repo: repo.repo,
        path: repoDir ?? null,
        latestCommit,
        checkedAt: new Date().toISOString(),
      });
    }

    if (latestCommit === commit) {
      results.push({ ...base, status: 'current', latestCommit, cached });
    } else {
      results.push({
        ...base,
        status: 'outdated',
        latestCommit,
        cached,
        compareUrl: `https://github.com/${repo.owner}/${repo.repo}/compare/${commit}...${latestCommit}`,
      });
    }
  }

  return finalize(dir, lockDisplay, apiBase, offline, results, issues);
}

function finalize(
  dir: string,
  lockfile: string,
  api: string,
  offline: boolean,
  results: DriftResult[],
  issues: Issue[]
): DriftReport {
  const summary = { total: results.length, current: 0, outdated: 0, skipped: 0, errors: 0 };
  for (const result of results) {
    if (result.status === 'current') summary.current += 1;
    else if (result.status === 'outdated') summary.outdated += 1;
    else if (result.status === 'skipped') summary.skipped += 1;
    else summary.errors += 1;
  }
  const hasLockErrors = issues.some((issue) => issue.severity === 'error');
  const exitCode: 0 | 1 | 2 = summary.errors > 0 || hasLockErrors ? 2 : summary.outdated > 0 ? 1 : 0;
  return { ok: exitCode === 0, exitCode, dir, lockfile, api, offline, summary, results, issues };
}
