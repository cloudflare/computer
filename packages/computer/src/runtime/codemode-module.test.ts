import { describe, expect, it } from "vitest";

import { codemodeError } from "./codemode-error";
import {
  callable,
  codemodeMemberKind,
  codemodeModuleDefinition,
  codemodeObjectInfo,
  createCodemodeModule,
  isCodemodeModule,
  iterable,
} from "./codemode-module";
import { isUnsafeToRepeat, unsafeToRepeat } from "./replay-safety";

describe("createCodemodeModule", () => {
  describe("define", () => {
    it("returns a constructor that builds the object and remembers its kind and state", () => {
      const jobs = createCodemodeModule();
      const Job = jobs.define("Job", ({ id }: { id: string }) => ({
        start: async () => `started ${id}`,
      }));
      const job = Job({ id: "j1" });
      expect(Job.kind).toBe("Job");
      expect(typeof job.start).toBe("function");
      expect(codemodeObjectInfo(job)).toMatchObject({ kind: "Job", state: { id: "j1" } });
    });

    it("keeps the tag out of the object's own enumerable keys", () => {
      const jobs = createCodemodeModule();
      const Job = jobs.define("Job", () => ({ start: async () => null }));
      expect(Object.keys(Job({}))).toEqual(["start"]);
    });

    it("tells which module an object belongs to", () => {
      const a = createCodemodeModule();
      const b = createCodemodeModule();
      const A = a.define("Thing", () => ({ go: async () => null }));
      const B = b.define("Thing", () => ({ go: async () => null }));
      expect(codemodeObjectInfo(A({}))?.owner).toBe(
        codemodeModuleDefinition(a.module({ x: async () => null }))?.owner,
      );
      expect(codemodeObjectInfo(A({}))?.owner).not.toBe(codemodeObjectInfo(B({}))?.owner);
    });

    it("refuses a kind defined twice", () => {
      const jobs = createCodemodeModule();
      jobs.define("Job", () => ({}));
      expect(() => jobs.define("Job", () => ({}))).toThrow(/already defines "Job"/);
    });

    it("refuses a kind that isn't a non-empty string without # or .", () => {
      const jobs = createCodemodeModule();
      for (const kind of ["", "a#b", "a.b", 42 as unknown as string]) {
        expect(() => jobs.define(kind, () => ({}))).toThrow(/kind/);
      }
    });

    it("refuses a builder that returns something other than an object", () => {
      const jobs = createCodemodeModule();
      const Bad = jobs.define("Bad", () => null as never);
      expect(() => Bad({})).toThrow(/must return an object/);
    });

    it("returns null info for anything that isn't a defined object", () => {
      expect(codemodeObjectInfo({})).toBeUndefined();
      expect(codemodeObjectInfo(null)).toBeUndefined();
      expect(codemodeObjectInfo("x")).toBeUndefined();
    });
  });

  describe("context", () => {
    it("stores connection and scoped contexts in order", () => {
      const browser = createCodemodeModule();
      const create = () => "client";
      const start = () => "session";
      const dispose = () => undefined;
      browser.context("client", create);
      browser.context("session", start, { scoped: true, dispose });
      const definition = codemodeModuleDefinition(browser.module({ open: async () => null }));
      expect(definition?.contexts).toEqual([
        { name: "client", create, scoped: false, dispose: undefined },
        { name: "session", create: start, scoped: true, dispose },
      ]);
    });

    it("refuses a name used twice", () => {
      const browser = createCodemodeModule();
      browser.context("session", () => 1);
      expect(() => browser.context("session", () => 2, { scoped: true })).toThrow(
        /already has a context named "session"/,
      );
    });

    it("refuses a name ctx already uses", () => {
      const browser = createCodemodeModule();
      for (const name of [
        "callId",
        "signal",
        "deadline",
        "execution",
        "interrupt",
        "access",
        "resolvePath",
      ]) {
        expect(() => browser.context(name, () => 1)).toThrow(/reserved/);
      }
    });

    it("refuses a name that isn't an identifier", () => {
      const browser = createCodemodeModule();
      expect(() => browser.context("not ok", () => 1)).toThrow(/identifier/);
    });

    it("refuses a create that isn't a function", () => {
      const browser = createCodemodeModule();
      expect(() => browser.context("x", "nope" as never)).toThrow(/function/);
    });
  });

  describe("module", () => {
    it("returns a frozen, marked module listing its exports and description", () => {
      const jobs = createCodemodeModule({ description: "Build jobs." });
      const module = jobs.module({ createJob: async () => null, listJobs: async () => [] });
      expect(isCodemodeModule(module)).toBe(true);
      expect(Object.isFrozen(module)).toBe(true);
      expect(module.exports).toEqual(["createJob", "listJobs"]);
      expect(module.description).toBe("Build jobs.");
    });

    it("keeps a function exported as __proto__ as its own function", () => {
      const proto = async () => "proto";
      const module = createCodemodeModule().module({ ["__proto__"]: proto });
      const functions = codemodeModuleDefinition(module)?.functions ?? {};
      expect(module.exports).toEqual(["__proto__"]);
      expect(Object.hasOwn(functions, "__proto__")).toBe(true);
      expect(Object.getOwnPropertyDescriptor(functions, "__proto__")?.value).toBe(proto);
    });

    it("refuses export names a host module can't use", () => {
      expect(() => createCodemodeModule().module({})).toThrow(/must export a function/);
      expect(() => createCodemodeModule().module({ default: async () => null })).toThrow(
        /JavaScript identifier/,
      );
      expect(() => createCodemodeModule().module({ go: "nope" as never })).toThrow(
        /must be a function/,
      );
    });

    it("refuses a second module from the same builder", () => {
      const jobs = createCodemodeModule();
      jobs.module({ a: async () => null });
      expect(() => jobs.module({ b: async () => null })).toThrow(/already made its module/);
    });

    it("allows a second module from a named builder", () => {
      const jobs = createCodemodeModule({ name: "jobs" });
      jobs.module({ a: async () => null });
      expect(() => jobs.module({ b: async () => null })).not.toThrow();
    });

    it("exports objects beside functions, listing every name and which are objects", () => {
      const tools = createCodemodeModule();
      const Server = tools.define("Server", ({ name }: { name: string }) => ({
        ping: async () => name,
      }));
      const module = tools.module({ github: Server({ name: "github" }), help: async () => "" });
      expect(module.exports).toEqual(["github", "help"]);
      expect(module.objects).toEqual(["github"]);
      const definition = codemodeModuleDefinition(module);
      expect(Object.keys(definition?.functions ?? {})).toEqual(["help"]);
      expect(definition?.objects).toEqual([
        { name: "github", kind: "Server", state: { name: "github" } },
      ]);
    });

    it("keeps an exported object's state as it was when the module was made", () => {
      const tools = createCodemodeModule();
      const Server = tools.define("Server", (state: { names: string[] }) => ({
        ping: async () => state.names.join(),
      }));
      const state = { names: ["a"] };
      const definition = codemodeModuleDefinition(tools.module({ main: Server(state) }));
      state.names.push("b");
      expect(definition?.objects[0]?.state).toEqual({ names: ["a"] });
    });

    it("lists no objects for a module of functions", () => {
      const module = createCodemodeModule().module({ go: async () => null });
      expect(module.objects).toEqual([]);
      expect(codemodeModuleDefinition(module)?.objects).toEqual([]);
    });

    it("refuses an exported object from another module", () => {
      const other = createCodemodeModule();
      const Thing = other.define("Thing", () => ({ go: async () => null }));
      expect(() => createCodemodeModule().module({ thing: Thing({}) })).toThrow(
        /export "thing" is an object from another module/,
      );
    });

    it("refuses an export that is neither a function nor a defined object", () => {
      expect(() =>
        createCodemodeModule().module({ plain: { go: async () => null } as never }),
      ).toThrow(/must be a function or an object this module defines/);
    });

    it("refuses an exported object whose kind has a disposer", () => {
      const tools = createCodemodeModule();
      const Session = tools.define("Session", () => ({
        go: async () => null,
        [Symbol.asyncDispose]: async () => undefined,
      }));
      expect(() => tools.module({ session: Session({}) })).toThrow(
        /export "session" can't have a disposer/,
      );
    });

    it("refuses an exported object whose state the journal can't keep", () => {
      const tools = createCodemodeModule();
      const Server = tools.define("Server", (_state: { at: URL }) => ({ go: async () => null }));
      expect(() => tools.module({ main: Server({ at: new URL("https://example.test") }) })).toThrow(
        /state must be serializable/,
      );
    });

    it("exports error classes beside its functions, without making them host calls", () => {
      const ToolError = codemodeError("ToolError", { props: ["code"] });
      const help = async () => "help";
      const module = createCodemodeModule().module({ help, ToolError, Failure: ToolError });
      expect(module.exports).toEqual(["help", "ToolError", "Failure"]);
      expect(module.errors).toEqual(["ToolError", "Failure"]);
      const definition = codemodeModuleDefinition(module);
      expect(definition?.functions).toEqual({ help });
      expect(definition?.errors).toEqual(
        new Map([
          ["ToolError", { name: "ToolError", props: ["code"] }],
          ["Failure", { name: "ToolError", props: ["code"] }],
        ]),
      );
    });

    it("refuses an Error class that codemodeError() didn't make", () => {
      class PlainError extends Error {}
      for (const [name, value] of [
        ["PlainError", PlainError],
        ["Error", Error],
        ["TypeError", TypeError],
      ] as const) {
        expect(() =>
          createCodemodeModule().module({ go: async () => null, [name]: value as never }),
        ).toThrow(
          `Host module "createCodemodeModule()" export ${JSON.stringify(name)} is an Error class that codemodeError() didn't make. Declare it with codemodeError(), so code gets the class instead of a function that fails.`,
        );
      }
    });

    it("has no error classes unless it exports one", () => {
      const definition = codemodeModuleDefinition(
        createCodemodeModule().module({ go: async () => null }),
      );
      expect(definition?.errors.size).toBe(0);
    });

    it("shares the builder's kinds with its module", () => {
      const jobs = createCodemodeModule();
      const Job = jobs.define("Job", () => ({ start: async () => null }));
      const definition = codemodeModuleDefinition(jobs.module({ a: async () => null }));
      expect(definition?.kinds.get("Job")).toBeTypeOf("function");
      expect(Job.kind).toBe("Job");
    });
  });

  describe("callable", () => {
    it("makes a member that is a method with methods of its own", () => {
      const list = callable(async () => "page", { all: async () => "all" });
      expect(codemodeMemberKind(list)).toBe("callable");
    });

    it("refuses a call that isn't a function", () => {
      expect(() => callable("nope" as never)).toThrow(/callable\(\) takes a function/);
    });

    it("refuses a sub-member that isn't a method", () => {
      expect(() => callable(async () => null, { all: "nope" as never })).toThrow(
        /member "all" must be a method/,
      );
    });

    it("refuses a method named then, which would make the function awaitable", () => {
      // The test makes a thenable on purpose, to check that callable() refuses it.
      // oxlint-disable-next-line unicorn/no-thenable
      expect(() => callable(async () => null, { then: async () => null })).toThrow(
        /member "then" would make the function awaitable/,
      );
    });

    it("refuses a sub-member that isn't named like an identifier", () => {
      expect(() => callable(async () => null, { "not-ok": async () => null })).toThrow(
        /member "not-ok" must be named like a JavaScript identifier/,
      );
    });
  });

  describe("iterable", () => {
    it("makes a member, which a callable can hold beside its methods", () => {
      const pages = iterable({ start: () => 0, next: async () => ({ done: true }) });
      expect(codemodeMemberKind(pages)).toBe("iterator");
      expect(codemodeMemberKind(callable(async () => null, { pages }))).toBe("callable");
    });

    it("keeps an unsafeToRepeat() mark on its steps", () => {
      const pages = iterable({
        start: unsafeToRepeat(async () => 0) as never,
        next: unsafeToRepeat(async () => ({ done: true as const })) as never,
        close: async () => undefined,
      }) as unknown as { start: unknown; next: unknown; close: unknown };
      expect([pages.start, pages.next, pages.close].map(isUnsafeToRepeat)).toEqual([
        true,
        true,
        false,
      ]);
    });

    it("refuses a definition without start and next functions", () => {
      expect(() => iterable({ start: () => 0 } as never)).toThrow(/start and next functions/);
      expect(() =>
        iterable({ start: () => 0, next: async () => ({ done: true }), close: 1 as never }),
      ).toThrow(/close must be a function/);
    });
  });

  describe("isCodemodeModule", () => {
    it("only accepts what module() returns", () => {
      expect(isCodemodeModule({})).toBe(false);
      expect(isCodemodeModule(null)).toBe(false);
      expect(isCodemodeModule(() => null)).toBe(false);
      expect(isCodemodeModule({ exports: ["a"] })).toBe(false);
    });
  });
});
