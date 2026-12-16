// Racy git: catch edits that the index's saved file stats can't see.
//
// isomorphic-git's `statusMatrix` trusts an index entry when the
// file's stats still match it, and it compares modification times
// in whole seconds. A file rewritten with content of the same size
// in the same second the entry was saved keeps matching stats, so
// `status`, `diff` and `add -A` treated it as unchanged and the next
// commit kept the old content.
//
// Git calls such an entry "racily clean": its modification time is
// not older than the index file's own, so its stats prove nothing.
// Git records a size of 0 for those entries, which forces a content
// check later. We get the same effect without writing the index
// ourselves: while `statusMatrix` runs, `lstat` reports a size of
// 0 for any work tree file whose modification time is not older
// than the index file's. The stats no longer match, so isomorphic-git
// hashes the file and compares it with the staged blob, all under
// its own index lock. When the content still matches, isomorphic-git
// may save the reported stats, size 0 included, which is the same
// record git keeps for a racily clean entry. An empty file can't
// change without changing size, so a real size of 0 needs no check.
//
// See https://git-scm.com/docs/racy-git for the background.

interface StatusMatrixArgs {
  fs: object;
  dir: string;
  gitdir?: string;
}

interface RacyStat {
  mtimeMs: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

type FsPromises = { lstat(path: string, ...rest: unknown[]): Promise<RacyStat> };

/** Wrap `git` so every `statusMatrix` call checks racily clean files. */
export function withRacyCheck<T extends { statusMatrix(args: StatusMatrixArgs): Promise<unknown> }>(
  git: T,
): T {
  return {
    ...git,
    async statusMatrix(args: StatusMatrixArgs) {
      return git.statusMatrix({ ...args, fs: await racyFs(args) });
    },
  };
}

async function racyFs({ fs, dir, gitdir }: StatusMatrixArgs): Promise<object> {
  const promises = (fs as { promises: FsPromises }).promises;
  const gitDir = normalize(gitdir ?? `${dir}/.git`);
  let indexSeconds: number;
  try {
    indexSeconds = Math.floor((await promises.lstat(`${gitDir}/index`)).mtimeMs / 1000);
  } catch {
    // No index yet: every file is new and gets hashed anyway.
    return fs;
  }

  async function lstat(path: string, ...rest: unknown[]): Promise<RacyStat> {
    const stat = await promises.lstat(path, ...rest);
    const racy =
      !normalize(path).startsWith(`${gitDir}/`) &&
      (stat.isFile() || stat.isSymbolicLink()) &&
      Math.floor(stat.mtimeMs / 1000) >= indexSeconds;
    return racy ? delegate(stat, { size: 0 }) : stat;
  }

  return {
    promises: delegate(promises, { lstat }),
  };
}

// A view of `target` with `overrides` on top. The proxy wraps an
// empty object, not `target`, because some file systems define
// non-configurable properties that a proxy of `target` may not
// report differently.
function delegate<T extends object>(target: T, overrides: Record<string, unknown>): T {
  return new Proxy({} as T, {
    get(_, prop) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop];
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function normalize(path: string): string {
  return path.replace(/\/+/g, "/");
}
