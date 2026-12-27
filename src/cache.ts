import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface CacheOptions {
  /** Value of `--home`; overrides `$HOME` when resolving the cache directory. */
  home?: string;
  /** Value of `--cache`; wins over `--home` and env vars. */
  cacheDir?: string;
}

/** `--home` > `$XDG_CACHE_HOME` (when `--home` is absent) > `$HOME`/os.homedir(). */
export function resolveCacheDir(options: CacheOptions = {}): string {
  if (options.cacheDir) return resolve(options.cacheDir);
  if (options.home) return resolve(join(options.home, '.cache', 'skills-lockfile'));
  const xdg = process.env.XDG_CACHE_HOME;
  if (xdg) return resolve(join(xdg, 'skills-lockfile'));
  const home = process.env.HOME ?? homedir();
  return resolve(join(home, '.cache', 'skills-lockfile'));
}
