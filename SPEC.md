# skills-lockfile — spec

**Mission.** A lockfile + reproducible install + CI check for agent skills: the
`npm ci` that the `skills` CLI (`npx skills add <repo>`) does not have.

- npm name: `skills-lockfile` (free, checked 2026-12-27)
- Idea rank: **4 of 10** in the npm lane (index: `~/dev/personal/NPM-LANE.md`)
- Repo: local-only, single package, Node >= 20, TypeScript, ESM

## Why this exists

`skills` (vercel-labs) does ~19.6M downloads/month (2026-12-27) and is the way skills
get installed into agent directories (`.agents/skills/`, `~/.agents/skills/`). Skills
are pulled from a repo branch at whatever commit is current — there is no pinning and
no integrity check, so two laptops or two CI runs install different content, and a
malicious force-push silently lands in every agent. `skills-lock` on npm (0.1.0, June
2026) attempted this and is dead: **79 downloads last month**. The slot is open.

## Step 0 — research first (30 min)

Find out exactly what the `skills` CLI writes today: which directories, which manifest
file, what metadata (repo, path, commit) it records. Read its docs and source
(`github.com/vercel-labs/skills`), and look at `~/.agents/skills/` and any project
`.agents/skills/` on this machine. Write the findings in `docs/UPSTREAM.md`.
**If the upstream CLI has shipped its own lockfile since, do not build a competing
lockfile** — pivot to the verification layer (`verify`, drift detection, CI action)
and say so in Status.

## v0.1 — build exactly this

### Lockfile: `skills-lock.json` at the repo root

    {
      "version": 1,
      "skills": {
        "frontend-design": {
          "source": "anthropics/skills",
          "path": "skills/frontend-design",
          "commit": "<40-char sha>",
          "sha256": "<hash of the skill directory tree>"
        }
      }
    }

- Tree hash = deterministic: sorted relative paths + file bytes, newline-normalised,
  ignoring `node_modules`, `.git`, `.DS_Store`.
- The lockfile is committed by the user; the installer never rewrites `commit`.

### CLI

    npx skills-lockfile init                 # scan installed skills, resolve sources, pin commit + sha256
    npx skills-lockfile install              # restore exactly what the lock says (fetch pinned commit)
    npx skills-lockfile install --frozen      # CI: fail if lockfile would change
    npx skills-lockfile verify                # CI: installed skills match lockfile, exit 1 on drift
    npx skills-lockfile update <name>|<all>   # move to latest, print the diff stat
    npx skills-lockfile ci                    # prints a ready GitHub Actions workflow

- Install target: project `.agents/skills/` by default, `--global` for `~/.agents/skills/`.
- Fetches from GitHub: `https://codeload.github.com/<owner>/<repo>/tar.gz/<sha>` or the
  `gh` CLI when present; no git clone needed. No GitHub token needed for public repos.
- Tarball extraction must be safe (no path traversal, no symlink escape).
- `verify` also flags: extra installed skill not in the lock, hash mismatch, lock entry
  whose files are missing. Human-readable table and `--json`.
- Offline-friendly: `install` uses a local cache (`~/.cache/skills-lockfile/<commit>/`)
  when the tarball is already there.

### Tests (`node --test`)

- Tree-hash determinism (order, newlines, ignored files).
- Safe extraction: fixture tarball with `../evil` path is rejected.
- `init` on a fixture skills dir → expected lockfile; `install` from that lockfile into
  a temp dir reproduces the tree; `verify` passes; tamper a file → `verify` fails.
- All tests use local fixtures — **no real network in tests**.

## Out of scope for v0.1

No registry, no hosting, no signing (hashes only), no Windows-specific code paths, no
modification of the upstream `skills` CLI, no publishing.

## Rules (non-negotiable)

- Local only: no push, no npm publish, no GitHub repo creation, no posts.
- Never modify `~/.agents/skills` or `.agents/skills` of the user's projects when
  developing; use temp dirs / fixtures. `--home <dir>` overrides `$HOME`.
- No secrets in the repo. No telemetry. No telephony home.
- Dependencies: `commander`/`citty`, `picocolors`, `tar` (or `fflate`). Nothing heavy.
- Gate: `npm run typecheck && npm test && npm run build` before each commit.
- Git: local `main`, Conventional Commits, small commits. Do not touch files outside
  this directory.

## Definition of done (v0.1)

- `init → install → verify` round trip works on a fixture; tamper test fails as
  designed; README shows the 4 commands, the lockfile format, and the CI workflow.
- `docs/UPSTREAM.md` records what the upstream CLI actually does today.
- README states the value in one line: "Your agent skills, pinned and verifiable."

## How this wins

Security + reproducibility is the story a README can tell ("a skill repo force-push
can't change what your agents run any more"). Sell it in the skills-ecosystem repos'
issue threads that ask for pinning; a GitHub Action makes it sticky. Every CI run is
one download.

## Status (update after each working session)

- v0.1: **done, pivoted at Step 0** (2026-12-27)

  **Step 0 outcome: upstream already ships a lockfile.** `vercel-labs/skills`
  (npm `skills@1.12.2`, 2026-12-22) now writes `skills-lock.json` (version 2) with
  `commit` pins and `computedHash`, restores pinned commits with
  `skills install [--frozen-lockfile]`, reports local changes with `skills list` /
  `skills check`, and advances pins with `skills update`. Evidence and citations are
  in `docs/UPSTREAM.md`. Per Step 0 we did **not** build a competing lockfile and did
  **not** implement `init` / `install` / `update`. We pivoted to the verification
  layer and consume the upstream lockfile format byte for byte.

  Shipped commands (all local, no telemetry, no lockfile writes):

  - `npx skills-lockfile verify` — offline, read-only check of `.agents/skills/`
    against `skills-lock.json` v2. Reproduces the upstream `computedHash` algorithm
    (incl. `computedHashScope: "skill-file"`, CRLF normalisation, excluded files, safe
    symlink handling), audits lockfile integrity (v1 locks, missing/malformed hashes,
    unpinned GitHub entries, unsafe lock keys and `skillPath`s), reports `ok` /
    `modified` / `missing` / `untracked` / `invalid` as a table or `--json`, and exits
    `1` on drift. `--strict` fails on warnings; `--allow-untracked` tolerates extra
    skills.
  - `npx skills-lockfile drift` — asks the GitHub API for the latest commit touching
    each pinned skill path, reports `current` / `outdated` (with compare URL) /
    `skipped` / `error`, caches results under `~/.cache/skills-lockfile/drift/`,
    supports `--offline` and `--api-base`, uses `GITHUB_TOKEN`/`GH_TOKEN` if present.
    Exit `0` no drift, `1` drift found, `2` check/lockfile error.
  - `npx skills-lockfile ci` — prints (does not write) a ready GitHub Actions
    workflow: offline `verify` on push/PR and a weekly `drift` job.
  - `npx skills-lockfile hash <dir>` — prints the upstream-compatible `computedHash`
    for a skill folder.
  - `action.yml` — composite action wrapping the CLI for `uses:`.

  Files: `src/hash.ts`, `src/lock.ts`, `src/verify.ts`, `src/drift.ts`, `src/ci.ts`,
  `src/cache.ts`, `src/format.ts`, `src/cli.ts`; tests in `test/*.test.mjs`;
  `README.md`, `docs/UPSTREAM.md`, `action.yml`, `LICENSE`.

  Definition of done (adapted to the pivot):

  - Upstream test vectors for `computedHash` pass; tamper test fails `verify` as
    designed (`test/verify.test.mjs`: tampered file, added file, missing skill,
    untracked skill, lockfile v1, empty hash, unpinned commit, unsafe lock key,
    `skill-file` scope, CRLF, read-only check).
  - All tests use local fixtures only; `drift` is tested against a local HTTP
    fixture server (404, 403 rate limit, empty array, 500, auth header, cache,
    offline), never the real GitHub API.
  - README states the value in one line ("Your agent skills, pinned and
    verifiable."), documents the four commands, the lockfile format, the hash
    algorithm and the CI workflow.
  - `docs/UPSTREAM.md` records what the upstream CLI does today and why we pivoted.
  - Gate `npm run typecheck && npm test && npm run build` run before every commit;
    work committed locally on `main` with Conventional Commits; nothing pushed or
    published.

  Not done in v0.1 (by design or left for later): global lock
  (`~/.agents/.skill-lock.json`, v3 stores GitHub tree SHAs, not content hashes) is
  not verified; no lockfile writing / restore; no `--skills-dir` auto-detection of
  legacy agent directories; `drift` has no cache TTL (online always refreshes,
  `--offline` always uses cache).

  Manual end-to-end validation (2026-12-27, scratch dirs under
  `$JCODE_SCRATCH_DIR/e2e`, real `HOME`/XDG overridden, no user agent dirs touched):
  upstream `npx skills@1.12.2 add anthropics/skills --skill frontend-design -y`
  produced a real `skills-lock.json` (v2, `commit` 719bc4d7..., `computedHash`
  83485963...); our `verify` reported `ok` with the exact same hash; appending a line
  to the installed `SKILL.md` made `verify` exit 1 (`modified`); and `drift` against
  the real GitHub API reported `outdated` (upstream path moved to 41bbe19d...), then
  the same result from cache with `--offline`. The automated test suite itself still
  makes no real network calls.
