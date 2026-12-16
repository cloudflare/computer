// Racy git: catch edits that the index's saved file stats can't see.
//
// isomorphic-git's `statusMatrix` trusts an index entry when the
// file's stats still match it, and it compares modification times
// in whole seconds. A file rewritten with content of the same size
// in the same second the entry was saved keeps matching stats, so
// `status`, `diff` and `add -A` treat it as unchanged and the next
// commit keeps the old content.
//
// Git calls such an entry "racily clean": its modification time is
// not older than the index file's own, so its stats prove nothing
// and git checks its content instead. We do the same before every
// `statusMatrix` call. For each racily clean entry whose file still
// has the recorded size, we hash the file. If the hash differs from
// the staged blob, we clear the entry's saved stats while keeping
// the blob, the way git "smudges" an entry. The stats then no longer
// match, so `statusMatrix` hashes the file and reports the change.
// Entries whose content matches are left alone.
//
// See https://git-scm.com/docs/racy-git for the background.

import type { StatusMatrixRow } from "./status";

interface StatusMatrixArgs {
  fs: object;
  dir: string;
  gitdir?: string;
  cache?: object;
}

interface IndexWalkerEntry {
  type(): Promise<string>;
  mode(): Promise<number>;
  oid(): Promise<string>;
  stat(): Promise<{ mtimeSeconds: number; size: number }>;
}

/** Subset of `isomorphic-git`'s API used to find racily clean entries. */
export interface IsomorphicGitRacyClient {
  statusMatrix(args: StatusMatrixArgs): Promise<StatusMatrixRow[]>;
  STAGE(): unknown;
  walk(
    args: StatusMatrixArgs & {
      trees: unknown[];
      map(filepath: string, entries: Array<IndexWalkerEntry | null>): Promise<unknown>;
    },
  ): Promise<unknown>;
  hashBlob(args: { object: Uint8Array }): Promise<{ oid: string }>;
  updateIndex(
    args: StatusMatrixArgs & { filepath: string; oid: string; mode: number },
  ): Promise<unknown>;
}

interface RacyStat {
  mtimeMs: number;
  size: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

interface RacyFsClient {
  promises: {
    lstat(path: string): Promise<RacyStat>;
    readFile(path: string): Promise<Uint8Array>;
    readlink(path: string): Promise<string>;
  };
}

/**
 * Wrap `git` so every `statusMatrix` call first checks racily
 * clean index entries. Every other method is passed through.
 */
export function withRacyCheck<T extends IsomorphicGitRacyClient>(git: T): T {
  return {
    ...git,
    async statusMatrix(args: StatusMatrixArgs) {
      await smudgeRacilyChangedEntries(git, args);
      return git.statusMatrix(args);
    },
  };
}

/**
 * Clear the saved stats of every racily clean index entry whose
 * file no longer matches the staged blob.
 */
export async function smudgeRacilyChangedEntries(
  git: IsomorphicGitRacyClient,
  args: StatusMatrixArgs,
): Promise<void> {
  const repo = { fs: args.fs, dir: args.dir, gitdir: args.gitdir, cache: args.cache };
  const fs = (args.fs as RacyFsClient).promises;
  const root = args.dir.replace(/\/+$/, "");
  let indexStat: RacyStat;
  try {
    indexStat = await fs.lstat(`${args.gitdir ?? `${root}/.git`}/index`);
  } catch {
    // No index yet, or not a repository. `statusMatrix` reports
    // that case itself.
    return;
  }
  const indexSeconds = Math.floor(indexStat.mtimeMs / 1000);

  // Merge conflict stages are saved with zeroed stats, so they
  // never count as racy and are never rewritten here.
  const racy: Array<{ filepath: string; oid: string; mode: number; size: number }> = [];
  await git.walk({
    ...repo,
    trees: [git.STAGE()],
    async map(filepath, [entry]) {
      if (!entry || (await entry.type()) !== "blob") return;
      const stat = await entry.stat();
      if (stat.mtimeSeconds < indexSeconds) return;
      racy.push({ filepath, oid: await entry.oid(), mode: await entry.mode(), size: stat.size });
    },
  });

  for (const entry of racy) {
    const path = `${root}/${entry.filepath}`;
    let stat: RacyStat;
    try {
      stat = await fs.lstat(path);
    } catch {
      continue;
    }
    // A missing file, a new file type or a new size already fails
    // isomorphic-git's stat check, so only same-size files need a
    // closer look.
    if (stat.size !== entry.size) continue;
    let content: Uint8Array;
    if (stat.isSymbolicLink()) {
      content = new TextEncoder().encode(await fs.readlink(path));
    } else if (stat.isFile()) {
      content = await fs.readFile(path);
    } else {
      continue;
    }
    const { oid } = await git.hashBlob({ object: content });
    if (oid === entry.oid) continue;
    // Passing `oid` makes `updateIndex` keep the staged blob and
    // save zeroed stats, which never match a real file.
    await git.updateIndex({ ...repo, filepath: entry.filepath, oid: entry.oid, mode: entry.mode });
  }
}
