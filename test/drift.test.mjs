import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { detectDrift, parseGitHubSource, skillRepoDir } from '../dist/drift.js';
import { SHA_A, SHA_B, runCli, tempDir, writeTree } from './helpers.mjs';

const SHA_C = 'c'.repeat(40);

async function startServer(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    respond(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      })
  );
  const address = server.address();
  return { apiBase: `http://127.0.0.1:${address.port}`, requests };
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function fixtureHandler(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const route = `${url.pathname}?path=${url.searchParams.get('path') ?? ''}`;
  switch (route) {
    case '/repos/anthropics/skills/commits?path=skills/alpha':
      return json(res, 200, [{ sha: SHA_A }]);
    case '/repos/vercel-labs/agent-skills/commits?path=skills/beta':
      return json(res, 200, [{ sha: SHA_C }]);
    case '/repos/acme/private/commits?path=skills/p':
      return json(res, 404, { message: 'Not Found' });
    case '/repos/acme/limited/commits?path=skills/l':
      return json(res, 403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
    case '/repos/acme/empty/commits?path=skills/e':
      return json(res, 200, []);
    case '/repos/acme/boom/commits?path=skills/b':
      return json(res, 500, { message: 'boom' });
    default:
      return json(res, 404, { message: `unexpected ${req.url}` });
  }
}

function baseLock() {
  return {
    version: 2,
    skills: {
      alpha: {
        sourceType: 'github',
        source: 'anthropics/skills',
        sourceUrl: 'https://github.com/anthropics/skills.git',
        commit: SHA_A,
        skillPath: 'skills/alpha/SKILL.md',
        computedHash: '1'.repeat(64),
      },
      beta: {
        sourceType: 'github',
        source: 'vercel-labs/agent-skills',
        commit: SHA_B,
        skillPath: 'skills/beta/SKILL.md',
        computedHash: '2'.repeat(64),
      },
      unpinned: {
        sourceType: 'github',
        source: 'anthropics/skills',
        skillPath: 'skills/unpinned/SKILL.md',
        computedHash: '3'.repeat(64),
      },
      local: {
        sourceType: 'local',
        source: './local-skill',
        computedHash: '4'.repeat(64),
      },
    },
  };
}

async function projectWithLock(t, lock) {
  const dir = await tempDir(t);
  await writeTree(dir, { 'skills-lock.json': `${JSON.stringify(lock, null, 2)}\n` });
  return dir;
}

test('parseGitHubSource and skillRepoDir handle lock entry shapes', () => {
  assert.deepEqual(parseGitHubSource({ source: 'anthropics/skills', sourceType: 'github' }), {
    owner: 'anthropics',
    repo: 'skills',
  });
  assert.deepEqual(parseGitHubSource({ source: 'anthropics/skills.git' }), {
    owner: 'anthropics',
    repo: 'skills',
  });
  assert.deepEqual(parseGitHubSource({ sourceUrl: 'https://github.com/vercel-labs/agent-skills.git' }), {
    owner: 'vercel-labs',
    repo: 'agent-skills',
  });
  assert.deepEqual(parseGitHubSource({ source: 'git@github.com:vercel-labs/agent-skills.git' }), {
    owner: 'vercel-labs',
    repo: 'agent-skills',
  });
  assert.equal(parseGitHubSource({ source: 'anthropics/skills', sourceType: 'local' }), null);
  assert.equal(parseGitHubSource({ source: 'https://user:token@github.com/acme/repo.git' }), null);
  assert.equal(parseGitHubSource({ source: 'https://github.com/acme/repo?token=x' }), null);
  assert.equal(parseGitHubSource({ source: 'https://gitlab.com/acme/repo' }), null);
  assert.equal(parseGitHubSource({}), null);

  assert.equal(skillRepoDir('skills/alpha/SKILL.md'), 'skills/alpha');
  assert.equal(skillRepoDir('SKILL.md'), undefined);
  assert.equal(skillRepoDir('./skills/x/SKILL.md'), 'skills/x');
  assert.equal(skillRepoDir(undefined), undefined);
  assert.equal(skillRepoDir('../../etc/SKILL.md'), undefined);
  assert.equal(skillRepoDir('/abs/SKILL.md'), undefined);
  assert.equal(skillRepoDir('C:\\x\\SKILL.md'), undefined);
});

test('detects current and outdated skills, skips unpinned and non-GitHub entries', async (t) => {
  const dir = await projectWithLock(t, baseLock());
  const cacheDir = await tempDir(t);
  const { apiBase, requests } = await startServer(t, fixtureHandler);

  const report = await detectDrift({ dir, apiBase, cacheDir, token: null });
  assert.equal(report.exitCode, 1);
  assert.equal(report.ok, false);
  assert.deepEqual(report.summary, { total: 4, current: 1, outdated: 1, skipped: 2, errors: 0 });

  const byName = Object.fromEntries(report.results.map((result) => [result.name, result]));
  assert.equal(byName.alpha.status, 'current');
  assert.equal(byName.alpha.latestCommit, SHA_A);
  assert.equal(byName.beta.status, 'outdated');
  assert.equal(byName.beta.latestCommit, SHA_C);
  assert.equal(
    byName.beta.compareUrl,
    `https://github.com/vercel-labs/agent-skills/compare/${SHA_B}...${SHA_C}`
  );
  assert.equal(byName.unpinned.status, 'skipped');
  assert.match(byName.unpinned.reason, /no commit pin/);
  assert.equal(byName.local.status, 'skipped');
  assert.match(byName.local.reason, /not a GitHub source/);

  // Only the two pinned GitHub entries were queried, with the skill path.
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, '/repos/anthropics/skills/commits?per_page=1&path=skills%2Falpha');
  assert.equal(requests[1].url, '/repos/vercel-labs/agent-skills/commits?per_page=1&path=skills%2Fbeta');
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[0].headers['user-agent'], 'skills-lockfile');
  assert.equal(requests[0].headers.accept, 'application/vnd.github+json');
});

test('reports no drift when every pinned skill is current', async (t) => {
  const lock = baseLock();
  lock.skills.beta.commit = SHA_C;
  const dir = await projectWithLock(t, lock);
  const cacheDir = await tempDir(t);
  const { apiBase } = await startServer(t, fixtureHandler);

  const report = await detectDrift({ dir, apiBase, cacheDir, token: null });
  assert.equal(report.exitCode, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(report.summary, { total: 4, current: 2, outdated: 0, skipped: 2, errors: 0 });

  const human = await runCli(
    ['drift', '--dir', dir, '--api-base', apiBase, '--cache', cacheDir],
    { env: { GITHUB_TOKEN: '', GH_TOKEN: '' } }
  );
  assert.equal(human.code, 0);
  assert.match(human.stdout, /ok: no upstream drift detected/);
});

test('API failures are reported per skill and return exit code 2', async (t) => {
  const lock = {
    version: 2,
    skills: {
      p: {
        sourceType: 'github',
        source: 'acme/private',
        commit: SHA_A,
        skillPath: 'skills/p/SKILL.md',
        computedHash: '1'.repeat(64),
      },
      l: {
        sourceType: 'github',
        source: 'acme/limited',
        commit: SHA_A,
        skillPath: 'skills/l/SKILL.md',
        computedHash: '1'.repeat(64),
      },
      e: {
        sourceType: 'github',
        source: 'acme/empty',
        commit: SHA_A,
        skillPath: 'skills/e/SKILL.md',
        computedHash: '1'.repeat(64),
      },
      b: {
        sourceType: 'github',
        source: 'acme/boom',
        commit: SHA_A,
        skillPath: 'skills/b/SKILL.md',
        computedHash: '1'.repeat(64),
      },
    },
  };
  const dir = await projectWithLock(t, lock);
  const cacheDir = await tempDir(t);
  const { apiBase } = await startServer(t, fixtureHandler);

  const report = await detectDrift({ dir, apiBase, cacheDir, token: null });
  assert.equal(report.exitCode, 2);
  assert.deepEqual(report.summary, { total: 4, current: 0, outdated: 0, skipped: 0, errors: 4 });
  const byName = Object.fromEntries(report.results.map((result) => [result.name, result]));
  for (const result of Object.values(byName)) assert.equal(result.status, 'error');
  assert.match(byName.p.error, /not found/);
  assert.match(byName.l.error, /rate limit exceeded/);
  assert.match(byName.e.error, /no commits found for path "skills\/e"/);
  assert.match(byName.b.error, /HTTP 500/);

  const cli = await runCli(
    ['drift', '--dir', dir, '--api-base', apiBase, '--cache', cacheDir, '--json'],
    { env: { GITHUB_TOKEN: '', GH_TOKEN: '' } }
  );
  assert.equal(cli.code, 2);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.exitCode, 2);
  assert.equal(parsed.summary.errors, 4);
});

test('sends GITHUB_TOKEN as a bearer header when provided', async (t) => {
  const dir = await projectWithLock(t, baseLock());
  const cacheDir = await tempDir(t);
  const { apiBase, requests } = await startServer(t, fixtureHandler);

  await detectDrift({ dir, apiBase, cacheDir, token: 'test-token-123' });
  assert.equal(requests[0].headers.authorization, 'Bearer test-token-123');
});

test('--offline uses cached results and never touches the network', async (t) => {
  const dir = await projectWithLock(t, baseLock());
  const cacheDir = await tempDir(t);
  const { apiBase, requests } = await startServer(t, fixtureHandler);

  const online = await detectDrift({ dir, apiBase, cacheDir, token: null });
  assert.equal(online.exitCode, 1);
  assert.equal(requests.length, 2);

  // Cache lives under <cache>/drift/.
  const files = await readdir(join(cacheDir, 'drift'));
  assert.equal(files.length, 2);

  const offline = await detectDrift({ dir, apiBase, cacheDir, offline: true, token: null });
  assert.equal(requests.length, 2, 'offline mode must not send requests');
  assert.equal(offline.exitCode, 1);
  const byName = Object.fromEntries(offline.results.map((result) => [result.name, result]));
  assert.equal(byName.alpha.status, 'current');
  assert.equal(byName.alpha.cached, true);
  assert.equal(byName.beta.status, 'outdated');
  assert.equal(byName.beta.cached, true);
  assert.equal(byName.beta.latestCommit, SHA_C);

  // A cold cache in offline mode skips without failing.
  const coldCache = await tempDir(t);
  const cold = await detectDrift({ dir, apiBase, cacheDir: coldCache, offline: true, token: null });
  assert.equal(cold.exitCode, 0);
  assert.equal(cold.summary.skipped, 4);
  assert.equal(requests.length, 2);
  const coldByName = Object.fromEntries(cold.results.map((result) => [result.name, result]));
  assert.match(coldByName.alpha.reason, /offline and no cached upstream result/);
});

test('CLI drift uses --home for the cache and prints compare links', async (t) => {
  const dir = await projectWithLock(t, baseLock());
  const home = await tempDir(t, 'skills-lockfile-home-');
  const { apiBase, requests } = await startServer(t, fixtureHandler);

  const online = await runCli(
    ['--home', home, 'drift', '--dir', dir, '--api-base', apiBase],
    { env: { GITHUB_TOKEN: '', GH_TOKEN: '' } }
  );
  assert.equal(online.code, 1, online.stderr);
  assert.match(online.stdout, /outdated\s+beta/);
  assert.match(online.stdout, /DRIFT: 1 skill changed upstream/);
  assert.match(online.stdout, new RegExp(`compare/${SHA_B}\\.\\.\\.${SHA_C}`));
  assert.equal(requests.length, 2);

  // Cache was written under the overridden home.
  const driftFiles = await readdir(join(home, '.cache', 'skills-lockfile', 'drift'));
  assert.equal(driftFiles.length, 2);

  // Same home, offline: cache is found, no requests are sent.
  const offline = await runCli(
    ['--home', home, 'drift', '--dir', dir, '--api-base', apiBase, '--offline', '--json'],
    { env: { GITHUB_TOKEN: '', GH_TOKEN: '' } }
  );
  assert.equal(offline.code, 1);
  assert.equal(requests.length, 2);
  const parsed = JSON.parse(offline.stdout);
  assert.equal(parsed.offline, true);
  assert.equal(parsed.results.find((result) => result.name === 'beta').status, 'outdated');
});

test('drift fails with exit code 2 when the lockfile is missing or unsupported', async (t) => {
  const empty = await tempDir(t);
  const cacheDir = await tempDir(t);
  const missing = await detectDrift({ dir: empty, cacheDir, offline: true });
  assert.equal(missing.exitCode, 2);
  assert.equal(missing.issues[0].code, 'lock-not-found');

  const v1 = await projectWithLock(t, { version: 1, skills: {} });
  const legacy = await detectDrift({ dir: v1, cacheDir, offline: true });
  assert.equal(legacy.exitCode, 2);
  assert.equal(legacy.issues.some((issue) => issue.code === 'legacy-lock'), true);
});
