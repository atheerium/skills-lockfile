# Upstream research: the `skills` CLI (vercel-labs)

Researched 2026-12-27 against `vercel-labs/skills` `main` and npm package `skills@1.12.2`.

## Verdict: upstream now ships its own lockfile

The original plan for this package was to be "the lockfile `npx skills add` does not
have". That gap closed before we shipped. `skills` now writes `skills-lock.json`
(version 2) at the project root, pins Git commits, computes a content hash, and
ships restore and frozen-lockfile modes. Building a competing lockfile writer would
duplicate upstream and split the ecosystem.

Per `SPEC.md` Step 0, `skills-lockfile` pivots to the **verification layer**:

- `skills-lockfile verify` - offline, read-only proof that what is installed in
  `.agents/skills/` is exactly what `skills-lock.json` records.
- `skills-lockfile drift` - detects when upstream moved a skill's path past the
  commit the lock pins.
- `skills-lockfile ci` - prints a ready GitHub Actions workflow.

We consume the upstream lockfile format and reproduce the upstream content hash
byte for byte. We never write or rewrite `skills-lock.json`.

## What the `skills` CLI does today

Commands (from `docs/commands.md`, README and `src/`):

| Command | What it does |
| --- | --- |
| `skills add <source>` | Install skills from a Git repo, URL, npm package, or local path. Writes `skills-lock.json` for project scope. |
| `skills install` | Restore project skills from `skills-lock.json`. Fetches the locked `commit` when present and verifies `computedHash`. |
| `skills install --frozen-lockfile` | CI mode: fail instead of modifying `skills-lock.json` (default when `CI` or `GITHUB_ACTIONS` is set). |
| `skills sync [--frozen-lockfile]` | Sync skills bundled in npm dependencies / `package.json` `skills` field; tracks them in `skills-lock.json`. |
| `skills list [--json]` | Lists installed skills; compares project skills against the lock (`tracked`, `modified`, `untracked`, `missing`). |
| `skills check [--json]` | Read-only check for upstream updates and local changes. Exits 1 on update, missing install, local change, or failed source check. |
| `skills update [skills...]` | Advances `commit` and `computedHash` in the lock; supports `--json`. |
| `skills remove`, `skills use`, `skills find`, `skills init`, `skills migrate`, `skills config` | Other commands; not directly relevant here. |

Other relevant details:

- Project installs land in `.agents/skills/<name>/` (canonical copy) and are linked
  into agent directories (`.claude/skills/`, `.opencode/skills/`, ...).
- Global installs (`-g`) land in `~/.agents/skills/<name>/` and are tracked in
  `~/.agents/.skill-lock.json` (version 3), which stores a GitHub tree SHA
  (`skillFolderHash`) rather than a content hash, plus `installedAt`/`updatedAt`.
- Requires Node >= 22.20.0.
- Sends anonymous telemetry unless `DISABLE_TELEMETRY=1` / `DO_NOT_TRACK=1`.
- `skills add owner/repo@<ref>` can pin a tag or full commit SHA; `git.minimumAge`
  and `git.verifiedOnly` config options gate how new a commit may be.
- Private repos use the user's Git credentials / `gh`.

## Project lockfile: `skills-lock.json` (version 2)

Shape (from `src/lock/local.ts`; timestamps intentionally omitted):

```json
{
  "version": 2,
  "skills": {
    "frontend-design": {
      "source": "anthropics/skills",
      "sourceUrl": "https://github.com/anthropics/skills.git",
      "ref": "main",
      "commit": "<40-char sha>",
      "sourceType": "github",
      "skillPath": "skills/frontend-design/SKILL.md",
      "computedHash": "<sha256 hex of installed files>",
      "computedHashScope": "skill-file",
      "version": "<upstream package/skill version, when known>",
      "via": "<declaring npm package, for sync entries>",
      "skillName": "<original name when installed with --rename>",
      "installMode": "copy",
      "subagents": ["..."],
      "eveHash": "<hash of Eve's rewritten copy>",
      "wellKnownDigest": "..."
    }
  }
}
```

- Only `source` and `computedHash` are present on every entry in practice;
  `sourceType` is set by the CLI on every install path we observed.
- `computedHashScope: "skill-file"` means the hash covers only the skill's root
  `SKILL.md` (root-level blob installs). Otherwise the whole skill folder is hashed.
- `skills install` (with or without `--frozen-lockfile`) and `skills sync
  --frozen-lockfile` fetch the recorded `commit`, not the branch tip.
- `skills update` advances `commit` and backfills it on older entries.
- Reading a version 1 lock upgrades it offline: entries that match the legacy hash
  get a v2 `computedHash`; the rest get `""` until `install` refetches them.
- Committed lockfile shape: `stringifyLock` writes sorted keys and 2-space indent
  with a trailing newline. Our verifier does not depend on key order or whitespace.

### Content hash algorithm (`computedHash`, v2)

Documented in upstream README ("Lock File Content Hash") and implemented in
`src/skills/hash.ts`:

1. Collect every file in the skill folder, skipping `metadata.json` (file) and
   `.git`, `__pycache__`, `__pypackages__` (directories). Symlinks are followed only
   when their real target stays inside the allowed root and outside any `.git`
   directory; broken, cyclic, and escaping symlinks are skipped.
2. Normalize each file's path relative to the skill folder with `/` separators.
3. Replace CRLF with LF in text files (files without a NUL byte). Binary files are
   left unchanged.
4. Sort files by raw UTF-8 path bytes (`Buffer.compare`, no locale).
5. Feed `path`, NUL, decimal ASCII byte length (after step 3), NUL, and the file
   content into one SHA-256 digest, in sorted order.
6. Format the digest as lowercase hex.

Test vectors from the upstream README (reproduced in our tests):

| Files | `computedHash` |
| --- | --- |
| none | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `SKILL.md` = `# hi\n` | `93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55` |
| `SKILL.md` = `a\n`, `docs/b.md` = `b\n` | `b22c4d22aa319d2924312fa18fcbfedc88fa89c74dbd8f298c683e1caf7b7f24` |

The version 1 hash (`localeCompare` sort over `path + content`, no framing, skips
only `.git` and `node_modules`) is legacy and not used by this package.

## Local machine observations (read-only)

- `~/.agents/.skill-lock.json`: `version: 3`, 47 skill entries. Only 4 carry a
  `commit` field (`agent-browser`, `chrome-extensions`, `shopify`, `ucp`), all added
  recently (2026-11-28 to 2026-11-30). Many older entries predate commit pinning and
  have only `skillPath` + `skillFolderHash` (a GitHub tree SHA, not a content hash).
  This confirms commit backfill is incomplete in real-world locks and that
  "unpinned" is worth warning about.
- `~/.agents/skills/` mixes real skill folders (from `skills add`), symlinks to
  local skill repos (e.g. `b2b-*` -> `~/dev/tooling/b2b-skills/...`), and a
  non-skill `.bugbounty-skills.json` file. A verifier must ignore non-skill files
  and only treat directories with a `SKILL.md` as skills.
- Project-level `.agents/skills/` directories exist on this machine
  (`~/dev/clients/drova-tickets/.agents/skills/solid-high-contrast-ui/`,
  `~/dev/tooling/oh-my-openagent/.agents/skills/`), but none of the projects we
  scanned has a `skills-lock.json` at its root yet. Project skills installed before
  the lockfile existed are therefore untracked, which is another real-world case a
  verifier must report cleanly rather than crash on.
- `~/.agents/skills-archive/` holds removed skills.

## Upstream facts used as citations

- `skills` npm downloads, last 30 days at 2026-12-27: 19,640,954.
- `skills` latest version: 1.12.2 (published 2026-12-22), engines `node >=22.20.0`.
- `skills-lock` npm downloads, last 30 days at 2026-12-27: 79 (dead).
- `skills-lockfile` was unclaimed on npm at 2026-12-27.
- Releases: 1.9.0 (2026-11-16), 1.10.0 (2026-12-02), 1.11.0 (2026-12-14),
  1.12.0-1.12.2 (2026-12-21 to 2026-12-22). Changelog entries in
  `.changeset/` cover lock entry shape, commit encoding, and frozen-sync fixes.

## What remains uncovered (why this package still exists)

- `skills check` is a full CLI with telemetry and network access for upstream
  comparison; there is no tiny, offline, read-only verifier you can drop into any
  CI step or pre-commit hook without installing or fetching skills.
- `skills install --frozen-lockfile` verifies only while restoring; it needs network
  and mutates `.agents/skills/` and agent links. A repo that commits its installed
  skills needs a pure check.
- Lockfile integrity is not audited: entries with empty `computedHash`, v1 locks,
  GitHub entries without a `commit` pin, unsafe skill names, or `skillPath`
  traversal are not surfaced as a single report.
- There is no GitHub Action dedicated to "skills on disk match the lock"; `ci`
  prints one that is pinned, offline, and emits JSON.
- Upstream drift ("has anything landed in this skill's path since our pinned
  commit?") is only reported by `skills check` as part of a larger update flow. A
  focused, cache-backed `drift` command fits scheduled CI.

## Manual end-to-end interop check (2026-12-27)

Run in a throwaway directory (`$JCODE_SCRATCH_DIR/e2e/project`) with `HOME`,
`XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` pointed at temp dirs, and
`DISABLE_TELEMETRY=1` / `DO_NOT_TRACK=1`. No real agent config directory was touched.

1. Upstream install:

   ```sh
   npx --yes skills@1.12.2 add anthropics/skills --skill frontend-design -y
   ```

   It cloned the repo, found 20 skills, installed 1 into `.agents/skills/frontend-design`
   (copied), linked it into agent dirs inside the temp home, and wrote:

   ```json
   {
     "skills": {
       "frontend-design": {
         "commit": "719bc4d770751e89b8937629f83a2f87bcdef070",
         "computedHash": "83485963700bcf11d5bf78118facb301676b69d918fee2e45a95e7f1a2840f6c",
         "skillPath": "skills/frontend-design/SKILL.md",
         "source": "anthropics/skills",
         "sourceType": "github"
       }
     },
     "version": 2
   }
   ```

   Note the entry has no `sourceUrl` and no `ref`; `sourceType` is present and
   `computedHash` carries no `computedHashScope` (whole folder hash). The installed
   folder held `SKILL.md` and `LICENSE.txt`.

2. `skills-lockfile verify --dir <project>` -> `ok` (exit 0). Our computed hash equals
   the upstream `computedHash` exactly.

3. Appending one line to `.agents/skills/frontend-design/SKILL.md` -> `verify` reports
   `modified` (expected 83485963700b, got 25e76944bda4) and exits 1.

4. `skills-lockfile drift --home <temp-home>` -> real GitHub API call (unauthenticated)
   reported `outdated`: the latest commit touching `skills/frontend-design` is
   `41bbe19d1a1a7eaab5e7bb9050a417e5c6cffc8f`, ahead of the pinned `719bc4d7...`.
   A second run with `--offline` returned the same `outdated` result from the cache
   under `<temp-home>/.cache/skills-lockfile/drift/` with `cached: true`.

This confirms the hash algorithm, lockfile field usage, and drift path handling
match the shipped upstream CLI.
