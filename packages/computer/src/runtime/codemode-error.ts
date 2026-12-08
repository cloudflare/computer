import type { WorkspaceModuleFunctions } from "./types";

// A registered symbol, so two copies of this package agree on it, and a
// symbol, so it can't collide with an error's own properties.
const ERROR_CLASS = Symbol.for("@cloudflare/computer/codemode-error");
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// Code already has these, so a declared class can't take their names.
const BUILT_IN_ERRORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
]);
// Every error has these already, or the constructor's options use them.
const RESERVED_PROPS = new Set(["message", "stack", "name", "cause"]);

/** What code needs to make a declared error class: its name and its props. */
export interface CodemodeErrorDeclaration {
  readonly name: string;
  readonly props: readonly string[];
}

/** What a declared error class's constructor takes besides the message. */
export type CodemodeErrorProps<Props extends string> = { readonly [Key in Props]?: unknown } & {
  /** The error's `cause`, as `new Error(message, { cause })` takes it. */
  readonly cause?: unknown;
};

/** An error class made by `codemodeError()`. */
declare const codemodeErrorBrand: unique symbol;

export interface CodemodeErrorClass<Props extends string = string> {
  new (
    message?: string,
    props?: CodemodeErrorProps<Props>,
  ): Error & {
    [Key in Props]?: unknown;
  };
  readonly prototype: Error;
  /** Only `codemodeError()` makes one, so an ordinary Error class isn't mistaken for one. */
  readonly [codemodeErrorBrand]: true;
}

/** What `codemodeError()` takes. */
export interface CodemodeErrorOptions<Props extends string> {
  /**
   * The properties the error carries to code, such as `code`. The
   * constructor sets each one it's given as an own property, and only
   * these cross to code: any other property stays on the host.
   */
  readonly props?: readonly Props[];
}

/**
 * Declare an error class that code can import and test with `instanceof`.
 * A codemode module exports it, as `module({ ..., ToolError })`, and code
 * imports it from that module. An error of this class thrown by any host
 * module arrives in code as the same class, with its declared props, live
 * and on replay. Export one class from as many modules as you like: code
 * gets one class, whichever module it imports it from. Experimental: it
 * may change in any release.
 *
 * ```ts
 * export const ToolError = codemodeError("ToolError", { props: ["code"] });
 * throw new ToolError("github.create_issue: owner is required", { code: "failed" });
 * ```
 */
export function codemodeError<const Props extends string = never>(
  name: string,
  options: CodemodeErrorOptions<Props> = {},
): CodemodeErrorClass<Props> {
  if (typeof name !== "string" || !IDENTIFIER.test(name)) {
    throw new Error(
      `A codemode error class name must be a JavaScript identifier, not ${JSON.stringify(name)}.`,
    );
  }
  if (BUILT_IN_ERRORS.has(name)) {
    throw new Error(
      `A codemode error class can't be named ${JSON.stringify(name)}, which is a built-in error.`,
    );
  }
  const props: readonly string[] = Object.freeze([...(options.props ?? [])]);
  for (const prop of props) {
    if (typeof prop !== "string" || !IDENTIFIER.test(prop)) {
      throw new Error(
        `Codemode error class ${JSON.stringify(name)}'s prop ${JSON.stringify(prop)} must be a JavaScript identifier.`,
      );
    }
    if (RESERVED_PROPS.has(prop)) {
      throw new Error(
        `Codemode error class ${JSON.stringify(name)}'s prop ${JSON.stringify(prop)} is reserved: every error has it already.`,
      );
    }
  }
  if (new Set(props).size !== props.length) {
    throw new Error(`Codemode error class ${JSON.stringify(name)} declares a prop twice.`);
  }
  const declaration: CodemodeErrorDeclaration = Object.freeze({ name, props });

  class CodemodeError extends Error {
    constructor(message?: string, values?: CodemodeErrorProps<string>) {
      super(
        message,
        values !== undefined && values !== null && "cause" in values
          ? { cause: values.cause }
          : undefined,
      );
      for (const prop of props) {
        const value = values?.[prop];
        if (value !== undefined) (this as unknown as Record<string, unknown>)[prop] = value;
      }
    }
  }
  Object.defineProperty(CodemodeError, "name", { value: name });
  // On the prototype, so it isn't one of the error's own properties.
  Object.defineProperty(CodemodeError.prototype, "name", {
    value: name,
    writable: true,
    configurable: true,
  });
  // The class carries its declaration, and so do its errors, through
  // their prototype.
  Object.defineProperty(CodemodeError, ERROR_CLASS, { value: declaration });
  Object.defineProperty(CodemodeError.prototype, ERROR_CLASS, { value: declaration });
  return CodemodeError as unknown as CodemodeErrorClass<Props>;
}

/** A declared error class's declaration, or undefined for anything else. */
export function codemodeErrorDeclaration(value: unknown): CodemodeErrorDeclaration | undefined {
  if (typeof value !== "function") return undefined;
  const declaration = (value as { [ERROR_CLASS]?: unknown })[ERROR_CLASS];
  return typeof declaration === "object" && declaration !== null
    ? (declaration as CodemodeErrorDeclaration)
    : undefined;
}

/** Whether a value is `Error` or a class that extends it. */
export function isErrorClass(value: unknown): boolean {
  if (typeof value !== "function") return false;
  const prototype = (value as { prototype?: unknown }).prototype;
  return value === Error || prototype instanceof Error;
}

/** The declaration of the class an error is of, or undefined for an undeclared error. */
export function codemodeErrorClassOf(error: unknown): CodemodeErrorDeclaration | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const declaration = (error as { [ERROR_CLASS]?: unknown })[ERROR_CLASS];
  return typeof declaration === "object" && declaration !== null
    ? (declaration as CodemodeErrorDeclaration)
    : undefined;
}

/**
 * Refuse an error class in a host module that isn't a codemode module.
 * Such a module's exports are all host calls, so code would get a
 * function that fails rather than the class.
 */
export function assertNoErrorClasses(specifier: string, functions: WorkspaceModuleFunctions): void {
  for (const [name, value] of Object.entries(functions)) {
    if (codemodeErrorDeclaration(value) !== undefined) {
      throw new Error(
        `Host module ${JSON.stringify(specifier)} exports the error class ${JSON.stringify(name)}. Only a module made with createCodemodeModule() can export one.`,
      );
    }
  }
}
