import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { computeSkillFileHash, computeSkillFolderHash, hashSkillFiles } from '../dist/hash.js';
import { runCli, tempDir, writeTree } from './helpers.mjs';

// Vectors published in the upstream README ("Lock file content hash").
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SKILL_HI = '93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55';
const TWO_FILES = 'b22c4d22aa319d2924312fa18fcbfedc88fa89c74dbd8f298c683e1caf7b7f24';

test('matches the upstream test vectors', () => {
  assert.equal(hashSkillFiles([]), EMPTY);
  assert.equal(hashSkillFiles([{ path: 'SKILL.md', content: '# hi\n' }]), SKILL_HI);
  assert.equal(
    hashSkillFiles([
      { path: 'SKILL.md', content: 'a\n' },
      { path: 'docs/b.md', content: 'b\n' },
    ]),
    TWO_FILES
  );
});

test('hash is independent of input order', () => {
  const forward = hashSkillFiles([
    { path: 'a.md', content: 'a' },
    { path: 'b/c.md', content: 'c' },
    { path: 'B.md', content: 'upper' },
  ]);
  const backward = hashSkillFiles([
    { path: 'B.md', content: 'upper' },
    { path: 'b/c.md', content: 'c' },
    { path: 'a.md', content: 'a' },
  ]);
  assert.equal(forward, backward);
});

test('CRLF is normalized to LF in text files, binary files are untouched', () => {
  assert.equal(
    hashSkillFiles([{ path: 'SKILL.md', content: '# hi\r\n' }]),
    hashSkillFiles([{ path: 'SKILL.md', content: '# hi\n' }])
  );
  const lfBinary = hashSkillFiles([{ path: 'data.bin', content: Buffer.from([0x61, 0x0a, 0x00]) }]);
  const crlfBinary = hashSkillFiles([{ path: 'data.bin', content: Buffer.from([0x61, 0x0d, 0x0a, 0x00]) }]);
  assert.notEqual(lfBinary, crlfBinary);
});

test('folder hash ignores metadata.json, .git, __pycache__, and __pypackages__', async (t) => {
  const base = await tempDir(t);
  const dirty = await tempDir(t);

  await writeTree(base, {
    'SKILL.md': '# hi\n',
    'docs/guide.md': 'guide\n',
    'scripts/run.sh': '#!/bin/sh\necho hi\n',
  });
  await writeTree(dirty, {
    'SKILL.md': '# hi\n',
    'docs/guide.md': 'guide\n',
    'scripts/run.sh': '#!/bin/sh\necho hi\n',
    'metadata.json': '{"installedAt":"2026-01-01"}',
    'docs/metadata.json': '{}',
    '.git/config': '[core]\n',
    '.git/objects/abc': 'blob',
    '__pycache__/mod.pyc': 'pyc',
    'scripts/__pycache__/run.pyc': 'pyc',
    '__pypackages__/lib.py': 'x',
  });

  assert.equal(await computeSkillFolderHash(dirty), await computeSkillFolderHash(base));
});

test('folder hash is deterministic regardless of creation order', async (t) => {
  const one = await tempDir(t);
  const two = await tempDir(t);
  await writeTree(one, { 'a.md': 'a\n', 'b.md': 'b\n', 'nested/c.md': 'c\n' });
  await writeTree(two, { 'nested/c.md': 'c\n', 'b.md': 'b\n', 'a.md': 'a\n' });
  assert.equal(await computeSkillFolderHash(one), await computeSkillFolderHash(two));
});

test('folder hash ignores symlinks that escape the skill folder, broken links, loops, and .git links', async (t) => {
  const outside = await tempDir(t, 'skills-lockfile-outside-');
  await writeFile(join(outside, 'secret.txt'), 'do not hash me\n');

  const base = await tempDir(t);
  await writeTree(base, { 'SKILL.md': '# hi\n' });

  const linked = await tempDir(t);
  await writeTree(linked, { 'SKILL.md': '# hi\n', '.git/keep': 'x' });
  await symlink(join(outside, 'secret.txt'), join(linked, 'escape.md'));
  await symlink(outside, join(linked, 'escape-dir'));
  await symlink(join(linked, 'does-not-exist'), join(linked, 'broken.md'));
  await symlink('.', join(linked, 'loop'));
  await symlink(join(linked, '.git', 'keep'), join(linked, 'git-link.md'));
  assert.equal(await computeSkillFolderHash(linked), await computeSkillFolderHash(base));
});

test('folder hash follows symlinks that stay inside the skill folder', async (t) => {
  const dir = await tempDir(t);
  await writeTree(dir, { 'SKILL.md': '# hi\n', 'docs/real.md': 'doc\n' });
  await symlink('docs/real.md', join(dir, 'alias.md'));
  await mkdir(join(dir, 'sub'));
  await symlink('../docs', join(dir, 'sub', 'docs-link'));

  const expected = hashSkillFiles([
    { path: 'SKILL.md', content: '# hi\n' },
    { path: 'docs/real.md', content: 'doc\n' },
    { path: 'alias.md', content: 'doc\n' },
    { path: 'sub/docs-link/real.md', content: 'doc\n' },
  ]);
  assert.equal(await computeSkillFolderHash(dir), expected);
});

test('computeSkillFileHash hashes only the skill file', async (t) => {
  const dir = await tempDir(t);
  await writeTree(dir, { 'SKILL.md': '# hi\n', 'extra.md': 'ignored for skill-file scope\n' });
  assert.equal(await computeSkillFileHash(dir), SKILL_HI);
});

test('CLI hash command prints the upstream hash', async (t) => {
  const dir = await tempDir(t);
  await writeTree(dir, { 'SKILL.md': '# hi\n' });

  const plain = await runCli(['hash', dir]);
  assert.equal(plain.code, 0);
  assert.equal(plain.stdout.trim(), SKILL_HI);

  const json = await runCli(['hash', dir, '--json']);
  assert.equal(json.code, 0);
  assert.deepEqual(JSON.parse(json.stdout), { dir, computedHash: SKILL_HI });
});
