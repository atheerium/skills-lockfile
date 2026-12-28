# skills-lockfile

Part of the [Atheerium](https://atheerium.com) toolkit.

**Your agent skills, pinned and verifiable.**

[`skills`](https://github.com/vercel-labs/skills) (vercel-labs) is how agent skills get
installed into `.agents/skills/`. It now writes `skills-lock.json`, pins Git commits,
and can restore them. `skills-lockfile` is the missing **verification layer** around
that lockfile: a tiny, offline, read-only CLI and GitHub Action that proves the skills
on disk are exactly what the lockfile records, and tells you when upstream moved past
your pinned commit.

It never writes `skills-lock.json`, never edits `.agents/skills/`, never sends
telemetry, and never needs a token for public repositories.

> **Why this instead of a competing lockfile?** During Step 0 research we found that
> upstream `skills` had shipped its own lockfile (`skills-lock.json`, version 2) with
> `commit` pins and content hashes. Per the spec we pivoted to the verification layer
> and reuse the upstream format byte for byte. Details and citations are in
> [`docs/UPSTREAM.md`](docs/UPSTREAM.md).

## Quick start

```sh
# 1. Install skills with the upstream CLI (writes skills-lock.json)
npx skills add anthropics/skills --skill frontend-design

# 2. Commit skills-lock.json, then prove the installed skills match it
npx skills-lockfile verify

# 3. Add a CI workflow that fails on drift
npx skills-lockfile ci > .github/workflows/skills-lockfile.yml
```

## Commands

| Command | What it does |
| --- | --- |
| `npx skills-lockfile verify` | Offline, read-only check that `.agents/skills/` matches `skills-lock.json`. Exits `1` on drift. |
| `npx skills-lockfile drift` | Asks the GitHub API whether anything changed in each pinned skill's path since the locked commit. Exits `1` on drift, `2` on check errors. |
| `npx skills-lockfile ci` | Prints a ready GitHub Actions workflow (verify on push/PR, weekly drift check). |
| `npx skills-lockfile hash <dir>` | Prints the upstream-compatible `computedHash` for a skill folder (debugging/audit helper). |

### `verify`

```sh
npx skills-lockfile verify
npx skills-lockfile verify --json
npx skills-lockfile verify --dir ./my-project --strict
```

Sample output:

```
skills-lockfile verify: skills-lock.json (version 2), .agents/skills

STATUS     SKILL            SOURCE                     COMMIT
modified   frontend-design  anthropics/skills          -
untracked  my-local-skill   -                          -
ok         agent-browser    vercel-labs/agent-browser  3f43a2affd99

Details:
  modified frontend-design: expected d8f4418de64d, got 7560551b23d5
  untracked my-local-skill: installed skill is not recorded in the lockfile

Issues:
  warning unpinned [frontend-design]: "frontend-design" is not pinned to a commit; ...

FAIL: 1 modified, 1 untracked, 1 warning
```

| Flag | Description |
| --- | --- |
| `-d, --dir <dir>` | Project root containing `skills-lock.json` (default: cwd). |
| `--lock <path>` | Override the lockfile path (default: `<dir>/skills-lock.json`). |
| `--skills-dir <path>` | Override the installed skills directory (default: `<dir>/.agents/skills`). |
| `--json` | Print the machine-readable report instead of the table. |
| `--strict` | Fail on lockfile warnings too (unpinned GitHub entries, suspicious `skillPath`). |
| `--allow-untracked` | Do not fail on installed skills that are absent from the lockfile. |

Statuses per skill:

- `ok`: installed folder hashes to `computedHash`.
- `modified`: installed files differ from the lock (tampering, local edits, or a
  different version on disk).
- `missing`: locked skill is not installed, or its folder has no `SKILL.md`.
- `untracked`: a skill folder with a `SKILL.md` exists in `.agents/skills/` but is not
  in the lockfile.
- `invalid`: the lock entry cannot be verified (unsafe name, missing or malformed
  `computedHash`, unreadable folder).

Lockfile issues reported by `verify`:

| Severity | Code | Meaning |
| --- | --- | --- |
| error | `lock-not-found`, `lock-unreadable`, `lock-invalid-json`, `lock-invalid-shape` | The lockfile is missing or unusable. |
| error | `legacy-lock` | Version 1 lockfile: legacy hash, cannot be verified. Run `npx skills install` (upstream) to upgrade it to version 2. |
| error | `unsupported-version` | Lock version other than 2. |
| error | `invalid-name` | Lock key is not a safe directory name (contains a path separator, is `.` or `..`). |
| error | `no-hash` | Entry has no `computedHash`. |
| error | `invalid-hash` | `computedHash` is not a 64-character hex SHA-256. |
| error | `invalid-entry` | Entry is not an object. |
| warning | `unpinned` | GitHub entry has no `commit`: restores can resolve to different content. |
| warning | `invalid-commit`, `missing-source`, `invalid-skill-path`, `unsafe-skill-path`, `unknown-hash-scope` | Suspicious or malformed lock metadata. |

Exit code: `0` when `ok` is true, `1` otherwise.

### `drift`

`verify` catches drift on disk. `drift` catches drift upstream: for every GitHub-sourced
entry pinned to a commit, it asks the GitHub API for the latest commit touching that
skill's path and compares it with the locked `commit`.

```sh
npx skills-lockfile drift
npx skills-lockfile drift --json
npx skills-lockfile drift --offline
```

| Flag | Description |
| --- | --- |
| `-d, --dir <dir>` | Project root containing `skills-lock.json` (default: cwd). |
| `--lock <path>` | Override the lockfile path. |
| `--json` | Print the machine-readable report. |
| `--offline` | Use only cached upstream results; never touches the network. |
| `--api-base <url>` | GitHub API base URL (default `https://api.github.com`; useful for GitHub Enterprise or tests). |

- Results are cached under `~/.cache/skills-lockfile/drift/` (or
  `$XDG_CACHE_HOME/skills-lockfile`, `--cache <dir>`, or `--home <dir>`).
- Public repositories work without a token (60 requests/hour per IP). Set
  `GITHUB_TOKEN` or `GH_TOKEN` to raise the limit and to check private repositories.
  The token is only sent in the `Authorization` header and is never printed or cached.
- Entries are `current`, `outdated` (with a `compareUrl`), `skipped` (non-GitHub
  source, no commit pin, or offline without a cached result), or `error`.
- Exit code: `0` no drift, `1` at least one skill moved upstream, `2` a check or
  lockfile error occurred. `skipped` entries do not fail the run.

### `ci`

```sh
npx skills-lockfile ci
```

Prints (does not write) a ready workflow pinned to this package's version. Save it as
`.github/workflows/skills-lockfile.yml`:

```yaml
name: Verify agent skills

on:
  push:
  pull_request:
  schedule:
    # Weekly upstream drift check (Mondays 06:17 UTC).
    - cron: '17 6 * * 1'

permissions:
  contents: read

jobs:
  verify:
    name: Verify installed skills match skills-lock.json
    if: github.event_name != 'schedule'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Verify agent skills (offline, read-only)
        run: npx --yes skills-lockfile@0.1.0 verify

  drift:
    name: Check pinned skills for upstream drift
    if: github.event_name == 'schedule'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Check whether pinned skills moved upstream
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: npx --yes skills-lockfile@0.1.0 drift
```

The `verify` job is offline, read-only and takes about a second, so it is safe on every
push and pull request. The `drift` job runs weekly and fails when an upstream skill path
has new commits since the commit pinned in `skills-lock.json`; review with
`npx skills update <name>` and commit the advanced pin.

A composite action is also included as [`action.yml`](action.yml) for
`uses: <owner>/skills-lockfile@<ref>`:

```yaml
- uses: <owner>/skills-lockfile@v0.1.0
  with:
    args: verify --strict
```

### `hash`

```sh
npx skills-lockfile hash .agents/skills/frontend-design
# prints the same computedHash that `npx skills install --frozen-lockfile` expects
```

Useful when debugging a "modified" status or auditing a skill before pinning it.

## Lockfile format

`skills-lock.json` is written and owned by the upstream `skills` CLI (version 2).
`skills-lockfile` only reads it. Shape:

```json
{
  "version": 2,
  "skills": {
    "frontend-design": {
      "source": "anthropics/skills",
      "sourceUrl": "https://github.com/anthropics/skills.git",
      "ref": "main",
      "commit": "3f43a2affd9944298104b7bb39d5f241aef85e91",
      "sourceType": "github",
      "skillPath": "skills/frontend-design/SKILL.md",
      "computedHash": "d8f4418de64d...",
      "computedHashScope": "skill-file"
    }
  }
}
```

- `commit` (40-char SHA) is the pin. A GitHub entry without it is flagged `unpinned`.
- `computedHash` is the cryptographic identity of the installed skill folder.
- `computedHashScope: "skill-file"` means the hash covers only `SKILL.md` at the skill
  root (root-level blob installs); otherwise the whole folder is hashed.
- Other upstream fields (`version`, `via`, `skillName`, `installMode`, `subagents`,
  `eveHash`, ...) are accepted and ignored.

### `computedHash` compatibility

`skills-lockfile` reproduces the upstream hash algorithm exactly (see upstream README
"Lock File Content Hash" and `src/skills/hash.ts`):

1. Collect every file in the skill folder, skipping `metadata.json` files and `.git`,
   `__pycache__`, `__pypackages__` directories. Follow symlinks only when the real
   target stays inside the skill folder and out of `.git`; ignore broken links, loops,
   and escaping links.
2. Normalise each relative path to `/` separators.
3. Replace CRLF with LF in text files (files without a NUL byte); leave binary files
   unchanged.
4. Sort by raw UTF-8 path bytes (no locale).
5. SHA-256 over `path`, NUL, decimal byte length, NUL, content for each file.
6. Lowercase hex.

Upstream test vectors, verified in our test suite:

| Files | `computedHash` |
| --- | --- |
| none | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `SKILL.md` = `# hi\n` | `93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55` |
| `SKILL.md` = `a\n`, `docs/b.md` = `b\n` | `b22c4d22aa319d2924312fa18fcbfedc88fa89c74dbd8f298c683e1caf7b7f24` |

Version 1 lockfiles use a legacy hash and are refused with `legacy-lock`; upgrade them
with the upstream CLI (`npx skills install`).

## JSON output

`verify --json` and `drift --json` print one object to stdout. Progress and errors never
pollute stdout, so the output is safe to pipe to `jq`.

`verify --json` shape:

```json
{
  "ok": false,
  "dir": "/path/to/project",
  "lockfile": "skills-lock.json",
  "skillsDir": ".agents/skills",
  "lockVersion": 2,
  "summary": {
    "total": 3, "ok": 1, "modified": 1, "missing": 0,
    "untracked": 1, "invalid": 0, "errors": 0, "warnings": 1
  },
  "skills": [
    {
      "name": "frontend-design",
      "status": "modified",
      "source": "anthropics/skills",
      "sourceType": "github",
      "expectedHash": "d8f4...",
      "actualHash": "7560...",
      "detail": "installed files differ from computedHash in lockfile"
    }
  ],
  "issues": [{ "severity": "warning", "code": "unpinned", "skill": "frontend-design", "message": "..." }]
}
```

`drift --json` shape:

```json
{
  "ok": false,
  "exitCode": 1,
  "dir": "/path/to/project",
  "lockfile": "skills-lock.json",
  "api": "https://api.github.com",
  "offline": false,
  "summary": { "total": 2, "current": 1, "outdated": 1, "skipped": 0, "errors": 0 },
  "results": [
    {
      "name": "agent-browser",
      "status": "outdated",
      "source": "vercel-labs/agent-browser",
      "commit": "3f43...",
      "latestCommit": "9ab1...",
      "compareUrl": "https://github.com/vercel-labs/agent-browser/compare/3f43...9ab1..."
    }
  ],
  "issues": []
}
```

## How it relates to the `skills` CLI

| Needs | Use |
| --- | --- |
| Install skills, write `skills-lock.json`, restore pinned commits | `npx skills add`, `npx skills install --frozen-lockfile` (upstream) |
| Update a skill and advance its pin | `npx skills update <name>` (upstream) |
| Proof in CI that installed skills match the lock, offline and read-only | `npx skills-lockfile verify` |
| Audit lockfile integrity (v1 locks, empty hashes, unpinned commits, unsafe paths) | `npx skills-lockfile verify --strict` |
| Know whether a pinned skill moved upstream | `npx skills-lockfile drift` |
| A ready CI workflow / GitHub Action | `npx skills-lockfile ci`, `action.yml` |

`verify` never mutates `.agents/skills/`, `skills-lock.json`, or agent directories, so
it is safe in pre-commit hooks, CI, and on read-only checkouts. `skills install
--frozen-lockfile` restores and verifies; `skills-lockfile verify` only verifies.

## Options and environment

| Item | Behaviour |
| --- | --- |
| `--home <dir>` | Override `$HOME` when resolving the cache directory (`<dir>/.cache/skills-lockfile`). |
| `--cache <dir>` | Use an explicit cache directory (wins over `--home` and `XDG_CACHE_HOME`). |
| `XDG_CACHE_HOME` | Cache root when neither `--cache` nor `--home` is set. |
| `GITHUB_TOKEN` / `GH_TOKEN` | Optional token for `drift`. Read from the environment only. |
| `NO_COLOR` | Disable ANSI colours in human output. |

## Security notes

- `verify` performs no network access, writes no files, and opens no shell.
- The installed skill folder is hashed through symlinks only when their real target
  stays inside the folder (and outside `.git`); escaping, broken, and cyclic links are
  ignored, matching upstream.
- Lock keys that are not plain directory names are rejected before any filesystem
  access.
- `drift` only queries `api.github.com` (or `--api-base`); it rejects lock URLs that
  contain credentials, queries, or fragments. Findings are cached locally as JSON.
- No telemetry, no post-install scripts, no analytics.

## Development

Requires Node >= 20. Runtime dependencies: `commander`, `picocolors` only.

```sh
npm install
npm run typecheck
npm test        # builds, then runs node --test (all fixtures are local; no real network)
npm run build
```

The gate before every commit is `npm run typecheck && npm test && npm run build`.

Design notes and upstream research: [`docs/UPSTREAM.md`](docs/UPSTREAM.md).
Spec: [`SPEC.md`](SPEC.md).

## Out of scope for v0.1

No lockfile writing, no skill installation, no registry or hosting, no signing (hashes
only), no Windows-specific code paths, no telemetry. Global (`~/.agents/.skill-lock.json`)
locks are not verified in v0.1: that format stores GitHub tree SHAs instead of content
hashes.
