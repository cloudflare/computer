#!/usr/bin/env bash
# Measures what `git clone` and `git pull` cost a Workspace in workerd,
# and compares Git refs.
#
# For each ref (default: HEAD) this checks the ref out in a temporary
# worktree, copies in this checkout's workerd git suite (the
# packages/computer/tests/git-clone* files, their Git server and their
# vitest config), runs each of its tests on its own, in a fresh workerd,
# and prints a table of what each measured clone or pull cost: how much
# it grew workerd's peak resident memory, and its CPU and wall time. A
# test's own assertions may fail on a ref that doesn't stream; its
# measurements are printed either way. One that fails before it measures
# has no row.
#
# Dependencies come from this checkout's node_modules. A ref with a
# patches/ directory (patch-package) gets its own copy of each patched
# package, at the patched version, with the patch applied.
#
# Needs Linux, for /proc, `npm install` run in this checkout, and the
# network, to download any patched package.
#
# Usage:
#   script/git-clone-bench.sh [ref ...]
#   script/git-clone-bench.sh origin/main pr-379 HEAD
#
# Knobs (environment variables):
#   RUNS            runs of the suite per ref; the table shows the median
#                   (default: 1)
#   GIT_BENCH_REPO  a repository to clone too, for a real history (for
#                   example a bare clone of github.com/expressjs/express)
#   TESTS           the tests to run, as vitest -t filters separated by
#                   "|" (default: each test in the suite)
#   KEEP=1          keep the worktrees and logs, and print where

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNS="${RUNS:-1}"
TESTS="${TESTS:-clones a 256 MiB file|pulls a change|real repository|smaller files}"
IFS='|' read -r -a tests <<<"$TESTS"
refs=("$@")
[ "${#refs[@]}" -eq 0 ] && refs=(HEAD)

work="$(mktemp -d)"
worktrees=()
cleanup() {
  if [ "${KEEP:-}" = 1 ]; then
    echo "kept $work" >&2
    return
  fi
  for dir in "${worktrees[@]}"; do git -C "$ROOT" worktree remove --force "$dir" || true; done
  rm -rf "$work"
}
trap cleanup EXIT

harness=(
  packages/computer/tests/git-clone.test.ts
  packages/computer/tests/git-clone-worker.ts
  packages/computer/tests/cloudflare.git-clone.config.ts
  packages/computer/tests/utilities/large-git-server.ts
  packages/computer/vitest.config.git-clone.ts
)

# Link every top-level package from this checkout, then swap in a
# patched copy of each package the ref patches.
link_dependencies() {
  local dir="$1"
  mkdir -p "$dir/node_modules"
  for entry in "$ROOT"/node_modules/* "$ROOT"/node_modules/.bin; do
    ln -s "$entry" "$dir/node_modules/$(basename "$entry")"
  done
  if [ -d "$ROOT/packages/computer/node_modules" ]; then
    ln -s "$ROOT/packages/computer/node_modules" "$dir/packages/computer/node_modules"
  fi
  [ -d "$dir/patches" ] || return 0
  for patch in "$dir"/patches/*.patch; do
    # patch-package names a patch <name>+<version>.patch, with "+" for
    # the "/" of a scoped name.
    local base name version
    base="$(basename "$patch" .patch)"
    version="${base##*+}"
    name="${base%+*}"
    name="${name//+//}"
    # A scope is linked whole from this checkout: make it a directory of
    # links first, so the patched copy doesn't land in this checkout.
    if [[ "$name" == */* && -L "$dir/node_modules/${name%%/*}" ]]; then
      local scope="${name%%/*}"
      rm "$dir/node_modules/$scope"
      mkdir "$dir/node_modules/$scope"
      for entry in "$ROOT/node_modules/$scope"/*; do
        ln -s "$entry" "$dir/node_modules/$scope/$(basename "$entry")"
      done
    fi
    rm -rf "${dir:?}/node_modules/$name"
    mkdir -p "$dir/node_modules/$name"
    (cd "$work" && npm pack --silent "$name@$version" >/dev/null)
    tar -xzf "$work/$(echo "$name" | tr -d @ | tr / -)-$version.tgz" \
      -C "$dir/node_modules/$name" --strip-components=1
    patch -s -p1 -d "$dir" <"$patch"
  done
}

results="$work/results.jsonl"
for ref in "${refs[@]}"; do
  dir="$work/$(echo "$ref" | tr '/' '_')"
  git -C "$ROOT" worktree add --detach --quiet "$dir" "$ref"
  worktrees+=("$dir")
  for file in "${harness[@]}"; do
    mkdir -p "$(dirname "$dir/$file")"
    cp "$ROOT/$file" "$dir/$file"
  done
  link_dependencies "$dir"
  for run in $(seq "$RUNS"); do
    for test in "${tests[@]}"; do
      echo "== $ref, run $run: $test" >&2
      log="$work/$(basename "$dir")-$run-$(echo "$test" | tr -c 'a-zA-Z0-9' '-').log"
      (
        cd "$dir/packages/computer"
        node "$ROOT/node_modules/vitest/vitest.mjs" run --config vitest.config.git-clone.ts \
          -t "$test" >"$log" 2>&1 || true
      )
      (grep -o 'git-bench {.*}' "$log" || true) | sed 's/^git-bench //' |
        REF="$ref" node -e '
          const lines = require("node:fs").readFileSync(0, "utf8").split("\n").filter(Boolean);
          for (const line of lines) console.log(JSON.stringify({ ref: process.env.REF, ...JSON.parse(line) }));
        ' >>"$results"
    done
  done
done

node -e '
  const rows = require("node:fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map(JSON.parse);
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.label}\u0000${row.ref}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)];
  };
  console.log("| What | Ref | Peak memory growth | CPU | Wall | Succeeded |");
  console.log("|---|---|---|---|---|---|");
  for (const [key, list] of [...groups].sort()) {
    const [label, ref] = key.split("\u0000");
    const grown = median(list.map((row) => row.grownMiB));
    const cpu = median(list.map((row) => row.cpuMs)) / 1000;
    const wall = median(list.map((row) => row.wallMs)) / 1000;
    const ok = list.filter((row) => row.ok).length;
    console.log(`| ${label} | ${ref} | ${grown.toFixed(0)} MiB | ${cpu.toFixed(1)} s | ${wall.toFixed(1)} s | ${ok}/${list.length} |`);
  }
' "$results"
