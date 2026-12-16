import type { WorkspaceModuleExecution } from "./types";

export const WORKSPACE_EGRESS_TOKEN_HEADER = "x-workspace-egress-token";
export const WORKSPACE_EGRESS_URL_HEADER = "x-workspace-egress-url";

export type WorkspaceEgressPolicy =
  | { mode: "none" }
  | { mode: "direct" }
  | { mode: "http-gateway"; gateway: Fetcher; revision?: string };

/**
 * A gateway for `CodemodeBackend`: one `Fetcher` for every run, or a
 * function that picks one for each run from its `{ id, metadata }`. The
 * function runs in the host, so a run's code can't change which gateway
 * it gets.
 */
export type CodemodeEgressGateway = Fetcher | ((execution: WorkspaceModuleExecution) => Fetcher);

/** `WorkspaceEgressPolicy`, with a gateway that may be chosen per run. */
export type CodemodeEgressPolicy =
  | { mode: "none" }
  | { mode: "direct" }
  | { mode: "http-gateway"; gateway: CodemodeEgressGateway; revision?: string };

/**
 * The policy one run follows: a gateway function is called with the run,
 * once for each attempt, and replaced by the `Fetcher` it returns.
 */
export function egressForExecution(
  policy: CodemodeEgressPolicy,
  execution: WorkspaceModuleExecution,
): WorkspaceEgressPolicy {
  if (policy.mode !== "http-gateway") return policy;
  const { gateway } = policy;
  if (!isGatewayFunction(gateway)) return { ...policy, gateway };
  return { ...policy, gateway: gateway(execution) };
}

// A Fetcher can be callable too, as `ctx.exports.Egress` is, but it
// always has `fetch`.
function isGatewayFunction(
  gateway: CodemodeEgressGateway,
): gateway is (execution: WorkspaceModuleExecution) => Fetcher {
  return (
    typeof gateway === "function" && typeof (gateway as { fetch?: unknown }).fetch !== "function"
  );
}

export function dynamicWorkerEgress(policy: WorkspaceEgressPolicy): {
  globalOutbound?: Fetcher | null;
} {
  switch (policy.mode) {
    case "none":
      return { globalOutbound: null };
    case "direct":
      return {};
    case "http-gateway":
      return { globalOutbound: policy.gateway };
  }
}

/**
 * How the host makes a request on an isolate's behalf, under the same
 * policy the isolate's own `fetch` would follow. Absent for `none`.
 */
export function hostEgressFetch(policy: WorkspaceEgressPolicy): {
  fetch?: (request: Request) => Promise<Response>;
} {
  switch (policy.mode) {
    case "none":
      return {};
    case "direct":
      return { fetch: (request) => fetch(request) };
    case "http-gateway":
      return { fetch: (request) => policy.gateway.fetch(request) };
  }
}
