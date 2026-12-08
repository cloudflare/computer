import { codemodeError } from "@cloudflare/computer";

/**
 * What every tool failure throws, from `agent` and `agent:tools` alike. Code imports it from
 * either module, and `error instanceof ToolError` holds whichever module threw.
 *
 * - `code` says what went wrong: `failed` (the tool reported an error), `not_found` (no such
 *   tool, resource, prompt or skill), `invalid_arguments`, `action_denied` (a person said no),
 *   `rpc_error` (the server refused the request) or `too_many_pages`.
 * - `actionId` names the call a person answered, and `note` is what they said.
 * - `server` and `tool` name the tool that failed, when one did.
 *
 * Only these props reach code. Anything else host code sets on the error stays on the host.
 */
export const ToolError = codemodeError("ToolError", {
  props: ["code", "actionId", "note", "server", "tool"],
});

/** Make a ToolError. */
export function toolError(
  message: string,
  props: { code: string; actionId?: string; note?: string; server?: string; tool?: string },
): Error {
  return new ToolError(message, props);
}
