import {
  CodemodeBackend,
  type CodemodeBackendOptions,
} from "@cloudflare/computer/backends/codemode";

import { agentModule } from "./agent";
import { toolsModule } from "./tools";

/** Limits a backend can set, beside its modules. */
export type AgentLimits = Pick<
  CodemodeBackendOptions,
  | "maxCapabilityCalls"
  | "maxCapabilityBytes"
  | "maxCapabilityRequestBytes"
  | "maxCapabilityResponseBytes"
  | "maxConcurrentCapabilityCalls"
  | "maxHostCallMs"
  | "maxStdioBytes"
>;

/**
 * The backends this example serves, by id: `agent` with the backend's default limits, and
 * `agent-small`, with budgets small enough to reach, as a host might give code it trusts less.
 */
export const PROFILES: Readonly<Record<string, AgentLimits>> = {
  agent: {},
  "agent-small": {
    maxCapabilityCalls: 12,
    maxCapabilityBytes: 16 * 1024,
    maxCapabilityRequestBytes: 64 * 1024,
    maxCapabilityResponseBytes: 64 * 1024,
    maxConcurrentCapabilityCalls: 4,
    maxHostCallMs: 1000,
  },
};

/**
 * A codemode backend under the `agent` scheme: `agent` and `agent:tools`. Every run is
 * replayable, so a tool that asks a person can wait, and a run survives a restart.
 */
export function agentBackend(
  loader: WorkerLoader,
  id: string,
  limits: AgentLimits = {},
): CodemodeBackend {
  return new CodemodeBackend({
    id,
    loader,
    scheme: "agent",
    onInterrupt: "replay",
    ...limits,
    modules: {
      agent: agentModule,
      "agent:tools": toolsModule,
    },
  });
}
