#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { formatVerifyReport } from './format.js';
import { computeSkillFolderHash } from './hash.js';
import { verifySkills } from './verify.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

const program = new Command();

program
  .name('skills-lockfile')
  .description('Your agent skills, pinned and verifiable.')
  .version(pkg.version)
  .option('--home <dir>', 'override $HOME when resolving cache paths')
  .option('--cache <dir>', 'cache directory (default $XDG_CACHE_HOME/skills-lockfile or ~/.cache/skills-lockfile)');

program
  .command('verify')
  .description('Verify installed skills match skills-lock.json (offline, read-only, exits 1 on drift)')
  .option('-d, --dir <dir>', 'project root containing skills-lock.json', process.cwd())
  .option('--lock <path>', 'lockfile path (default <dir>/skills-lock.json)')
  .option('--skills-dir <path>', 'installed skills directory (default <dir>/.agents/skills)')
  .option('--json', 'print a machine-readable JSON report')
  .option('--strict', 'fail on lockfile warnings too (unpinned commits, suspicious paths)')
  .option('--allow-untracked', 'do not fail on installed skills that are absent from the lockfile')
  .action(async (options: {
    dir: string;
    lock?: string;
    skillsDir?: string;
    json?: boolean;
    strict?: boolean;
    allowUntracked?: boolean;
  }) => {
    const report = await verifySkills({
      dir: options.dir,
      lockPath: options.lock,
      skillsDir: options.skillsDir,
      strict: options.strict,
      allowUntracked: options.allowUntracked,
    });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatVerifyReport(report)}\n`);
    }
    process.exitCode = report.ok ? 0 : 1;
  });

program
  .command('hash')
  .description('Print the upstream-compatible computedHash for a skill folder')
  .argument('<dir>', 'skill folder')
  .option('--json', 'print a machine-readable JSON object')
  .action(async (dir: string, options: { json?: boolean }) => {
    const target = resolve(dir);
    const hash = await computeSkillFolderHash(target);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ dir: target, computedHash: hash }, null, 2)}\n`);
    } else {
      process.stdout.write(`${hash}\n`);
    }
  });

await program.parseAsync();
