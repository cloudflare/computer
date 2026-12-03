import type { WorkspaceModuleFunction, WorkspaceRuntimeValue } from "./types.js";

const UNSAFE_TO_REPEAT = Symbol.for("cloudflare.workspace.module.unsafeToRepeat");

/**
 * Mark a host module function as unsafe to run twice.
 *
 * A replayable run interrupted while one of its calls was in flight runs
 * that call again when it resumes, since its response never reached the
 * code. That's fine for reads and idempotent writes. A function that
 * charges a card or sends a message once per call should be marked, so
 * an interruption during it fails the run instead. A function that can
 * deduplicate with `context.callId` doesn't need marking.
 *
 * `when` narrows it to some calls: given the call's arguments, it says
 * whether this one is unsafe to repeat. A function that deduplicates
 * some of its calls by `callId`, but not others, marks only those. If
 * `when` throws, the call counts as unsafe.
 *
 * ```ts
 * modules: {
 *   "codemode:billing": { charge: unsafeToRepeat(async ([order, cents]) => ...) },
 * }
 * ```
 */
export function unsafeToRepeat<F extends WorkspaceModuleFunction>(
  fn: F,
  when?: (args: readonly WorkspaceRuntimeValue[]) => boolean,
): F {
  Object.defineProperty(fn, UNSAFE_TO_REPEAT, { value: when ?? true });
  return fn;
}

/**
 * Whether running `fn` again with `args` isn't safe. `args` may be a function that makes them,
 * called only for a predicate; a predicate, or making the arguments, that throws counts as unsafe.
 */
export function isUnsafeToRepeat(
  fn: unknown,
  args: readonly unknown[] | (() => readonly unknown[]) = [],
): boolean {
  if (typeof fn !== "function") return false;
  const mark = (fn as unknown as Record<symbol, unknown>)[UNSAFE_TO_REPEAT];
  if (typeof mark !== "function") return mark === true;
  try {
    const values = typeof args === "function" ? args() : args;
    return Boolean((mark as (args: readonly unknown[]) => unknown)(values));
  } catch {
    return true;
  }
}
