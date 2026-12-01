import { describe, expect, it } from "vitest";

import {
  assertNoErrorClasses,
  codemodeError,
  codemodeErrorClassOf,
  codemodeErrorDeclaration,
} from "./codemode-error";

describe("codemodeError", () => {
  it("makes an Error subclass named after the class", () => {
    const ToolError = codemodeError("ToolError");
    const error = new ToolError("github.create_issue: owner is required");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ToolError);
    expect(error.name).toBe("ToolError");
    expect(ToolError.name).toBe("ToolError");
    expect(error.message).toBe("github.create_issue: owner is required");
    expect(String(error)).toBe("ToolError: github.create_issue: owner is required");
  });

  it("keeps the name off the error's own properties", () => {
    const ToolError = codemodeError("ToolError", { props: ["code"] });
    expect(Object.keys(new ToolError("failed", { code: "failed" }))).toEqual(["code"]);
  });

  it("sets the declared props it's given as own properties, and passes cause on", () => {
    const ToolError = codemodeError("ToolError", { props: ["code", "actionId", "note"] });
    const cause = new Error("underneath");
    const error = new ToolError("failed", { code: "failed", note: undefined, cause });
    expect(error.code).toBe("failed");
    expect(Object.hasOwn(error, "actionId")).toBe(false);
    expect(Object.hasOwn(error, "note")).toBe(false);
    expect(error.cause).toBe(cause);
  });

  it("ignores props it doesn't declare", () => {
    const ToolError = codemodeError("ToolError", { props: ["code"] });
    const error = new ToolError("failed", { other: 1 } as never);
    expect(Object.hasOwn(error, "other")).toBe(false);
  });

  it("tells an error of a declared class, or a subclass, by its class's name", () => {
    const ToolError = codemodeError("ToolError");
    class LaterError extends ToolError {}
    expect(codemodeErrorClassOf(new ToolError("x"))?.name).toBe("ToolError");
    expect(codemodeErrorClassOf(new LaterError("x"))?.name).toBe("ToolError");
    expect(codemodeErrorClassOf(Object.assign(new Error("x"), { name: "ToolError" }))).toBe(
      undefined,
    );
    expect(codemodeErrorClassOf(ToolError)).toBeUndefined();
    expect(codemodeErrorClassOf("ToolError")).toBeUndefined();
    expect(codemodeErrorClassOf(null)).toBeUndefined();
  });

  it("describes a declared class, and nothing else", () => {
    const ToolError = codemodeError("ToolError", { props: ["code"] });
    expect(codemodeErrorDeclaration(ToolError)).toEqual({ name: "ToolError", props: ["code"] });
    expect(codemodeErrorDeclaration(new ToolError("x"))).toBeUndefined();
    expect(codemodeErrorDeclaration(class extends Error {})).toBeUndefined();
    expect(codemodeErrorDeclaration(async () => null)).toBeUndefined();
  });

  it("refuses a name that isn't an identifier, or names a built-in error", () => {
    for (const name of ["", "Tool Error", "1Error", "a.b", 42 as unknown as string]) {
      expect(() => codemodeError(name)).toThrow(/JavaScript identifier/);
    }
    for (const name of ["Error", "TypeError", "RangeError", "AggregateError"]) {
      expect(() => codemodeError(name)).toThrow(/built-in error/);
    }
  });

  it("refuses props that aren't identifiers, repeat, or an error already has", () => {
    expect(() => codemodeError("ToolError", { props: ["not ok"] })).toThrow(/identifier/);
    expect(() => codemodeError("ToolError", { props: ["code", "code"] })).toThrow(/twice/);
    for (const prop of ["message", "stack", "name", "cause"]) {
      expect(() => codemodeError("ToolError", { props: [prop] })).toThrow(/reserved/);
    }
  });
});

describe("assertNoErrorClasses", () => {
  it("refuses an error class in a host module that isn't a codemode module", () => {
    const ToolError = codemodeError("ToolError");
    expect(() =>
      assertNoErrorClasses("codemode:tools", { run: async () => null, ToolError } as never),
    ).toThrow(
      'Host module "codemode:tools" exports the error class "ToolError". Only a module made with createCodemodeModule() can export one.',
    );
    expect(() => assertNoErrorClasses("codemode:tools", { run: async () => null })).not.toThrow();
  });
});
