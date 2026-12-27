import pc from 'picocolors';
import type { Issue } from './lock.js';
import type { DriftReport, DriftResult } from './drift.js';
import type { SkillResult, SkillStatus, VerifyReport } from './verify.js';

const STATUS_LABEL: Record<SkillStatus, string> = {
  ok: 'ok',
  modified: 'modified',
  missing: 'missing',
  untracked: 'untracked',
  invalid: 'invalid',
};

function paintStatus(status: SkillStatus): string {
  switch (status) {
    case 'ok':
      return pc.green(STATUS_LABEL[status].padEnd(9));
    case 'modified':
      return pc.yellow(STATUS_LABEL[status].padEnd(9));
    case 'missing':
      return pc.red(STATUS_LABEL[status].padEnd(9));
    case 'untracked':
      return pc.magenta(STATUS_LABEL[status].padEnd(9));
    case 'invalid':
      return pc.red(STATUS_LABEL[status].padEnd(9));
  }
}

function shortHash(hash: string | undefined): string {
  return hash ? hash.slice(0, 12) : '-';
}

function shortCommit(commit: string | undefined): string {
  return commit ? commit.slice(0, 12) : '-';
}

function table(rows: Array<{ status: SkillStatus; cells: string[] }>): string {
  const headers = ['SKILL', 'SOURCE', 'COMMIT'] as const;
  const widths: number[] = [headers[0].length, headers[1].length, headers[2].length];
  for (const row of rows) {
    row.cells.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => {
        const width = widths[index] ?? cell.length;
        return index === cells.length - 1 ? cell : cell.padEnd(width);
      })
      .join('  ');

  const lines = [`${pc.dim('STATUS'.padEnd(9))}  ${pc.dim(formatRow(headers))}`];
  for (const row of rows) {
    lines.push(`${paintStatus(row.status)}  ${formatRow(row.cells)}`);
  }
  return lines.join('\n');
}

function statusRows(skills: SkillResult[]): Array<{ status: SkillStatus; cells: string[] }> {
  return skills.map((skill) => ({
    status: skill.status,
    cells: [
      skill.name,
      skill.source ?? '-',
      skill.status === 'untracked' ? '-' : shortCommit(skill.commit),
    ],
  }));
}

function counts(summary: VerifyReport['summary']): string {
  const parts: string[] = [];
  if (summary.modified > 0) parts.push(`${summary.modified} modified`);
  if (summary.missing > 0) parts.push(`${summary.missing} missing`);
  if (summary.invalid > 0) parts.push(`${summary.invalid} invalid`);
  if (summary.untracked > 0) parts.push(`${summary.untracked} untracked`);
  if (summary.errors > 0) parts.push(`${summary.errors} error${summary.errors === 1 ? '' : 's'}`);
  if (summary.warnings > 0) parts.push(`${summary.warnings} warning${summary.warnings === 1 ? '' : 's'}`);
  return parts.join(', ');
}

function formatIssues(issues: Issue[]): string {
  if (issues.length === 0) return '';
  const lines = issues.map((issue) => {
    const label = issue.severity === 'error' ? pc.red('error') : pc.yellow('warning');
    const scope = issue.skill ? ` [${issue.skill}]` : '';
    return `  ${label} ${pc.dim(issue.code)}${scope}: ${issue.message}`;
  });
  return `\nIssues:\n${lines.join('\n')}`;
}

export function formatVerifyReport(report: VerifyReport): string {
  const lines: string[] = [];
  const locked = report.skills.filter((skill) => skill.status !== 'untracked').length;
  lines.push(
    `skills-lockfile verify: ${report.lockfile}${report.lockVersion === null ? '' : ` (version ${report.lockVersion})`}, ${report.skillsDir}`
  );
  lines.push('');

  if (report.skills.length === 0) {
    lines.push(pc.dim('no skills found'));
  } else {
    lines.push(table(statusRows(report.skills)));
  }

  const details = report.skills
    .filter((skill) => skill.status !== 'ok')
    .map((skill) => {
      let detail = skill.detail ?? '';
      if (skill.status === 'modified' && skill.expectedHash && skill.actualHash) {
        detail = `expected ${shortHash(skill.expectedHash)}, got ${shortHash(skill.actualHash)}`;
      }
      return `  ${paintStatus(skill.status).trim()} ${skill.name}: ${detail}`;
    });
  if (details.length > 0) {
    lines.push('');
    lines.push('Details:');
    lines.push(...details);
  }

  const issueBlock = formatIssues(report.issues);
  if (issueBlock) lines.push(issueBlock);

  lines.push('');
  if (report.ok) {
    const suffix = locked === 1 ? '1 skill' : `${locked} skills`;
    lines.push(pc.green(`ok: ${suffix} match ${report.lockfile}`));
  } else {
    lines.push(pc.red(`FAIL: ${counts(report.summary) || 'drift detected'}`));
  }
  return lines.join('\n');
}

const DRIFT_STATUS_LABEL: Record<string, string> = {
  current: 'current',
  outdated: 'outdated',
  skipped: 'skipped',
  error: 'error',
};

function paintDriftStatus(status: string): string {
  const label = (DRIFT_STATUS_LABEL[status] ?? status).padEnd(9);
  switch (status) {
    case 'current':
      return pc.green(label);
    case 'outdated':
      return pc.yellow(label);
    case 'skipped':
      return pc.dim(label);
    default:
      return pc.red(label);
  }
}

function driftTable(results: DriftResult[]): string {
  const headers = ['SKILL', 'SOURCE', 'PIN', 'LATEST'] as const;
  const widths: number[] = [headers[0].length, headers[1].length, headers[2].length, headers[3].length];
  const rows = results.map((result) => ({
    status: result.status,
    cells: [
      result.name,
      result.source ?? '-',
      shortCommit(result.commit),
      shortCommit(result.latestCommit),
    ],
  }));
  for (const row of rows) {
    row.cells.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index] ?? cell.length)))
      .join('  ');

  const lines = [`${pc.dim('STATUS'.padEnd(9))}  ${pc.dim(formatRow(headers))}`];
  for (const row of rows) {
    lines.push(`${paintDriftStatus(row.status)}  ${formatRow(row.cells)}`);
  }
  return lines.join('\n');
}

export function formatDriftReport(report: DriftReport): string {
  const lines: string[] = [];
  lines.push(
    `skills-lockfile drift: ${report.lockfile}, GitHub API ${report.api}${report.offline ? ' (offline, cache only)' : ''}`
  );
  lines.push('');

  if (report.results.length === 0) {
    lines.push(pc.dim('no skills found'));
  } else {
    lines.push(driftTable(report.results));
  }

  const details = report.results
    .filter((result) => result.status !== 'current')
    .map((result) => {
      if (result.status === 'outdated') {
        const cachedNote = result.cached ? ' (cached)' : '';
        return [
          `  ${paintDriftStatus('outdated').trim()} ${result.name}: upstream moved from ${shortCommit(result.commit)} to ${shortCommit(result.latestCommit)}${cachedNote}`,
          result.compareUrl ? `    ${pc.dim(result.compareUrl)}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      }
      if (result.status === 'skipped') {
        return `  ${paintDriftStatus('skipped').trim()} ${result.name}: ${result.reason ?? 'skipped'}`;
      }
      return `  ${paintDriftStatus('error').trim()} ${result.name}: ${result.error ?? 'unknown error'}`;
    });
  if (details.length > 0) {
    lines.push('');
    lines.push('Details:');
    lines.push(...details);
  }

  const issueBlock = formatIssues(report.issues);
  if (issueBlock) lines.push(issueBlock);

  lines.push('');
  if (report.exitCode === 0) {
    lines.push(
      pc.green(
        `ok: no upstream drift detected (${report.summary.current} current, ${report.summary.skipped} skipped)`
      )
    );
  } else if (report.exitCode === 1) {
    lines.push(
      pc.red(
        `DRIFT: ${report.summary.outdated} skill${report.summary.outdated === 1 ? '' : 's'} changed upstream since the pinned commit; run \`npx skills update <name>\` to review and advance the pin`
      )
    );
  } else {
    lines.push(pc.red(`FAIL: ${report.summary.errors} check${report.summary.errors === 1 ? '' : 's'} failed`));
  }
  return lines.join('\n');
}
