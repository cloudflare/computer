// isomorphic-git compares modification times in whole seconds and lacks
// git's racy-git rule (isomorphic-git/isomorphic-git#608, #1245), so a
// same-size edit in the same second as the index write looks unchanged.
// Git re-checks the content of any entry whose mtime isn't older than
// the index: https://git-scm.com/docs/racy-git
// Here `lstat` reports an mtime of NaN for those files during
// `statusMatrix`. NaN never equals the saved mtime, so isomorphic-git
// hashes the file. `refresh: false` stops it saving that fake stat to
// the index, and keeps status from writing the index at all.

interface StatusMatrixArgs {
  fs: object;
  dir: string;
  gitdir?: string;
}

interface Stat {
  mtimeMs: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

interface FsPromises {
  lstat(path: string, ...rest: unknown[]): Promise<Stat>;
}

export function withRacyCheck<
  T extends { statusMatrix(args: StatusMatrixArgs & { refresh?: boolean }): Promise<unknown> },
>(git: T): T {
  return {
    ...git,
    async statusMatrix(args: StatusMatrixArgs) {
      return git.statusMatrix({ ...args, refresh: false, fs: await racyFs(args) });
    },
  };
}

// isomorphic-git reads `mtimeSeconds` and `mtimeNanoseconds` ahead of
// `mtimeMs` when both are set.
const NEVER_MATCHES = { mtimeSeconds: Number.NaN, mtimeNanoseconds: 0 };

async function racyFs({ fs, dir, gitdir }: StatusMatrixArgs): Promise<object> {
  const promises = (fs as { promises: FsPromises }).promises;
  const gitDir = normalize(gitdir ?? `${dir}/.git`);
  const index = await promises.lstat(`${gitDir}/index`).catch(() => null);
  if (!index) return fs;

  const isRacy = (path: string, stat: Stat) =>
    (stat.isFile() || stat.isSymbolicLink()) &&
    seconds(stat) >= seconds(index) &&
    !normalize(path).startsWith(`${gitDir}/`);

  async function lstat(path: string, ...rest: unknown[]): Promise<Stat> {
    const stat = await promises.lstat(path, ...rest);
    return isRacy(path, stat) ? withOverrides(stat, NEVER_MATCHES) : stat;
  }

  return { promises: withOverrides(promises, { lstat }) };
}

// The proxy wraps an empty object rather than `target`: some file
// systems define non-configurable properties, which a proxy of `target`
// would not be allowed to report differently.
function withOverrides<T extends object>(target: T, overrides: Record<string, unknown>): T {
  return new Proxy({} as T, {
    get(_, prop) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop];
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function seconds(stat: Stat): number {
  return Math.floor(stat.mtimeMs / 1000);
}

function normalize(path: string): string {
  return path.replace(/\/+/g, "/");
}
