// Tests for ensure-built.mjs. Each one builds a small npm workspace in a
// temporary git repository, with two packages whose build scripts only
// write their dist/ entry point, and checks which packages the script
// decides to build. Run with `node --test script/ensure-built.test.mjs`.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "ensure-built.mjs");
const roots = [];
let root;

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ensure-built-"));
  roots.push(root);
  write("package.json", { name: "fixture", private: true, workspaces: ["packages/*"] });
  write("package-lock.json", {});
  mkdirSync(join(root, "script"));
  copyFileSync(script, join(root, "script", "ensure-built.mjs"));
  definePackage("a", {});
  definePackage("b", { "@fixture/a": "*" });
  git("init", "--quiet");
  git("add", ".");
  // Give every source file an old timestamp, so a build made during the
  // test is newer than all of them.
  for (const file of [
    "packages/a/src/index.ts",
    "packages/a/src/extra.ts",
    "packages/b/src/index.ts",
  ]) {
    age(file);
  }
});

function definePackage(name, dependencies) {
  write(`packages/${name}/package.json`, {
    name: `@fixture/${name}`,
    type: "module",
    exports: { ".": { default: "./dist/index.js" } },
    dependencies,
    scripts: {
      build: `node -e "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.js','')"`,
    },
  });
  write(`packages/${name}/src/index.ts`, "export {};\n");
  write(`packages/${name}/src/index.test.ts`, "\n");
  if (name === "a") write("packages/a/src/extra.ts", "export {};\n");
}

function write(path, content) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

function age(path) {
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(join(root, path), past, past);
}

function git(...args) {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

// Runs the script and returns the packages it built, in order.
function ensure(...names) {
  const result = spawnSync("node", ["script/ensure-built.mjs", ...names], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return [...result.stderr.matchAll(/ensure-built: building (\S+)/g)].map((match) => match[1]);
}

test("builds a package and its dependencies when dist/ is missing", () => {
  assert.deepEqual(ensure("@fixture/b"), ["@fixture/a", "@fixture/b"]);
});

test("builds nothing when every dist/ is up to date", () => {
  ensure("@fixture/b");
  assert.deepEqual(ensure("@fixture/b"), []);
});

test("rebuilds a package whose source changed, and what depends on it", () => {
  ensure("@fixture/b");
  write("packages/a/src/index.ts", "export const changed = true;\n");
  assert.deepEqual(ensure("@fixture/b"), ["@fixture/a", "@fixture/b"]);
});

test("rebuilds a dependent when its dependency was built after it", () => {
  ensure("@fixture/b");
  spawnSync("npm", ["run", "build", "--workspace", "@fixture/a"], { cwd: root });
  assert.deepEqual(ensure("@fixture/b"), ["@fixture/b"]);
});

test("ignores changes to test files", () => {
  ensure("@fixture/b");
  write("packages/a/src/index.test.ts", "// changed\n");
  write("packages/a/src/new.test.ts", "\n");
  assert.deepEqual(ensure("@fixture/b"), []);
});

test("rebuilds after a new source file appears", () => {
  ensure("@fixture/a");
  write("packages/a/src/new.ts", "export {};\n");
  assert.deepEqual(ensure("@fixture/a"), ["@fixture/a"]);
});

test("rebuilds after a tracked source file is deleted without staging", () => {
  ensure("@fixture/a");
  rmSync(join(root, "packages/a/src/extra.ts"));
  assert.deepEqual(ensure("@fixture/a"), ["@fixture/a"]);
});

test("rebuilds after a source file is renamed and keeps its timestamp", () => {
  ensure("@fixture/a");
  renameSync(join(root, "packages/a/src/extra.ts"), join(root, "packages/a/src/renamed.ts"));
  assert.deepEqual(ensure("@fixture/a"), ["@fixture/a"]);
});

test("rebuilds after a source file is removed with git rm", () => {
  ensure("@fixture/a");
  git("rm", "-f", "--quiet", "packages/a/src/extra.ts");
  assert.deepEqual(ensure("@fixture/a"), ["@fixture/a"]);
});

test("picks up a build made outside the script, then catches a removal", () => {
  spawnSync("npm", ["run", "build", "--workspace", "@fixture/a"], { cwd: root });
  assert.deepEqual(ensure("@fixture/a"), []);
  rmSync(join(root, "packages/a/src/extra.ts"));
  assert.deepEqual(ensure("@fixture/a"), ["@fixture/a"]);
});
