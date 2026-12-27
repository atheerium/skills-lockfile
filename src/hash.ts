import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/**
 * Content hash of a skill folder, byte-for-byte compatible with the
 * `computedHash` field that the `skills` CLI writes into `skills-lock.json`
 * (lock version 2, see docs/UPSTREAM.md).
 *
 * The algorithm is defined upstream in `src/skills/hash.ts`:
 *  - skip `metadata.json` files and `.git`, `__pycache__`, `__pypackages__` dirs
 *  - follow symlinks only when they stay inside the skill folder (and not `.git`)
 *  - CRLF -> LF in text files (files without a NUL byte)
 *  - sort by raw UTF-8 path bytes
 *  - SHA-256 over `path NUL byteLength NUL content` for each file
 */

export const EXCLUDED_FILES: ReadonlySet<string> = new Set(['metadata.json']);
export const EXCLUDED_DIRS: ReadonlySet<string> = new Set(['.git', '__pycache__', '__pypackages__']);

export interface HashedFile {
  /** Path relative to the skill folder, `/` separated. */
  path: string;
  content: Buffer | string;
}

function normalizeLineEndings(content: Buffer): Buffer {
  if (content.includes(0) || !content.includes('\r\n')) return content;
  return Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

/** Hash already-collected files exactly like upstream `hashSkillFiles`. */
export function hashSkillFiles(files: readonly HashedFile[]): string {
  const entries = files.map((file) => ({
    path: Buffer.from(file.path.split('\\').join('/'), 'utf8'),
    content: normalizeLineEndings(
      typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : file.content
    ),
  }));
  entries.sort((a, b) => Buffer.compare(a.path, b.path));

  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry.path);
    hash.update('\0');
    hash.update(String(entry.content.length));
    hash.update('\0');
    hash.update(entry.content);
  }
  return hash.digest('hex');
}

function isAllowedLinkTarget(root: string, target: string): boolean {
  if (target !== root && !target.startsWith(root + sep)) return false;
  return !relative(root, target)
    .split(sep)
    .some((part) => part === '.git');
}

/**
 * Collect installable files from a skill folder.
 *
 * Symlinks are resolved strictly against the realpath of the skill folder, so a
 * symlink pointing outside the folder (or into `.git`) is ignored rather than
 * hashed. Broken and cyclic links are ignored.
 */
export async function collectSkillFolderFiles(skillDir: string): Promise<HashedFile[]> {
  const realRoot = await realpath(skillDir);
  const files: HashedFile[] = [];
  await collect(realRoot, '', realRoot, new Set(), files);
  return files;
}

async function collect(
  dir: string,
  prefix: string,
  root: string,
  ancestors: ReadonlySet<string>,
  results: HashedFile[]
): Promise<void> {
  const realDir = await realpath(dir);
  if (ancestors.has(realDir)) return;
  const branch = new Set(ancestors).add(realDir);

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relativePath = prefix + entry.name;
    let isDirectory = entry.isDirectory();

    if (entry.isSymbolicLink()) {
      const target = await realpath(fullPath).catch(() => null);
      if (!target || !isAllowedLinkTarget(root, target)) continue;
      let targetStat;
      try {
        targetStat = await stat(target);
      } catch {
        continue;
      }
      if (!targetStat.isDirectory() && !targetStat.isFile()) continue;
      isDirectory = targetStat.isDirectory();
      if (isDirectory && EXCLUDED_DIRS.has(entry.name)) continue;
      if (isDirectory) {
        await collect(fullPath, `${relativePath}/`, root, branch, results);
      } else {
        if (EXCLUDED_FILES.has(entry.name)) continue;
        results.push({ path: relativePath, content: await readFile(fullPath) });
      }
      continue;
    }

    if (isDirectory) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      await collect(fullPath, `${relativePath}/`, root, branch, results);
      continue;
    }

    if (!entry.isFile()) continue;
    if (EXCLUDED_FILES.has(entry.name)) continue;
    results.push({ path: relativePath, content: await readFile(fullPath) });
  }
}

/** Upstream-compatible `computedHash` for a whole skill folder. */
export async function computeSkillFolderHash(skillDir: string): Promise<string> {
  return hashSkillFiles(await collectSkillFolderFiles(skillDir));
}

/** Upstream-compatible hash for `computedHashScope: "skill-file"` entries. */
export async function computeSkillFileHash(skillDir: string, fileName = 'SKILL.md'): Promise<string> {
  return hashSkillFiles([{ path: fileName, content: await readFile(join(skillDir, fileName)) }]);
}
