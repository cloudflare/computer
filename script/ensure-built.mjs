// Builds the named workspace packages, and the workspace packages they
// depend on, when their dist/ is missing or older than their source.
//
// Test suites import sibling packages through those packages' dist/
// exports, so a test run against a missing dist/ fails to resolve and a
// run against an old one quietly tests old code. Each package's pretest
// script calls this with the packages its tests import:
//
//   node ../../script/ensure-built.mjs @cloudflare/computer-rpc
//
// A dist/ counts as up to date when every file the package.json
// `exports`, `main`, `types` and `bin` fields point at under dist/
// exists, and is newer than every source file in the package and every
// build of a workspace package it depends on. Source files are the
// tracked and untracked files git does not ignore under src/, plus
// package.json, tsconfig*.json, tsdown.config.* and the root
// package-lock.json. Test and bench files are left out, so editing a
// test does not trigger a rebuild.
//
// Deleting or renaming a file leaves no newer timestamp behind, so the
// script also keeps the list of source files a build saw in
// dist/.ensure-built-sources, and rebuilds when a file on that list is
// gone. It writes the list after its own builds, and after finding a
// build it didn't make, such as one from `npm run build`, up to date.
//
// When everything is up to date this prints nothing and takes a
// fraction of a second. Its tests run with
// `node --test script/ensure-built.test.mjs`.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testFile = /\.(test|bench)\.[cm]?[jt]sx?$/;
const sourceListName = ".ensure-built-sources";
const sourceCache = new Map();

const workspaces = loadWorkspaces();
const targets = process.argv.slice(2);
if (targets.length === 0) {
  fail("usage: node script/ensure-built.mjs <workspace package name>...");
}
for (const name of targets) {
  if (!workspaces.has(name)) fail(`${name} is not a workspace package`);
}

const rebuilt = new Set();
for (const pkg of buildOrder(targets)) {
  const reason = staleReason(pkg);
  if (reason) {
    console.error(`ensure-built: building ${pkg.name} (${reason})`);
    const result = spawnSync("npm", ["run", "build", "--workspace", pkg.name], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    if (result.status !== 0) fail(`building ${pkg.name} failed`);
    rebuilt.add(pkg.name);
  }
  recordSources(pkg);
}

// Maps each workspace package name to its directory and manifest.
// Handles the two workspace pattern shapes the root package.json uses:
// a directory, and a directory followed by `/*`.
function loadWorkspaces() {
  const root = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const dirs = root.workspaces.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [join(repoRoot, pattern)];
    const parent = join(repoRoot, pattern.slice(0, -2));
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(parent, entry.name));
  });
  const byName = new Map();
  for (const dir of dirs) {
    const manifestPath = join(dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    byName.set(manifest.name, { name: manifest.name, dir, manifest });
  }
  return byName;
}

// Workspace packages with a build script that `pkg` depends on.
function workspaceDeps(pkg) {
  const { dependencies, devDependencies, peerDependencies } = pkg.manifest;
  return Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies })
    .map((name) => workspaces.get(name))
    .filter((dep) => dep && dep !== pkg && dep.manifest.scripts?.build);
}

// The targets and everything they depend on, dependencies first.
function buildOrder(names) {
  const order = [];
  const seen = new Set();
  const visit = (pkg) => {
    if (seen.has(pkg.name)) return;
    seen.add(pkg.name);
    for (const dep of workspaceDeps(pkg)) visit(dep);
    order.push(pkg);
  };
  for (const name of names) visit(workspaces.get(name));
  return order;
}

// Why `pkg` needs a build, or undefined when its dist/ is up to date.
function staleReason(pkg) {
  const outputs = distOutputs(pkg);
  if (outputs.length === 0) return undefined;
  const missing = outputs.find((file) => !existsSync(file));
  if (missing) return `${relative(pkg.dir, missing)} is missing`;
  const builtAt = Math.min(...outputs.map(mtime));

  for (const dep of workspaceDeps(pkg)) {
    if (rebuilt.has(dep.name)) return `${dep.name} was rebuilt`;
    const depOutputs = distOutputs(dep).filter((file) => existsSync(file));
    if (depOutputs.some((file) => mtime(file) > builtAt)) {
      return `${dep.name} was built after it`;
    }
  }

  const sources = sourceFiles(pkg);
  if (!sources) return "git could not list its source files";
  const newer = sources.find((path) => {
    const file = join(pkg.dir, path);
    return existsSync(file) && mtime(file) > builtAt;
  });
  if (newer) return `${relative(repoRoot, join(pkg.dir, newer))} changed`;

  const listFile = join(pkg.dir, "dist", sourceListName);
  if (existsSync(listFile)) {
    const current = new Set(sources);
    const gone = readFileSync(listFile, "utf8")
      .split("\n")
      .find((path) => path && !current.has(path));
    if (gone) return `${relative(repoRoot, join(pkg.dir, gone))} was removed`;
  }
  return undefined;
}

// Writes the source list next to an up-to-date build, for the removal
// check above.
function recordSources(pkg) {
  if (distOutputs(pkg).length === 0) return;
  const sources = sourceFiles(pkg);
  if (!sources) return;
  const listFile = join(pkg.dir, "dist", sourceListName);
  const list = `${sources.join("\n")}\n`;
  if (!existsSync(listFile) || readFileSync(listFile, "utf8") !== list) {
    writeFileSync(listFile, list);
  }
}

// The files under dist/ that the manifest's entry points name.
function distOutputs(pkg) {
  const { exports, main, types, bin } = pkg.manifest;
  const paths = new Set();
  const collect = (value) => {
    if (typeof value === "string") paths.add(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(exports);
  collect(main);
  collect(types);
  collect(bin);
  return [...paths]
    .map((path) => resolve(pkg.dir, path))
    .filter((file) => relative(pkg.dir, file).startsWith("dist/"));
}

// Source paths relative to the package directory, or undefined when git
// can't list them.
function sourceFiles(pkg) {
  if (!sourceCache.has(pkg.name)) sourceCache.set(pkg.name, listSourceFiles(pkg));
  return sourceCache.get(pkg.name);
}

function listSourceFiles(pkg) {
  let listing;
  try {
    listing = execFileSync(
      "git",
      [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        "src",
        "package.json",
        "tsconfig*.json",
        "tsdown.config.*",
      ],
      { cwd: pkg.dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return undefined;
  }
  return (
    listing
      .split("\0")
      // A tracked file deleted from the working tree but not from the
      // index is still listed; leave it out so the removal check sees it.
      .filter((path) => path && !testFile.test(path) && existsSync(join(pkg.dir, path)))
      .concat(relative(pkg.dir, join(repoRoot, "package-lock.json")))
      .sort()
  );
}

function mtime(file) {
  return statSync(file).mtimeMs;
}

function fail(message) {
  console.error(`ensure-built: ${message}`);
  process.exit(1);
}
