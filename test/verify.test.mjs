import assert from 'node:assert/strict';
import { readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import test from 'node:test';
import { computeSkillFolderHash } from '../dist/hash.js';
import { verifySkills } from '../dist/verify.js';
import { SHA_A, SHA_B, runCli, tempDir, writeTree } from './helpers.mjs';

const SKILL_HI = '93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55';

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function cleanProject(t) {
  const dir = await tempDir(t);
  await writeTree(dir, {
    '.agents/skills/alpha/SKILL.md': '# alpha\n',
    '.agents/skills/alpha/docs/guide.md': 'guide\n',
    '.agents/skills/beta/SKILL.md': '# beta\n',
  });
  const alphaHash = await computeSkillFolderHash(join(dir, '.agents/skills/alpha'));
  const betaHash = await computeSkillFolderHash(join(dir, '.agents/skills/beta'));
  const lock = {
    version: 2,
    skills: {
      alpha: {
        source: 'anthropics/skills',
        sourceUrl: 'https://github.com/anthropics/skills.git',
        ref: 'main',
        commit: SHA_A,
        sourceType: 'github',
        skillPath: 'skills/alpha/SKILL.md',
        computedHash: alphaHash,
      },
      beta: {
        source: 'vercel-labs/agent-skills',
        commit: SHA_B,
        sourceType: 'github',
        skillPath: 'skills/beta/SKILL.md',
        computedHash: betaHash,
      },
    },
  };
  await writeJson(join(dir, 'skills-lock.json'), lock);
  return { dir, lock, alphaHash, betaHash };
}

async function snapshot(root) {
  const files = {};
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files[relative(root, full)] = await readFile(full, 'utf8');
    }
  };
  await walk(root);
  return files;
}

test('clean project verifies and CLI exits 0', async (t) => {
  const { dir, alphaHash, betaHash } = await cleanProject(t);

  const report = await verifySkills({ dir });
  assert.equal(report.ok, true);
  assert.equal(report.lockVersion, 2);
  assert.deepEqual(report.summary, {
    total: 2,
    ok: 2,
    modified: 0,
    missing: 0,
    untracked: 0,
    invalid: 0,
    errors: 0,
    warnings: 0,
  });
  assert.deepEqual(
    report.skills.map((skill) => [skill.name, skill.status, skill.expectedHash]),
    [
      ['alpha', 'ok', alphaHash],
      ['beta', 'ok', betaHash],
    ]
  );
  assert.deepEqual(report.issues, []);

  const cli = await runCli(['verify', '--json', '--dir', dir]);
  assert.equal(cli.code, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.lockfile, 'skills-lock.json');
  assert.equal(parsed.skillsDir, '.agents/skills');

  const human = await runCli(['verify', '--dir', dir]);
  assert.equal(human.code, 0);
  assert.match(human.stdout, /ok: 2 skills match skills-lock\.json/);
});

test('verify is read-only', async (t) => {
  const { dir } = await cleanProject(t);
  const before = await snapshot(dir);
  await verifySkills({ dir });
  await runCli(['verify', '--dir', dir]);
  const after = await snapshot(dir);
  assert.deepEqual(after, before);
});

test('tampered file is reported as modified and fails with exit 1', async (t) => {
  const { dir, alphaHash } = await cleanProject(t);
  await writeFile(join(dir, '.agents/skills/alpha/SKILL.md'), '# alpha\ninjected instructions\n');

  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.summary.modified, 1);
  const alpha = report.skills.find((skill) => skill.name === 'alpha');
  assert.equal(alpha.status, 'modified');
  assert.equal(alpha.expectedHash, alphaHash);
  assert.notEqual(alpha.actualHash, alphaHash);
  assert.match(alpha.actualHash, /^[0-9a-f]{64}$/);

  const cli = await runCli(['verify', '--json', '--dir', dir]);
  assert.equal(cli.code, 1);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.skills.find((skill) => skill.name === 'alpha').status, 'modified');

  const human = await runCli(['verify', '--dir', dir]);
  assert.equal(human.code, 1);
  assert.match(human.stdout, /FAIL: 1 modified/);
  assert.match(human.stdout, /alpha: expected [0-9a-f]{12}, got [0-9a-f]{12}/);
});

test('an added file inside an installed skill counts as modified', async (t) => {
  const { dir } = await cleanProject(t);
  await writeFile(join(dir, '.agents/skills/alpha/extra.sh'), 'echo pwned\n');
  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.skills.find((skill) => skill.name === 'alpha').status, 'modified');
});

test('a locked skill missing from disk is reported as missing', async (t) => {
  const { dir } = await cleanProject(t);
  await rm(join(dir, '.agents/skills/beta'), { recursive: true });

  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.summary.missing, 1);
  assert.equal(report.skills.find((skill) => skill.name === 'beta').status, 'missing');

  const human = await runCli(['verify', '--dir', dir]);
  assert.equal(human.code, 1);
  assert.match(human.stdout, /missing\s+beta/);
  assert.match(human.stdout, /beta: not installed at \.agents\/skills\/beta/);
});

test('an installed skill folder without SKILL.md is missing', async (t) => {
  const { dir } = await cleanProject(t);
  await rm(join(dir, '.agents/skills/beta/SKILL.md'));
  const report = await verifySkills({ dir });
  assert.equal(report.skills.find((skill) => skill.name === 'beta').status, 'missing');
});

test('untracked installed skills fail unless --allow-untracked; non-skills are ignored', async (t) => {
  const { dir } = await cleanProject(t);
  await writeTree(dir, {
    '.agents/skills/gamma/SKILL.md': '# gamma\n',
    '.agents/skills/notes/readme.txt': 'not a skill\n',
    '.agents/skills/.index.json': '{"x":1}\n',
  });

  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.summary.untracked, 1);
  assert.deepEqual(
    report.skills.filter((skill) => skill.status === 'untracked').map((skill) => skill.name),
    ['gamma']
  );

  const cli = await runCli(['verify', '--dir', dir]);
  assert.equal(cli.code, 1);
  assert.match(cli.stdout, /untracked\s+gamma/);

  const allowed = await verifySkills({ dir, allowUntracked: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.summary.untracked, 1);

  const cliAllowed = await runCli(['verify', '--dir', dir, '--allow-untracked']);
  assert.equal(cliAllowed.code, 0);
});

test('a symlinked installed skill is verified through its target', async (t) => {
  const { dir } = await cleanProject(t);
  const real = await tempDir(t);
  await writeTree(real, { 'SKILL.md': '# delta\n', 'docs/x.md': 'x\n' });
  const hash = await computeSkillFolderHash(real);
  await symlink(real, join(dir, '.agents/skills/delta'));
  await writeJson(join(dir, 'skills-lock.json'), {
    version: 2,
    skills: {
      ...JSON.parse(await readFile(join(dir, 'skills-lock.json'), 'utf8')).skills,
      delta: { sourceType: 'local', source: './local-delta', computedHash: hash },
    },
  });

  const report = await verifySkills({ dir });
  assert.equal(report.ok, true);
  assert.equal(report.skills.find((skill) => skill.name === 'delta').status, 'ok');
});

test('CRLF in the installed copy does not cause drift; metadata.json is ignored', async (t) => {
  const { dir } = await cleanProject(t);
  await writeFile(join(dir, '.agents/skills/beta/SKILL.md'), '# beta\r\n');
  await writeFile(join(dir, '.agents/skills/alpha/metadata.json'), '{"installedAt":"x"}\n');

  const report = await verifySkills({ dir });
  assert.equal(report.ok, true, JSON.stringify(report.skills));
});

test('missing lockfile fails with lock-not-found', async (t) => {
  const dir = await tempDir(t);
  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.lockVersion, null);
  assert.equal(report.issues[0].code, 'lock-not-found');

  const cli = await runCli(['verify', '--json', '--dir', dir]);
  assert.equal(cli.code, 1);
  assert.equal(JSON.parse(cli.stdout).issues[0].code, 'lock-not-found');
});

test('invalid JSON and invalid top-level shapes are rejected', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, 'skills-lock.json'), '{ nope');
  let report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.issues[0].code, 'lock-invalid-json');

  await writeJson(join(dir, 'skills-lock.json'), { version: 2, skills: [] });
  report = await verifySkills({ dir });
  assert.equal(report.issues[0].code, 'lock-invalid-shape');

  await writeJson(join(dir, 'skills-lock.json'), { version: '2', skills: {} });
  report = await verifySkills({ dir });
  assert.equal(report.issues[0].code, 'lock-invalid-shape');
});

test('a version 1 lockfile is refused instead of hashed with the wrong algorithm', async (t) => {
  const dir = await tempDir(t);
  await writeJson(join(dir, 'skills-lock.json'), { version: 1, skills: {} });
  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.lockVersion, 1);
  assert.equal(report.issues.some((issue) => issue.code === 'legacy-lock' && issue.severity === 'error'), true);
  assert.equal(report.skills.length, 0);
});

test('entries without a usable computedHash are invalid', async (t) => {
  const { dir, lock } = await cleanProject(t);
  delete lock.skills.alpha.computedHash;
  lock.skills.beta.computedHash = 'not-a-hash';
  await writeJson(join(dir, 'skills-lock.json'), lock);

  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.skills.find((skill) => skill.name === 'alpha').status, 'invalid');
  assert.equal(report.skills.find((skill) => skill.name === 'beta').status, 'invalid');
  assert.deepEqual(
    report.issues.filter((issue) => issue.severity === 'error').map((issue) => issue.code).sort(),
    ['invalid-hash', 'no-hash']
  );
});

test('unpinned GitHub entries warn and fail only with --strict', async (t) => {
  const { dir, lock } = await cleanProject(t);
  delete lock.skills.alpha.commit;
  await writeJson(join(dir, 'skills-lock.json'), lock);

  const report = await verifySkills({ dir });
  assert.equal(report.ok, true);
  assert.equal(report.summary.warnings, 1);
  assert.equal(report.issues.find((issue) => issue.code === 'unpinned').skill, 'alpha');

  const normal = await runCli(['verify', '--dir', dir]);
  assert.equal(normal.code, 0);
  assert.match(normal.stdout, /warning unpinned \[alpha\]/);

  const strict = await runCli(['verify', '--dir', dir, '--strict']);
  assert.equal(strict.code, 1);
  assert.equal(strict.stdout.includes('FAIL'), true);
});

test('unsafe lock keys and paths are refused without touching the filesystem', async (t) => {
  const { dir } = await cleanProject(t);
  await writeJson(join(dir, 'skills-lock.json'), {
    version: 2,
    skills: {
      '../escape': { sourceType: 'local', computedHash: 'a'.repeat(64) },
      'a/b': { sourceType: 'local', computedHash: 'b'.repeat(64) },
      alpha: {
        sourceType: 'github',
        source: 'anthropics/skills',
        commit: SHA_A,
        skillPath: '../../etc/passwd',
        computedHash: await computeSkillFolderHash(join(dir, '.agents/skills/alpha')),
      },
    },
  });

  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  const invalidNames = report.issues.filter((issue) => issue.code === 'invalid-name');
  assert.deepEqual(invalidNames.map((issue) => issue.skill), ['../escape', 'a/b']);
  assert.equal(report.skills.find((skill) => skill.name === '../escape').status, 'invalid');
  assert.equal(report.skills.find((skill) => skill.name === 'a/b').status, 'invalid');
  assert.equal(report.issues.some((issue) => issue.code === 'unsafe-skill-path'), true);
  // alpha itself is still verified.
  assert.equal(report.skills.find((skill) => skill.name === 'alpha').status, 'ok');
});

test('computedHashScope skill-file hashes only the root skill file', async (t) => {
  const dir = await tempDir(t);
  await writeTree(dir, {
    '.agents/skills/gamma/SKILL.md': '# hi\n',
    '.agents/skills/gamma/scripts/run.sh': 'echo one\n',
  });
  await writeJson(join(dir, 'skills-lock.json'), {
    version: 2,
    skills: {
      gamma: {
        sourceType: 'github',
        source: 'owner/repo',
        commit: SHA_A,
        skillPath: 'SKILL.md',
        computedHash: SKILL_HI,
        computedHashScope: 'skill-file',
      },
    },
  });

  assert.equal((await verifySkills({ dir })).ok, true);

  // Changes outside the root skill file are ignored for skill-file scope.
  await writeFile(join(dir, '.agents/skills/gamma/scripts/run.sh'), 'echo two\n');
  assert.equal((await verifySkills({ dir })).ok, true);

  // Changes to the skill file itself are detected.
  await writeFile(join(dir, '.agents/skills/gamma/SKILL.md'), '# changed\n');
  const report = await verifySkills({ dir });
  assert.equal(report.ok, false);
  assert.equal(report.skills[0].status, 'modified');
});
