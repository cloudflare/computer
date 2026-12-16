import { parse } from "acorn";

import type { CodemodeModuleRuntime } from "../../runtime/bridge";
import type { WorkspaceRuntimeCapability } from "../../runtime/capability";
import { assertNoErrorClasses, type CodemodeErrorDeclaration } from "../../runtime/codemode-error";
import {
  type CodemodeModule,
  type CodemodeModuleDefinition,
  codemodeModuleDefinition,
  isCodemodeModule,
} from "../../runtime/codemode-module";
import { assertExportNames, assertHostModuleExports } from "../../runtime/export-names";
import type {
  WorkspaceModule,
  WorkspaceModuleFactory,
  WorkspaceModuleFunctions,
  WorkspaceSourceModule,
  WorkspaceRuntimeLoader,
} from "../../runtime/types";
import { DURABLE_MODULE, durableRuntimeModule } from "./durable-runtime";

export type JavaScriptModuleMap = WorkspaceRuntimeLoader extends {
  load(code: { modules: infer Modules }): unknown;
}
  ? Modules
  : never;

const ENTRY_BASENAME = "__workspace_entry__.js";
const RUNNER_MODULE = "workspace-runtime-runner.js";
const CAPABILITIES_MODULE = "workspace-capabilities.js";
// Configured and host modules are stored once, here. The Loader
// resolves a bare import next to the importing file and has no
// node_modules lookup, so every import of one of them is rewritten to a
// relative path that points here. Relative paths are the only form both
// the legacy and the new Loader module registry resolve the same way.
const MODULES_DIRECTORY = "__modules__";
// Installed in every execution and backed by the Workspace. No module
// in the `modules` option may use these names.
const BUILT_IN_MODULES = ["node:fs", "node:fs/promises"] as const;

// Node.js built-ins the Dynamic Worker provides itself under
// `nodejs_compat`. They only compute: none reaches the network, the
// process, or a filesystem, so code imports them unchanged. Workerd has
// many more, but those either duplicate what the Workspace provides,
// such as `node:fs`, or are stubs that throw when called.
const NODE_MODULES = [
  "path",
  "path/posix",
  "url",
  "util",
  "util/types",
  "events",
  "buffer",
  "assert",
  "assert/strict",
  "string_decoder",
  "querystring",
  "stream",
  "stream/promises",
  "stream/web",
  "crypto",
  "zlib",
  "timers",
  "timers/promises",
  "async_hooks",
  "diagnostics_channel",
] as const;

/** Whether `flags` give a Dynamic Worker the Node.js built-ins. */
export function hasNodeModules(flags: readonly string[]): boolean {
  return flags.includes("nodejs_compat") || flags.includes("nodejs_compat_v2");
}

const TOP_LEVEL_NODE_MODULES = NODE_MODULES.filter((name) => !name.includes("/"))
  .map((name) => `\`node:${name}\``)
  .join(", ");

/** One markdown bullet listing the Node.js built-ins, for a model. */
export const NODE_MODULES_DESCRIPTION = `- Node.js built-ins: ${TOP_LEVEL_NODE_MODULES}, with subpaths such as \`node:stream/promises\`. Bare names such as \`path\` work too.`;

// The `node:` form of a Node.js built-in the backend allows, from either
// spelling, or undefined for anything else.
function nodeModule(specifier: string): string | undefined {
  const name = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  return NODE_MODULES.some((allowed) => allowed === name) ? `node:${name}` : undefined;
}
/** The scheme of host module specifiers unless the backend's `scheme` says otherwise. */
export const DEFAULT_SCHEME = "codemode";

const SCHEME = /^[a-z][a-z0-9-]*$/;
// Schemes the Workers runtime or URLs already give a meaning, such as
// `node:path` or `https://...`. Modules under one would shadow those, or
// be mistaken for them by the code that imports them.
const RESERVED_SCHEMES = new Set([
  "node",
  "cloudflare",
  "workerd",
  "http",
  "https",
  "ws",
  "wss",
  "ftp",
  "file",
  "data",
  "blob",
  "javascript",
]);

/**
 * Check a backend's `scheme`.
 *
 * @param scheme - The scheme, without its colon.
 * @throws When it is not a lowercase letter followed by lowercase letters,
 *   digits, or `-`, or is a scheme the runtime or URLs already use.
 */
export function assertScheme(scheme: string): void {
  if (typeof scheme !== "string" || !SCHEME.test(scheme)) {
    throw new Error(
      `CodemodeBackend scheme must be a lowercase letter followed by lowercase letters, digits, or "-", such as "codemode", not ${JSON.stringify(scheme)}.`,
    );
  }
  if (RESERVED_SCHEMES.has(scheme)) {
    throw new Error(
      `CodemodeBackend scheme ${JSON.stringify(scheme)} is reserved: the Workers runtime or URL parsing already gives it a meaning.`,
    );
  }
}

// A simple specifier under the scheme, such as `codemode:git`, or the
// scheme itself, `codemode`, for the root module. The scheme is checked
// first, so it has no characters a pattern treats specially.
function hostSpecifier(scheme: string): RegExp {
  return new RegExp(`^${scheme}(:[A-Za-z0-9][A-Za-z0-9._-]*)?$`);
}

/** The `modules` option, parsed once when the backend is constructed. */
export interface ParsedModules {
  readonly source: Readonly<Record<string, string>>;
  readonly host: ReadonlyMap<string, WorkspaceModuleFactory>;
  readonly codemode: ReadonlyMap<string, CodemodeModule>;
  /** One markdown bullet per importable module, for a model. */
  readonly description: string;
}

const FILESYSTEM_DESCRIPTION =
  "- `node:fs/promises` (also `node:fs`): the workspace's files. `readFile`, `writeFile`, `mkdir`, `rm`, `readdir`, `stat`, `lstat`, `readlink`, `symlink`, `chmod`, `access`, and `open`. `readFile` refuses a file larger than one capability call carries (1 MiB unless the host set another limit); for a larger one, `open` it and `read(buffer, offset, length, position)` any range, iterate its `readLines()` with `for await`, or stream it with the handle's `createReadStream({ start, end })` or `createReadStream(path, { start, end })` from `node:fs`, a web ReadableStream of bytes. Async only.";

/**
 * Parse the backend's `modules` option: split it into bundled source,
 * host module factories, and scoped host modules, check every
 * specifier and the export names of every object and codemode module,
 * and describe each module for a model. A factory's export names are
 * checked when the backend connects and it runs.
 *
 * @param modules - The modules passed to the backend.
 * @param scheme - The scheme host modules use, such as `codemode`.
 * @returns Source modules, host module factories, codemode modules, and
 *   their description.
 * @throws When a specifier or an object's export names are not allowed.
 *   The host configured the backend wrongly and no execution can use it.
 */
export function parseModules(
  modules: Readonly<Record<string, WorkspaceModule>>,
  scheme: string = DEFAULT_SCHEME,
): ParsedModules {
  const prefix = `${scheme}:`;
  const simple = hostSpecifier(scheme);
  const example = JSON.stringify(`${scheme}:git`);
  const source: Record<string, string> = Object.create(null);
  const host = new Map<string, WorkspaceModuleFactory>();
  const codemode = new Map<string, CodemodeModule>();
  const lines: Array<string | (() => string)> = [FILESYSTEM_DESCRIPTION];
  // Each error class code can import, by name, so two can't share one.
  const errorClasses = new Map<string, CodemodeErrorDeclaration>();
  for (const [specifier, module] of Object.entries(modules)) {
    const name = `\`${specifier}\``;
    if (BUILT_IN_MODULES.some((builtIn) => builtIn === specifier)) {
      throw new Error(`Module ${JSON.stringify(specifier)} is built in and cannot be replaced.`);
    }
    const sourceModule = sourceModuleOf(specifier, module);
    if (sourceModule !== undefined) {
      const { source: text, description } = sourceModule;
      if (specifier.startsWith(prefix)) {
        // Source the host provides under its own namespace, such as a facade over its host
        // modules that exports objects, which host modules can't. Same naming rule as theirs.
        if (!simple.test(specifier)) {
          throw new Error(
            `Module ${JSON.stringify(specifier)} must use a simple ${prefix}* name, such as ${example}.`,
          );
        }
        source[specifier] = text;
        lines.push(`- ${name}: ${description ?? "a library the host provides."}`);
        continue;
      }
      if (specifier.includes("/") || isInternalModuleName(specifier, scheme)) {
        throw new Error(`Module ${JSON.stringify(specifier)} uses a reserved module name.`);
      }
      source[specifier] = text;
      lines.push(`- ${name}: ${description ?? "a bundled library."}`);
      continue;
    }
    if (!simple.test(specifier)) {
      throw new Error(
        `Host module ${JSON.stringify(specifier)} must use a simple ${prefix}* name, such as ${example}.`,
      );
    }
    if (isCodemodeModule(module)) {
      assertExportNames(specifier, module.exports);
      for (const declaration of codemodeModuleDefinition(module)?.errors.values() ?? []) {
        const known = errorClasses.get(declaration.name);
        if (known !== undefined && known !== declaration) {
          throw new Error(
            `Host module ${JSON.stringify(specifier)} exports an error class named ${JSON.stringify(declaration.name)}, and another module exports a different one. Declare each error class once and export that one.`,
          );
        }
        errorClasses.set(declaration.name, declaration);
      }
      codemode.set(specifier, module);
      // A module from an older copy of this package lists no objects or error classes.
      const objects = new Set((module.objects as readonly string[] | undefined) ?? []);
      const errors = new Set((module.errors as readonly string[] | undefined) ?? []);
      const exports = module.exports
        .map(
          (key) =>
            `\`${key}\`${objects.has(key) ? " (an object)" : errors.has(key) ? " (an error class)" : ""}`,
        )
        .join(", ");
      lines.push(`- ${name}: ${module.description ?? `exports ${exports}.`}`);
      continue;
    }
    if (typeof module === "function") {
      host.set(specifier, module);
      lines.push(() => `- ${name}: ${module.description ?? "a host module."}`);
      continue;
    }
    if (module === null || typeof module !== "object" || Array.isArray(module)) {
      throw new Error(
        `Module ${JSON.stringify(specifier)} must be source text, an object of functions, or a factory.`,
      );
    }
    // SAFETY: Source given as an object has a string `source`, and was taken above.
    const functions = module as WorkspaceModuleFunctions;
    assertHostModuleExports(specifier, functions);
    assertNoErrorClasses(specifier, functions);
    host.set(specifier, () => functions);
    const exports = Object.keys(functions).map((key) => `\`${key}\``);
    lines.push(`- ${name}: exports ${exports.join(", ")}.`);
  }
  return {
    source,
    host,
    codemode,
    get description() {
      return lines.map((line) => (typeof line === "string" ? line : line())).join("\n");
    },
  };
}

// Source text, or source given with a description, or undefined for a
// host module. An object of functions can't have a string `source`, so
// the two can't be mistaken for each other.
function sourceModuleOf(
  specifier: string,
  module: WorkspaceModule,
): { source: string; description?: string } | undefined {
  if (typeof module === "string") return { source: module };
  if (
    module === null ||
    typeof module !== "object" ||
    typeof (module as { source?: unknown }).source !== "string"
  ) {
    return undefined;
  }
  // A key it doesn't take, such as a function, would otherwise be dropped without a word.
  for (const key of Object.keys(module)) {
    if (key !== "source" && key !== "description") {
      throw new Error(
        `Module ${JSON.stringify(specifier)} is source, so it can only have "source" and "description", not ${JSON.stringify(key)}.`,
      );
    }
  }
  const { source, description } = module as WorkspaceSourceModule;
  if (description !== undefined && typeof description !== "string") {
    throw new Error(`Module ${JSON.stringify(specifier)} description must be a string.`);
  }
  return description === undefined ? { source } : { source, description };
}

export { assertHostModuleExports };

export interface BuildModuleGraphOptions {
  source: string;
  cwd: string;
  capability: WorkspaceRuntimeCapability;
  configuredModules: Readonly<Record<string, string>>;
  /** Each host module's export names, by specifier. */
  hostModules: ReadonlyMap<string, readonly string[]>;
  /**
   * The descriptors of each codemode module's exported objects, without their state, by
   * specifier and export name. Every other export is a function.
   */
  hostObjects?: ReadonlyMap<string, ReadonlyMap<string, readonly object[]>>;
  /** Supplies error declarations and isolate wrappers for codemode exports. */
  codemodeModules?: ReadonlyMap<string, CodemodeModuleRuntime>;
  /** Host modules whose factory built no functions on this connection, so they are left out. */
  emptyHostModules?: ReadonlySet<string>;
  /** Whether the Dynamic Worker has the Node.js built-ins. */
  nodeModules: boolean;
  maxSourceBytes: number;
  maxCapabilityBytes: number;
  /** The most bytes a fetch response's buffering readers read. Defaults to `maxCapabilityBytes`. */
  maxFetchBufferBytes?: number;
  maxModules?: number;
  maxDepth?: number;
  /** The scheme host modules use. Defaults to `codemode`. */
  scheme?: string;
}

/**
 * Prepare the backend's source modules for the module directory, once
 * per backend handle: check what each one imports, and point its
 * imports under the module scheme, such as `codemode:*`, at the module
 * directory.
 *
 * A source module is stored beside the other configured modules rather
 * than beside the caller's files, so it may import them (those under
 * the module scheme by name too), host modules, and built-in modules,
 * but not Workspace files.
 *
 * @param sources - Source modules by specifier.
 * @param hostModules - The specifiers of the backend's host modules.
 * @param scheme - The scheme host modules use, such as `codemode`.
 * @returns Each source module, ready to store in the module directory.
 * @throws When a source module is not valid JavaScript, or imports a
 *   path that is not another configured module or a host module that is
 *   not configured.
 */
export function prepareSourceModules(
  sources: Readonly<Record<string, string>>,
  hostModules: ReadonlySet<string>,
  scheme: string = DEFAULT_SCHEME,
): Readonly<Record<string, string>> {
  const prepared: Record<string, string> = Object.create(null);
  for (const [specifier, source] of Object.entries(sources)) {
    let sites: ImportSite[];
    try {
      sites = importSites(source, { allowComputed: true });
    } catch (error) {
      throw new Error(`Configured module ${JSON.stringify(specifier)} is not valid JavaScript.`, {
        cause: error,
      });
    }
    const edits: ImportSite[] = [];
    for (const site of sites) {
      const imported = site.specifier;
      if (imported.startsWith(`${scheme}:`) || imported === scheme) {
        if (!hostModules.has(imported) && !Object.hasOwn(sources, imported)) {
          throw new Error(
            `Configured module ${JSON.stringify(specifier)} imports ${JSON.stringify(imported)}, which is not configured.`,
          );
        }
        // The new registry reads "codemode:x" as a URL with its own scheme, so
        // only the relative form finds the stored module.
        edits.push({ ...site, specifier: `./${imported}` });
        continue;
      }
      if (imported.startsWith(".") || imported.startsWith("/")) {
        const sibling = imported.startsWith("./") ? imported.slice(2) : undefined;
        if (sibling === undefined || !Object.hasOwn(sources, sibling)) {
          throw new Error(
            `Configured module ${JSON.stringify(specifier)} imports ${JSON.stringify(imported)}, which is not a configured module.`,
          );
        }
      }
    }
    prepared[specifier] = rewriteImports(source, edits);
  }
  return prepared;
}

export async function buildModuleGraph(options: BuildModuleGraphOptions) {
  const cwd = normalizePath(await options.capability.resolveConfined(options.cwd, true));
  const entryPath = `${cwd === "/" ? "" : cwd}/${ENTRY_BASENAME}`;
  const entryName = moduleName(entryPath);
  const modules: Record<string, string | { js?: string }> = Object.assign(Object.create(null), {
    [CAPABILITIES_MODULE]: capabilitiesModule(options.maxCapabilityBytes),
    [DURABLE_MODULE]: durableRuntimeModule(
      options.maxFetchBufferBytes ?? options.maxCapabilityBytes,
    ),
  });
  const seen = new Set<string>();
  let totalBytes = new TextEncoder().encode(options.source).byteLength;
  const maxModules = options.maxModules ?? 128;
  const maxDepth = options.maxDepth ?? 32;
  const scheme = options.scheme ?? DEFAULT_SCHEME;
  const storedName = (specifier: string) => `${MODULES_DIRECTORY}/${specifier}`;

  async function visit(path: string, source: string, depth: number): Promise<void> {
    if (depth > maxDepth) throw new Error(`Workspace JavaScript import depth exceeds ${maxDepth}.`);
    const name = moduleName(path);
    if (seen.has(name)) return;
    seen.add(name);
    if (seen.size > maxModules) {
      throw new Error(`Workspace JavaScript module graph exceeds ${maxModules} modules.`);
    }

    const edits: ImportSite[] = [];
    for (const site of importSites(source, { allowComputed: false })) {
      const specifier = site.specifier;
      if (BUILT_IN_MODULES.some((builtIn) => builtIn === specifier)) continue;
      if (
        options.hostModules.has(specifier) ||
        Object.hasOwn(options.configuredModules, specifier)
      ) {
        edits.push({ ...site, specifier: relativeSpecifier(name, storedName(specifier)) });
        continue;
      }
      // A bare name becomes its node: form, which both module registries
      // resolve as a built-in.
      const node = options.nodeModules ? nodeModule(specifier) : undefined;
      if (node !== undefined) {
        if (node !== specifier) edits.push({ ...site, specifier: node });
        continue;
      }
      if (specifier === CAPABILITIES_MODULE || specifier === DURABLE_MODULE) {
        throw new Error(`Module ${JSON.stringify(specifier)} is reserved for Workspace internals.`);
      }
      if (options.emptyHostModules?.has(specifier)) {
        throw new Error(
          `Module ${JSON.stringify(specifier)} exports nothing on this backend: its factory built no functions when the backend connected.`,
        );
      }
      if (specifier.startsWith(`${scheme}:`)) {
        throw new Error(
          `Module ${JSON.stringify(specifier)} is not configured. Add it to the backend's modules option.`,
        );
      }
      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        const absolute = specifier.startsWith("/");
        const resolved = absolute ? normalizePath(specifier) : resolveRelative(path, specifier);
        const childName = moduleName(resolved);
        if (isInternalModuleName(childName, scheme)) {
          throw new Error(
            `Module ${JSON.stringify(childName)} is reserved for Workspace internals.`,
          );
        }
        // The new registry resolves "/x" outside the Worker's bundle, so
        // an absolute import becomes a path relative to its importer.
        if (absolute) edits.push({ ...site, specifier: relativeSpecifier(name, childName) });
        if (seen.has(childName)) continue;
        const stat = await options.capability.stat(resolved);
        if (totalBytes + stat.size > options.maxSourceBytes) {
          throw new Error(
            `Workspace JavaScript module graph exceeds ${options.maxSourceBytes} source bytes.`,
          );
        }
        const child = await options.capability.readFile(resolved);
        totalBytes += new TextEncoder().encode(child).byteLength;
        if (totalBytes > options.maxSourceBytes) {
          throw new Error(
            `Workspace JavaScript module graph exceeds ${options.maxSourceBytes} source bytes.`,
          );
        }
        await visit(resolved, child, depth + 1);
        continue;
      }
      throw new Error(
        `Module ${JSON.stringify(specifier)} is not configured for the codemode backend.`,
      );
    }
    modules[name] = rewriteImports(source, edits);
  }

  assertDefaultExport(options.source);
  await visit(entryPath, options.source, 0);

  // node:* specifiers are resolved by name in both registries, so they
  // keep their exact keys.
  modules["node:fs/promises"] = { js: nodeFsPromisesModule() };
  modules["node:fs"] = { js: nodeFsModule() };

  const toCapabilities = relativeSpecifier(storedName("module"), CAPABILITIES_MODULE);
  for (const [specifier, names] of options.hostModules) {
    modules[storedName(specifier)] = {
      js: hostModule(
        toCapabilities,
        specifier,
        names,
        options.hostObjects?.get(specifier),
        options.codemodeModules?.get(specifier)?.definition,
      ),
    };
  }
  for (const [specifier, source] of Object.entries(options.configuredModules)) {
    modules[storedName(specifier)] = { js: source };
  }

  return { entryName, modules };
}

// The run's result comes from the entry module's default export, so a
// module without one would complete with nothing to show. Fail before
// loading it, and name any other exports, since a model that writes
// `export function main` meant one of them.
function assertDefaultExport(source: string): void {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const named: string[] = [];
  for (const node of ast.body) {
    if (node.type === "ExportDefaultDeclaration") return;
    if (node.type !== "ExportNamedDeclaration") continue;
    for (const specifier of node.specifiers) {
      const exported = specifier.exported;
      const name = exported.type === "Identifier" ? exported.name : String(exported.value);
      if (name === "default") return;
      named.push(name);
    }
    const declaration = node.declaration;
    if (declaration?.type === "VariableDeclaration") {
      for (const variable of declaration.declarations) {
        if (variable.id.type === "Identifier") named.push(variable.id.name);
      }
    } else if (declaration?.id) {
      named.push(declaration.id.name);
    }
  }
  const shape =
    'Put the work in `export default async function (input) { ... }`, or re-export one with `export { default } from "./main.js"`.';
  if (named.length === 0) {
    throw new Error(`The module has no default export, so there is nothing to run. ${shape}`);
  }
  const list = named.map((name) => `\`${name}\``);
  const exports =
    list.length === 1 ? list[0] : `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
  throw new Error(
    `The module exports ${exports} but no default, so there is nothing to run. ${shape}`,
  );
}

// An import written as a string literal, and where that literal sits in
// the source, quotes included.
interface ImportSite {
  readonly specifier: string;
  readonly start: number;
  readonly end: number;
}

// Every import, re-export, and dynamic import written as a string
// literal. Caller source must be fully analyzable, so a computed dynamic
// import is an error there. Configured modules may use one; it resolves
// at run time.
function importSites(source: string, options: { allowComputed: boolean }): ImportSite[] {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const found: ImportSite[] = [];
  walk(ast, (node) => {
    const item = node as {
      type?: string;
      source?: { type?: string; value?: unknown; start: number; end: number } | null;
    };
    if (
      item.type !== "ImportDeclaration" &&
      item.type !== "ExportNamedDeclaration" &&
      item.type !== "ExportAllDeclaration" &&
      item.type !== "ImportExpression"
    ) {
      return;
    }
    const literal = item.source;
    if (literal?.type === "Literal" && typeof literal.value === "string") {
      found.push({ specifier: literal.value, start: literal.start, end: literal.end });
    } else if (item.type === "ImportExpression" && !options.allowComputed) {
      throw new Error("Workspace JavaScript dynamic imports must use a string literal.");
    }
  });
  return found;
}

// Replace each edited import literal with its new specifier, working from
// the end so earlier positions stay valid.
function rewriteImports(source: string, edits: readonly ImportSite[]): string {
  let rewritten = source;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    rewritten = `${rewritten.slice(0, edit.start)}${JSON.stringify(edit.specifier)}${rewritten.slice(edit.end)}`;
  }
  return rewritten;
}

// The path from one module to another, starting with "./" or "../".
function relativeSpecifier(fromName: string, toName: string) {
  const from = directoryName(fromName).split("/").filter(Boolean);
  const to = toName.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) {
    common += 1;
  }
  const rest = to.slice(common).join("/");
  const up = from.length - common;
  return up === 0 ? `./${rest}` : `${"../".repeat(up)}${rest}`;
}

function walk(value: unknown, visit: (node: unknown) => void): void {
  if (value === null || typeof value !== "object") return;
  visit(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (Array.isArray(child)) for (const item of child) walk(item, visit);
    else walk(child, visit);
  }
}

function normalizePath(path: string) {
  if (!path.startsWith("/")) throw new Error("Workspace JavaScript paths must be absolute.");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function resolveRelative(importer: string, specifier: string) {
  const base = importer.slice(0, importer.lastIndexOf("/")) || "/";
  const parts = `${base}/${specifier}`.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return `/${resolved.join("/")}`;
}

function moduleName(path: string) {
  return path.replace(/^\/+/, "");
}

function directoryName(name: string) {
  const slash = name.lastIndexOf("/");
  return slash === -1 ? "" : name.slice(0, slash);
}

function isInternalModuleName(name: string, scheme: string) {
  return (
    name === CAPABILITIES_MODULE ||
    name === DURABLE_MODULE ||
    name === RUNNER_MODULE ||
    name === ENTRY_BASENAME ||
    name === MODULES_DIRECTORY ||
    name.startsWith(`${MODULES_DIRECTORY}/`) ||
    name.endsWith(`/${CAPABILITIES_MODULE}`) ||
    name.endsWith(`/${DURABLE_MODULE}`) ||
    name.endsWith(`/${RUNNER_MODULE}`) ||
    name.split("/").at(-1)?.startsWith(`${scheme}:`) === true
  );
}

/**
 * The generated modules every graph carries. A durable execution
 * compares them to tell whether the runtime changed under it.
 */
export function internalModuleSources(
  maxCapabilityBytes: number,
  maxFetchBufferBytes: number = maxCapabilityBytes,
): string[] {
  return [
    capabilitiesModule(maxCapabilityBytes),
    durableRuntimeModule(maxFetchBufferBytes),
    nodeFsPromisesModule(),
    nodeFsModule(),
  ];
}

function capabilitiesModule(maxCapabilityBytes: number) {
  const requestTooLargeMessage = `Workspace capability request exceeds ${maxCapabilityBytes} bytes.`;
  return `
    import { deliver, durable, failed, request, takeLog } from "${DURABLE_MODULE}";
    let host;
    // The most bytes of a stream one call carries, inside the request limit.
    const STREAM_BYTES = Math.max(1, Math.floor(${maxCapabilityBytes} / 2));
    // Numbers a run's stream and signal arguments, the same on every replay.
    let streamCount = 0;
    let signalCount = 0;
    const callKey = Symbol.for("cloudflare.workspace.runtime.call");
    const filesystemMethods = new Set([
      "readFile", "readFileBytes", "writeFile", "mkdir", "rm", "chmod",
      "symlink", "readlink", "readdir", "readdirWithFileTypes", "stat", "lstat", "exists",
      "readFileRange"
    ]);
    // Calls the Workers runtime refused because they ran at module scope.
    // The runner fails the run if any are left, even when the module
    // caught the error, since the work it asked for never happened.
    export const moduleScopeRefusals = [];
    export function install(value) {
      host = value;
      streamCount = 0;
      signalCount = 0;
      moduleScopeRefusals.length = 0;
      globalThis[callKey] = filesystemCall;
    }
    async function filesystemCall(namespace, method, args) {
      if (namespace !== "fs" || !filesystemMethods.has(method)) {
        throw new Error("The internal Workspace filesystem dispatcher only accepts node:fs operations");
      }
      return call(namespace, method, args);
    }
    // Arguments and results cross as real values through Workers RPC.
    // The host bridge measures and limits them; this early check only
    // spares an obviously oversized request the round trip.
    export async function call(namespace, method, args) {
      if (!host) throw new Error("Workspace capabilities are not installed");
      // A replayable run's calls can't carry a stream, so a stream passed to a codemode module
      // goes as a marker, and its chunks follow in calls of their own. No run's calls can carry
      // an AbortSignal, so one goes as a marker too, and its abort follows as a call.
      let streams;
      let signals;
      if (namespace.startsWith("host/")) {
        streams = durable() ? [] : undefined;
        signals = [];
        args = swapArguments(args, streams, signals);
      }
      if (approximateBytes(args) > ${maxCapabilityBytes}) {
        throw new Error(${JSON.stringify(requestTooLargeMessage)});
      }
      let payload;
      request();
      try {
        const sent = host.call(namespace + "." + method, args, takeLog());
        // After the call they belong to, so the host has made their streams.
        for (const [id, stream] of streams ?? []) void pump(id, stream);
        for (const [id, signal] of signals ?? []) forwardAbort(id, signal);
        payload = await sent;
      } catch (error) {
        failed();
        // A module is evaluated outside any request, and the runtime
        // refuses I/O there with an error about request handlers, which
        // this code doesn't have. Name the call and the fix instead.
        if (error instanceof Error && error.message.startsWith("Disallowed operation called within global scope")) {
          const name = namespace === "fs" ? "node:fs" : namespace.slice("host/".length);
          const refused = new Error(
            name + " " + method + " can't run at module scope, where the Workers runtime refuses I/O. " +
            "Call it from inside the default-exported function."
          );
          moduleScopeRefusals.push(refused);
          throw refused;
        }
        throw error;
      }
      // A replayable run sees responses in the order it first saw them.
      payload = await deliver(payload);
      if (payload.error !== undefined) {
        // A codemode error keeps its declared class or standard name, and its own properties.
        const name = payload.error.name;
        const declared = payload.error.class;
        const ErrorType = typeof declared === "string" ? errorClass(declared)
          : typeof name === "string" && Object.hasOwn(errorTypes, name) ? errorTypes[name] : Error;
        const error = new ErrorType(payload.error.message);
        if (payload.error.props !== undefined && payload.error.props !== null) {
          for (const [key, value] of Object.entries(payload.error.props)) {
            if (key !== "message" && key !== "stack") error[key] = value;
          }
        }
        if (payload.error.code !== undefined) error.code = payload.error.code;
        if (payload.error.path !== undefined) error.path = payload.error.path;
        throw error;
      }
      return payload.objects === undefined ? payload.result : reviveObjects(payload.result, payload.objects);
    }
    // A codemode module's objects arrive as markers, objects with one NUL-prefixed key,
    // with their refs listed beside the result. Each becomes a proxy whose
    // methods are host calls on that ref.
    const objectMarker = "\\u0000codemode";
    const errorTypes = { TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError };
    // The error classes host modules declare, by name: one class each, whichever module exports
    // or throws it, so \`instanceof\` works across modules. \`props\` are those its constructor sets.
    const errorClasses = new Map();
    export function errorClass(name, props = []) {
      let entry = errorClasses.get(name);
      if (entry === undefined) {
        const declared = new Set();
        const ErrorClass = class extends Error {
          constructor(message, values) {
            const given = values !== null && typeof values === "object" ? values : undefined;
            super(message, given !== undefined && "cause" in given ? { cause: given.cause } : undefined);
            for (const prop of declared) if (given?.[prop] !== undefined) this[prop] = given[prop];
          }
        };
        Object.defineProperty(ErrorClass, "name", { value: name });
        Object.defineProperty(ErrorClass.prototype, "name", { value: name, writable: true, configurable: true });
        entry = { ErrorClass, declared };
        errorClasses.set(name, entry);
      }
      for (const prop of props) entry.declared.add(prop);
      return entry.ErrorClass;
    }
    // An object a codemode module exports, built from its descriptors when the module is
    // evaluated. The first is the object; any others are objects in its fields.
    export function objectFrom(objects) {
      return reviveObjects({ [objectMarker]: 0 }, objects);
    }
    // Where an object's proxy keeps its fields, as the target's own properties.
    const objectTargets = new WeakMap();
    const inspectSymbol = Symbol.for("nodejs.util.inspect.custom");
    // Every proxy is made before any field is revived, so a field's marker can point at any
    // object in the response.
    function reviveObjects(value, objects) {
      const proxies = objects.map((object) =>
        objectProxy(String(object.ref), String(object.kind), object.members, object.fallback, object.methods),
      );
      const visit = (item) => {
        if (Array.isArray(item)) return item.map(visit);
        if (item === null || typeof item !== "object") return item;
        const prototype = Object.getPrototypeOf(item);
        if (prototype !== Object.prototype && prototype !== null) return item;
        const keys = Object.keys(item);
        if (keys.length === 1 && keys[0] === objectMarker && typeof item[objectMarker] === "number") {
          return proxies[item[objectMarker]];
        }
        const copy = {};
        for (const key of keys) {
          Object.defineProperty(copy, key, { value: visit(item[key]), enumerable: true, writable: true, configurable: true });
        }
        return copy;
      };
      objects.forEach((object, index) => {
        if (object.fields == null) return;
        const target = objectTargets.get(proxies[index]);
        for (const [key, field] of Object.entries(visit(object.fields))) {
          Object.defineProperty(target, key, { value: field, enumerable: true, writable: false, configurable: true });
        }
      });
      return visit(value);
    }
    // An object's fields are its values; its promises and streams are made the first time code
    // reads them, and work through host calls on \`@<op>:<member>\`. A call that would have waited
    // past its deadline answers to say so, and is made again. Callable members are functions on
    // \`@call:<member>\`, and iterators work through \`@iter\`, \`@next\` and \`@return\`. An object with a
    // fallback sends any other key but its own methods to it, as \`@any:\` with the key first. An
    // exported object lasts as long as the backend, so disposing it does nothing. Its fields are
    // its own properties, for \`in\`, \`Object.keys\`, spread and JSON; turning it or its functions
    // into a string, or inspecting them, describes them without a host call; and code can't
    // change any of them.
    function objectProxy(ref, kind, members, fallback, methodNames) {
      const exported = ref.includes("#export-");
      const target = Object.create(null);
      const describeObject = () => {
        let fields;
        try {
          fields = JSON.stringify(target);
        } catch {
          fields = "{ ... }";
        }
        return kind + " " + fields;
      };
      const toString = () => describeObject();
      Object.defineProperty(target, inspectSymbol, {
        value: (depth, options, inspect) =>
          depth < 0 || typeof inspect !== "function" ? "[" + kind + "]" : kind + " " + inspect({ ...target }, options),
      });
      // A method or callable as code sees it: described by its name, and read-only.
      const named = (label, fn) => {
        const description = "[Function: " + label + "]";
        // Unless a callable has a method named "name", which stays its method.
        if (!Object.getOwnPropertyDescriptor(fn, "name")?.enumerable) {
          Object.defineProperty(fn, "name", { value: label, configurable: true });
        }
        Object.defineProperty(fn, Symbol.toPrimitive, { value: () => description });
        Object.defineProperty(fn, inspectSymbol, { value: () => description });
        return Object.freeze(fn);
      };
      const readOnly = () => {
        throw new TypeError("An object from a host module is read-only.");
      };
      let released;
      const release = () => {
        released ??= Promise.resolve(host?.release(ref)).catch(() => undefined);
        return released;
      };
      const namespace = "host/" + ref;
      const disposedError = () => new Error("This object was disposed, so its methods can't be called.");
      const memberCall = async (op, key, args, waiting) => {
        for (;;) {
          if (released !== undefined) throw disposedError();
          const answer = await call(namespace, "@" + op + ":" + key, args);
          if (!waiting(answer)) return answer;
        }
      };
      const guarded = (op, args) =>
        released !== undefined ? Promise.reject(disposedError()) : call(namespace, op, args);
      // An async iterator of a host iterator's values. It starts on the first next(), and each
      // next() is one call, made one after another. Stopping early, with break or return(), or
      // a step that fails, closes it on the host.
      const iteratorFrom = (path, args) => {
        let id;
        let done = false;
        let queue = Promise.resolve();
        const step = async () => {
          if (done) return { done: true, value: undefined };
          id ??= (await guarded("@iter:" + path, args)).iterator;
          for (;;) {
            let answer;
            try {
              answer = await guarded("@next:" + path, [id]);
            } catch (error) {
              // A failed step ends the iterator, as a throw ends a generator, and closes it on the
              // host, which for await wouldn't.
              done = true;
              await guarded("@return:" + path, [id]).catch(() => {});
              throw error;
            }
            if (answer?.again === true) continue;
            if (answer?.done === true) {
              done = true;
              return { done: true, value: undefined };
            }
            return { done: false, value: answer.value };
          }
        };
        const finish = async (value) => {
          if (!done && id !== undefined) await guarded("@return:" + path, [id]);
          done = true;
          return { done: true, value };
        };
        const queued = (task) => {
          const result = queue.then(task);
          queue = result.catch(() => {});
          return result;
        };
        return {
          next: () => queued(step),
          return: (value) => queued(() => finish(value)),
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      };
      // A callable member is a function, with its methods and iterators as properties. \`base\` is
      // its name, or "*" for a fallback's member, whose key \`prefix\` puts first in the arguments.
      const callableFunction = (base, prefix, shape, label) => {
        const op = base === "*" ? "@any:" : "@call:" + base;
        const fn = (...args) => guarded(op, [...prefix, ...args]);
        for (const [name, memberKind] of Object.entries(shape?.members ?? {})) {
          const method =
            memberKind === "iterator"
              ? (...args) => iteratorFrom(base + "/" + name, [...prefix, ...args])
              : (...args) => guarded((base === "*" ? op : op + "/") + name, [...prefix, ...args]);
          Object.defineProperty(fn, name, { value: named(label + "." + name, method), enumerable: true });
        }
        return named(label, fn);
      };
      const label = (key) => kind + "." + key;
      const made = new Map();
      // Bytes code has received from each readable member, sent with every call that may open
      // one, so a host rebuilding this object after a restart knows where each stream resumes.
      // Replaying gives code the same bytes again, so the counts, and the calls, are the same.
      // Streams code cancelled go with them, so such a host knows nobody reads those any more.
      const received = Object.create(null);
      const cancelled = [];
      const delivered = () => ({ delivered: { ...received }, cancelled: [...cancelled] });
      const member = (key, kind) => {
        if (made.has(key)) return made.get(key);
        let value;
        if (kind?.kind === "callable") {
          value = callableFunction(key, [], kind, label(key));
        } else if (kind === "iterator") {
          value = named(label(key), (...args) => iteratorFrom(key, args));
        } else if (kind === "promise") {
          value = memberCall("await", key, [delivered()], (answer) => answer?.done === false).then((answer) => answer.value);
          // Rejects for code that awaits it, and isn't unhandled for code that doesn't.
          value.catch(() => {});
        } else if (kind === "readable") {
          value = new ReadableStream({
            async pull(controller) {
              const answer = await memberCall("read", key, [delivered()], (answer) => answer?.again === true);
              if (answer?.done === true) controller.close();
              else {
                received[key] = (received[key] ?? 0) + answer.chunk.byteLength;
                controller.enqueue(answer.chunk);
              }
            },
            cancel: (reason) => {
              if (released !== undefined) return undefined;
              if (!cancelled.includes(key)) cancelled.push(key);
              return call(namespace, "@cancel:" + key, [reason === undefined ? null : String(reason), delivered()]).then(() => undefined, () => undefined);
            },
          }, { highWaterMark: 0 }); // Read from the host only as code reads.
        } else if (kind === "writable") {
          const again = (answer) => answer?.again === true;
          value = new WritableStream({
            async write(chunk) {
              const bytes = toBytes(chunk);
              for (let at = 0; at < bytes.byteLength || at === 0; at += STREAM_BYTES) {
                await memberCall("write", key, [bytes.subarray(at, at + STREAM_BYTES)], again);
                if (bytes.byteLength === 0) break;
              }
            },
            close: () => memberCall("close", key, [], again).then(() => undefined),
            abort: (reason) => memberCall("abort", key, [reason === undefined ? null : String(reason)], again).then(() => undefined),
          });
        }
        made.set(key, value);
        return value;
      };
      const methods = new Map();
      const proxy = new Proxy(target, {
        get(target, key) {
          if (key === Symbol.dispose) return exported ? () => {} : () => void release();
          if (key === Symbol.asyncDispose) return exported ? async () => {} : release;
          if (key === Symbol.toPrimitive) return toString;
          if (key === inspectSymbol) return target[inspectSymbol];
          // Left alone so awaiting, logging or serializing a proxy doesn't call the host.
          if (typeof key !== "string" || key === "then" || key === "toJSON" || key === "constructor") {
            return undefined;
          }
          if (Object.hasOwn(target, key)) return target[key];
          // What String(), a template or "+" ask for, answered here rather than by the host.
          if (key === "toString" || key === "toLocaleString") return toString;
          if (key === "valueOf") return valueOf;
          if (members != null && Object.hasOwn(members, key)) return member(key, members[key]);
          // A method's name is an identifier, and one starting with "@" would name a member
          // operation, so it's no method. A fallback gets it as a key like any other.
          if (key.startsWith("@") && fallback == null) return undefined;
          let method = methods.get(key);
          if (method === undefined) {
            const viaFallback = fallback != null && !(methodNames ?? []).includes(key);
            method = !viaFallback
              ? named(label(key), (...args) => guarded(key, args))
              : fallback === "iterator"
                ? named(label(key), (...args) => iteratorFrom("*", [key, ...args]))
                : callableFunction("*", [key], fallback, label(key));
            methods.set(key, method);
          }
          return method;
        },
        set: readOnly,
        defineProperty: readOnly,
        deleteProperty: readOnly,
        setPrototypeOf: () => false,
      });
      const valueOf = () => proxy;
      objectTargets.set(proxy, target);
      return proxy;
    }
    function toBytes(chunk) {
      if (chunk instanceof Uint8Array) return chunk;
      if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
      if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (typeof chunk === "string") return new TextEncoder().encode(chunk);
      throw new TypeError("A stream to a host module takes bytes or strings.");
    }
    // Replaces each AbortSignal in a call's arguments with a marker, and with \`streams\` each
    // ReadableStream, collecting them to forward.
    function swapArguments(value, streams, signals, seen = new Set()) {
      if (value instanceof AbortSignal) {
        const id = "a" + ++signalCount;
        signals.push([id, value]);
        return { [signalMarker]: id };
      }
      if (streams !== undefined && value instanceof ReadableStream) {
        const id = "s" + ++streamCount;
        streams.push([id, value]);
        return { [streamMarker]: id };
      }
      if (value === null || typeof value !== "object" || value instanceof Uint8Array) return value;
      // A cycle is left as it is, for the size check to refuse with its own message.
      if (seen.has(value)) return value;
      if (Array.isArray(value)) {
        seen.add(value);
        const items = value.map((item) => swapArguments(item, streams, signals, seen));
        seen.delete(value);
        return items;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return value;
      seen.add(value);
      const copy = {};
      for (const key of Object.keys(value)) {
        Object.defineProperty(copy, key, { value: swapArguments(value[key], streams, signals, seen), enumerable: true, writable: true, configurable: true });
      }
      seen.delete(value);
      return copy;
    }
    const streamMarker = "\\u0000stream";
    const signalMarker = "\\u0000signal";
    // Sends a signal argument's abort, now if it has already happened.
    function forwardAbort(id, signal) {
      const send = () => {
        const reason = signal.reason;
        const message = reason instanceof Error ? reason.message : reason === undefined ? undefined : String(reason);
        call("signal", "abort", message === undefined ? [id] : [id, message]).catch(() => {});
      };
      if (signal.aborted) send();
      else signal.addEventListener("abort", send, { once: true });
    }
    // Sends a stream argument's chunks as \`stream.push\` calls, each once the host has room.
    async function pump(id, stream) {
      const push = async (chunk, failure) => {
        for (;;) {
          const answer = await call("stream", "push", failure === undefined ? [id, chunk] : [id, chunk, failure]);
          if (answer?.again !== true) return answer;
        }
      };
      let reader;
      try {
        reader = stream.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            await push(null);
            return;
          }
          const bytes = toBytes(value);
          for (let at = 0; at < bytes.byteLength; at += STREAM_BYTES) {
            if ((await push(bytes.subarray(at, at + STREAM_BYTES)))?.closed === true) {
              await reader.cancel().catch(() => {});
              return;
            }
          }
        }
      } catch (error) {
        await push(null, String(error?.message ?? error)).catch(() => {});
        await reader?.cancel(error).catch(() => {});
      }
    }
    function approximateBytes(value, seen = new Set()) {
      if (typeof value === "string") return value.length;
      if (value instanceof Uint8Array) return value.byteLength;
      if (!value || typeof value !== "object") return 8;
      if (seen.has(value)) throw new Error("Workspace capability request values must be acyclic.");
      seen.add(value);
      const entries = Array.isArray(value) ? value.map((item) => ["", item]) : Object.entries(value);
      const total = entries.reduce((sum, [key, item]) => sum + key.length + approximateBytes(item, seen), 8);
      seen.delete(value);
      return total;
    }
  `;
}

// Exports go through `export { local as name }` rather than
// `export const name`, so a reserved word such as `delete` still works
// as an export name. An exported object is built from its descriptors,
// which makes no host call, so importing the module does no I/O. An
// exported error class is made in the isolate, the same class for every
// module that exports it.
function hostModule(
  capabilitiesImport: string,
  specifier: string,
  names: readonly string[],
  objects: ReadonlyMap<string, readonly object[]> = new Map(),
  definition?: CodemodeModuleDefinition,
) {
  const namespace = JSON.stringify(`host/${specifier}`);
  const local = (name: string, index: number) => {
    const descriptors = objects.get(name);
    // Parsed as data: in an object literal, a "__proto__" key would set a prototype instead.
    if (descriptors !== undefined) {
      return `const fn${index} = objectFrom(JSON.parse(${JSON.stringify(JSON.stringify(descriptors))}));`;
    }
    const error = definition?.errors.get(name);
    if (error !== undefined) {
      return `const fn${index} = errorClass(${JSON.stringify(error.name)}, ${JSON.stringify(error.props)});`;
    }
    const invoke = `(...args) => call(${namespace}, ${JSON.stringify(name)}, args)`;
    const wrapper = definition?.wrappers?.get(name);
    return `const fn${index} = ${wrapper === undefined ? invoke : `(${wrapper})(${invoke})`};`;
  };
  const imports = [
    "call",
    ...(objects.size === 0 ? [] : ["objectFrom"]),
    ...(definition?.errors.size ? ["errorClass"] : []),
  ];
  return `
    import { ${imports.join(", ")} } from ${JSON.stringify(capabilitiesImport)};
    ${names.map(local).join("\n")}
    export { ${names.map((name, index) => `fn${index} as ${name}`).join(", ")} };
  `;
}

// What both node:fs modules need to make capability calls and read
// files by range.
function nodeFsCallSource() {
  return `
    const callKey = Symbol.for("cloudflare.workspace.runtime.call");
    const invoke = (method, args) => {
      const call = globalThis[callKey];
      if (!call) throw new Error("Workspace filesystem capability is not installed");
      return call("fs", method, args);
    };
    const fsError = (code, description, syscall, path) => {
      const error = new Error(code + ": " + description + ", " + syscall + " '" + path + "'");
      error.code = code;
      error.syscall = syscall;
      error.path = path;
      return error;
    };
    const rangeError = (message) => {
      const error = new RangeError(message);
      error.code = "ERR_OUT_OF_RANGE";
      return error;
    };
    // How many bytes a stream asks for at a time, as Node's do. The host
    // answers with at most what one call carries.
    const STREAM_CHUNK_BYTES = 64 * 1024;
    // A stream of a file's bytes from \`start\`, up to \`end\` (exclusive) if
    // given, read a range at a time as code reads it. \`before\` runs before
    // each read, \`advance\` hears how far each chunk went, and \`finish\` runs
    // once, when the stream ends, fails or is cancelled.
    function rangeStream(path, start, end, chunkBytes, { before, advance, finish } = {}) {
      // \`start\` may be a promise, for a stream that starts where reads still
      // running leave off.
      let position;
      const begun = Promise.resolve(start).then((at) => {
        position = at;
      });
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        finish?.();
      };
      return new ReadableStream({
        async pull(controller) {
          try {
            await begun;
            before?.();
            const want = end === undefined ? chunkBytes : Math.min(chunkBytes, end - position);
            const bytes = want <= 0 ? new Uint8Array() : await invoke("readFileRange", [path, position, want]);
            if (bytes.byteLength === 0) {
              done();
              controller.close();
              return;
            }
            position += bytes.byteLength;
            advance?.(bytes.byteLength);
            controller.enqueue(bytes);
          } catch (error) {
            done();
            throw error;
          }
        },
        cancel: done,
      }, { highWaterMark: 0 });
    }
    // Checks a createReadStream's options, as Node does. \`end\` is
    // inclusive, as in Node, and comes back exclusive, or undefined for the
    // end of the file.
    function streamWindow(options) {
      const settings = typeof options === "string" ? { encoding: options } : options ?? {};
      if (settings.encoding !== undefined && settings.encoding !== null) {
        throw new TypeError("Workspace node:fs createReadStream gives bytes only; decode them with a TextDecoderStream.");
      }
      const start = settings.start;
      if (start !== undefined && (!Number.isSafeInteger(start) || start < 0)) {
        throw rangeError('The value of "start" is out of range. It must be a non-negative integer. Received ' + String(start));
      }
      const end = settings.end ?? Infinity;
      if (end !== Infinity && (!Number.isSafeInteger(end) || end < (start ?? 0))) {
        throw rangeError('The value of "end" is out of range. It must be >= ' + (start ?? 0) + ". Received " + String(end));
      }
      const chunkBytes = settings.highWaterMark ?? STREAM_CHUNK_BYTES;
      if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) {
        throw rangeError('The value of "highWaterMark" is out of range. It must be a positive integer. Received ' + String(chunkBytes));
      }
      return { start, end: end === Infinity ? undefined : end + 1, chunkBytes, autoClose: settings.autoClose !== false };
    }
  `;
}

function nodeFsPromisesModule() {
  return `${nodeFsCallSource()}
    const encoding = (options) => typeof options === "string" ? options : options?.encoding;
    export const readFile = (path, options) => {
      const requested = encoding(options);
      if (requested === undefined || requested === null) return invoke("readFileBytes", [path]);
      if (requested === "utf8" || requested === "utf-8") return invoke("readFile", [path]);
      return Promise.reject(new TypeError("Workspace node:fs readFile supports only utf8 encoding"));
    };
    export const writeFile = (path, data, options) => invoke("writeFile", [path, data, options]);
    export const mkdir = (path, options) => invoke("mkdir", [path, options]);
    export const rm = (path, options) => invoke("rm", [path, options]);
    export const chmod = (path, mode) => invoke("chmod", [path, mode]);
    export const symlink = (target, path) => invoke("symlink", [target, path]);
    export const readlink = (path) => invoke("readlink", [path]);
    export const readdir = async (path = ".", options) => {
      if (!options?.withFileTypes) return invoke("readdir", [path]);
      const entries = await invoke("readdirWithFileTypes", [path]);
      return entries.map((entry) => dirent(entry.name, entry));
    };
    export const stat = async (path) => stats(await invoke("stat", [path]));
    export const lstat = async (path) => stats(await invoke("lstat", [path]));
    export const access = async (path) => {
      if (!await invoke("exists", [path])) {
        const error = new Error("ENOENT: no such file or directory, access '" + path + "'");
        error.code = "ENOENT";
        error.path = path;
        throw error;
      }
    };
    function stats(value) {
      return Object.assign({}, value, {
        isFile: () => value.isFile,
        isDirectory: () => value.isDirectory,
        isSymbolicLink: () => value.isSymbolicLink,
      });
    }
    function dirent(name, value) {
      return {
        name,
        isFile: () => value.isFile,
        isDirectory: () => value.isDirectory,
        isSymbolicLink: () => value.isSymbolicLink,
      };
    }
    // Reads into \`target\` from \`position\` until it's full or the file ends,
    // one range call at a time. Range calls move bytes as a stream does, so
    // they don't spend the run's capability call budget.
    async function readRange(path, target, position) {
      let done = 0;
      while (done < target.byteLength) {
        const bytes = await invoke("readFileRange", [path, position + done, target.byteLength - done]);
        if (bytes.byteLength === 0) break;
        target.set(bytes, done);
        done += bytes.byteLength;
      }
      return done;
    }
    const asPosition = (value) => {
      if (value === undefined || value === null || value === -1 || value === -1n) return null;
      const number = typeof value === "bigint" ? Number(value) : value;
      if (!Number.isSafeInteger(number) || number < 0) {
        throw rangeError('The value of "position" is out of range. It must be a non-negative integer. Received ' + String(value));
      }
      return number;
    };
    const isOptions = (value) => {
      if (value === undefined || value === null) return true;
      if (typeof value !== "object" || ArrayBuffer.isView(value)) return false;
      const prototype = Object.getPrototypeOf(value);
      return prototype === Object.prototype || prototype === null;
    };
    const invalidBuffer = () => {
      const error = new TypeError('The "buffer" argument must be an instance of Buffer, TypedArray, or DataView.');
      error.code = "ERR_INVALID_ARG_TYPE";
      return error;
    };
    let nextFd = 3;
    // A read-only handle on a file, read by range. Like a Node file
    // descriptor it reads the file as it is now: a write between two reads
    // shows in the second. Unlike one, it follows the path, so a file
    // replaced at that path is the one read next.
    function fileHandle(path) {
      let position = 0;
      let closed = false;
      // Everything that reads from the handle's position takes turns: reads
      // without a position, readFile, and the start of a stream. Each starts
      // where the last left off.
      let turn = Promise.resolve();
      const inTurn = (work) => {
        const run = turn.then(work);
        turn = run.catch(() => undefined);
        return run;
      };
      // Set while one of the handle's streams is open, as Node locks one.
      let locked = false;
      const ensureOpen = (syscall) => {
        if (closed) throw fsError("EBADF", "bad file descriptor", syscall, path);
      };
      const ensureReadable = (syscall) => {
        ensureOpen(syscall);
        if (locked) {
          const error = new TypeError("Invalid state: The FileHandle is locked by an open stream.");
          error.code = "ERR_INVALID_STATE";
          throw error;
        }
      };
      // A stream from \`start\`, or from the handle's position, moving it on.
      const handleStream = (start, end, chunkBytes, autoClose) => {
        locked = true;
        // Once it's made, the lock keeps other reads out until it's done.
        return rangeStream(path, start ?? inTurn(() => position), end, chunkBytes, {
          before: () => ensureOpen("read"),
          advance: start === undefined ? (bytes) => { position += bytes; } : undefined,
          finish: () => {
            locked = false;
            if (autoClose) void handle.close();
          },
        });
      };
      const handle = {
        fd: nextFd++,
        // read(), read(options), read(buffer, options) or
        // read(buffer, offset, length, position), as in Node.
        async read(bufferOrOptions, offsetOrOptions, length, at) {
          ensureReadable("read");
          let buffer = bufferOrOptions;
          let offset = offsetOrOptions;
          if (!ArrayBuffer.isView(buffer)) {
            if (!isOptions(buffer)) throw invalidBuffer();
            const options = buffer ?? {};
            buffer = options.buffer ?? new Uint8Array(16384);
            if (!ArrayBuffer.isView(buffer)) throw invalidBuffer();
            offset = options.offset;
            length = options.length;
            at = options.position;
          } else if (offset !== null && typeof offset === "object") {
            ({ offset, length, position: at } = offset);
          }
          const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
          offset ??= 0;
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.byteLength) {
            throw rangeError('The value of "offset" is out of range. It must be >= 0 && <= ' + bytes.byteLength + ". Received " + String(offset));
          }
          length ??= bytes.byteLength - offset;
          if (!Number.isSafeInteger(length) || length < 0 || length > bytes.byteLength - offset) {
            throw rangeError('The value of "length" is out of range. It must be >= 0 && <= ' + (bytes.byteLength - offset) + ". Received " + String(length));
          }
          const target = bytes.subarray(offset, offset + length);
          const explicit = asPosition(at);
          if (explicit !== null) {
            return { bytesRead: length === 0 ? 0 : await readRange(path, target, explicit), buffer };
          }
          // A read without a position moves the handle's on, as in Node.
          const bytesRead = await inTurn(async () => {
            const read = length === 0 ? 0 : await readRange(path, target, position);
            position += read;
            return read;
          });
          return { bytesRead, buffer };
        },
        async stat() {
          ensureOpen("fstat");
          return stats(await invoke("stat", [path]));
        },
        // Reads from the handle's position to the end of the file, moving
        // the position on, as bytes or, given "utf8", text.
        async readFile(options) {
          ensureReadable("read");
          const requested = encoding(options);
          if (requested !== undefined && requested !== null && requested !== "utf8" && requested !== "utf-8") {
            throw new TypeError("Workspace node:fs readFile supports only utf8 encoding");
          }
          const chunks = [];
          let size = 0;
          await inTurn(async () => {
            for (;;) {
              const bytes = await invoke("readFileRange", [path, position, STREAM_CHUNK_BYTES]);
              if (bytes.byteLength === 0) break;
              chunks.push(bytes);
              size += bytes.byteLength;
              position += bytes.byteLength;
            }
          });
          const all = new Uint8Array(size);
          let at = 0;
          for (const chunk of chunks) {
            all.set(chunk, at);
            at += chunk.byteLength;
          }
          return requested === undefined || requested === null ? all : new TextDecoder().decode(all);
        },
        // The file's lines as an async iterable of strings, split at \\n,
        // \\r\\n or \\r, as Node's readline does. It takes createReadStream's
        // options and, like it, closes the handle when it's done unless
        // \`autoClose\` is false. Not a readline.Interface: use \`for await\`.
        readLines(options) {
          const { encoding: lineEncoding, ...rest } = typeof options === "string" ? { encoding: options } : options ?? {};
          if (lineEncoding !== undefined && lineEncoding !== null && lineEncoding !== "utf8" && lineEncoding !== "utf-8") {
            throw new TypeError("Workspace node:fs readLines supports only utf8 encoding");
          }
          const stream = handle.createReadStream(rest);
          return (async function* () {
            const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
            let pending = "";
            let ended = false;
            try {
              while (!ended) {
                const { value, done } = await reader.read();
                if (done) ended = true;
                else pending += value;
                for (;;) {
                  const at = pending.search(/[\\r\\n]/);
                  if (at === -1) break;
                  // A \\r at the end may be half of a \\r\\n still to come.
                  if (pending[at] === "\\r" && at === pending.length - 1 && !ended) break;
                  const width = pending[at] === "\\r" && pending[at + 1] === "\\n" ? 2 : 1;
                  yield pending.slice(0, at);
                  pending = pending.slice(at + width);
                }
              }
              if (pending.length > 0) yield pending;
            } finally {
              await reader.cancel().catch(() => undefined);
            }
          })();
        },
        // A web ReadableStream of the file's bytes, from \`start\` or else the
        // handle's position, which it then moves on. It closes the handle when
        // it's done unless \`autoClose\` is false.
        createReadStream(options) {
          ensureReadable("read");
          const { start, end, chunkBytes, autoClose } = streamWindow(options);
          return handleStream(start, end, chunkBytes, autoClose);
        },
        // Reads from the handle's position to the end of the file, moving
        // the position on as it goes. It leaves the handle open.
        readableWebStream() {
          ensureReadable("read");
          return handleStream(undefined, undefined, STREAM_CHUNK_BYTES, false);
        },
        async close() {
          closed = true;
          handle.fd = -1;
        },
        [Symbol.asyncDispose]() {
          return handle.close();
        },
      };
      return handle;
    }
    // Opens a file for reading by range: its handle's \`read\` takes a
    // position, and \`readableWebStream()\` streams it. Neither is bounded by
    // the size \`readFile\` is.
    export const open = async (path, flags = "r", mode) => {
      if (typeof flags === "function" || typeof mode === "function") {
        throw new TypeError("Workspace node:fs open returns a promise; it doesn't take a callback.");
      }
      if (flags !== "r" && flags !== 0 && flags !== undefined && flags !== null) {
        throw new TypeError('Workspace node:fs open supports only the "r" flag, for reading.');
      }
      const info = await invoke("stat", [path]);
      if (info.isDirectory) throw fsError("EISDIR", "illegal operation on a directory", "open", path);
      return fileHandle(path);
    };
    const promises = { readFile, writeFile, mkdir, rm, chmod, symlink, readlink, readdir, stat, lstat, access, open };
    export default promises;
  `;
}

// node:fs is node:fs/promises plus createReadStream, which gives a web
// ReadableStream of bytes rather than a Node stream: \`for await\` and
// \`pipeTo\` both read it.
function nodeFsModule() {
  return `${nodeFsCallSource()}
    import nodeFsPromises from "node:fs/promises";
    export * from "node:fs/promises";
    export const createReadStream = (path, options) => {
      const { start, end, chunkBytes } = streamWindow(options);
      return rangeStream(path, start ?? 0, end, chunkBytes);
    };
    export { nodeFsPromises as promises };
    export default { ...nodeFsPromises, promises: nodeFsPromises, createReadStream };
  `;
}
