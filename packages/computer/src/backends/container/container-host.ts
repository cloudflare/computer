// IWorkspaceContainerAPI — the seam ContainerBackend
// drives instead of talking to a Container binding directly. Two
// reasons it exists:
//
//   1. Same-DO vs cross-DO. A container-pool deployment wants the
//      DO that owns the Workspace (e.g. an Agent DO) to be separate
//      from the DO that owns the Container binding (a pool member
//      that can be re-leased between sessions). The pool member's
//      ctx.container isn't reachable from the Agent's isolate, but
//      an RpcTarget stub satisfying IWorkspaceContainerAPI is.
//
//   2. Testability. The interface is narrower than `Container` —
//      three methods — and fakes don't need to mimic the full
//      runtime surface.
//
// Consumers don't implement this interface directly. They mix
// `withWorkspaceContainer(Base)` into their DO class, which adds a
// single `ws` accessor returning a `WorkspaceContainerAPI` —
// an RpcTarget so it works the same in-isolate and across RPC.

import { RpcTarget } from "cloudflare:workers";
import { withHostName } from "../../durable-object-name";
import { WorkspaceTransportError } from "../../transport-failure";
import { ContainerClientSecret } from "./container-client-secret";
import {
  type ContainerLaunchRecord,
  type ContainerLaunchSpec,
  CurrentContainerLaunchRecord,
  launchRecordFor,
  sameLaunch,
} from "./container-launch-record";
import {
  type ContainerExitInfo,
  containerExitInfo,
  destroyContainerExpectingExit,
  installContainerMonitor,
} from "./container-lifecycle";
import { CurrentContainerRuntimeIdentity } from "./container-runtime-identity";

export type { ContainerExitInfo } from "./container-lifecycle";

// Image key assumed when a caller names none. Matches the key the
// container examples use in their `images` map.
const DEFAULT_IMAGE_NAME = "app";

// Identifies the Durable Object that owns the Workspace and answers
// the /api upgrade. Plain data so it can travel over Workers RPC.
export interface WorkspaceRef {
  // Binding name in the host Worker's env that resolves to the
  // DurableObjectNamespace for the Workspace-owning DO class.
  binding: string;
  // Stringified DurableObjectId of the specific Workspace owner.
  id: string;
  // Name the Workspace owner is addressed by, typically
  // ctx.id.name. The proxy wakes the owner by name when this yields
  // `id`, so an owner the container wakes keeps ctx.id.name. Filled
  // in automatically when the container host is the owner itself.
  name?: string;
}

// Driver surface ContainerBackend talks to. Implemented
// by WorkspaceContainerAPI below; exposed on consumer DOs through
// the `ws` accessor that withWorkspaceContainer installs.
export interface ContainerRuntimeInfo {
  runtimeId: string;
  // Shared secret the container requires on its HTTP surface. Durable,
  // so a reconstructed durable object presents the value the running
  // container was launched with.
  clientSecret: string;
  // What the call actually did. `adopted` means a container was already
  // running with the requested launch spec and was reused. `relaunched`
  // means one was running with a different spec, or with none recorded,
  // and had to be replaced: the environment and the internet flag can
  // only be set at launch, so adopting it would have quietly ignored
  // what the caller asked for.
  outcome: "launched" | "adopted" | "relaunched";
}

export interface IWorkspaceContainerAPI {
  // Idempotent start. Returns the durable identity of the running
  // container process once the runtime has accepted the start command;
  // readiness is verified by the backend through probeComputerdHealth.
  start(spec: ContainerLaunchSpec): Promise<ContainerRuntimeInfo>;

  // Wire `host` → workspace inside the container's egress table.
  // Called once per backend connect(). The implementation
  // constructs the loopback Fetcher locally from {binding, id},
  // because Fetchers can't survive a Workers RPC hop.
  interceptOutboundHttp(host: string, workspace: WorkspaceRef): Promise<void>;
  interceptAllOutboundHttp(workspace: WorkspaceRef, token: string): Promise<void>;

  // Fetch against a named TCP port inside the container. The fetch
  // runs in the container-owning Durable Object, so callers across
  // Workers RPC do not need to receive and reuse a Fetcher stub.
  fetchPort(port: number, input: RequestInfo | URL, init?: RequestInit): Promise<Response>;

  // Return a Fetcher bound to the named TCP port inside the
  // container for same-isolate callers and advanced integrations.
  port(port: number): Fetcher;

  // Force a fresh container generation when startup readiness
  // never opens or a lease-time health check has declared the
  // current generation dead. Implementation: destroy() the
  // container, then start({ env }). Callers bound the number of
  // restart attempts — this method does no looping of its own.
  restart(spec: ContainerLaunchSpec): Promise<ContainerRuntimeInfo>;

  // Set the platform's idle timeout for the attached container. Exposed
  // so a caller that pre-starts containers, such as a warm pool, never
  // needs to reach past this API to ctx.container.
  setInactivityTimeout(durationMs: number): Promise<void>;

  // Coarse diagnostic state. The `running` flag reports whether
  // the platform still has a container instance attached; it does
  // not prove that computerd is listening or responsive. Use
  // probeComputerdHealth for readiness; use status() only for logs and
  // tracing. `exit` is populated from the in-memory monitor()
  // signal when the most recent container generation exited; it
  // resets on the next successful start().
  status(): Promise<{ running: boolean; exit: ContainerExitInfo | null }>;

  // Snapshot of the last container exit reason observed through
  // monitor(). Null while the current generation is alive (or
  // before any container has been started). Used by the backend
  // pre-flight check in connect() to attribute readiness failures
  // to the prior generation's exit when one is available.
  exitInfo(): Promise<ContainerExitInfo | null>;
}

// Concrete implementation. Extends RpcTarget so it travels intact
// across a Workers RPC boundary; in-isolate callers see plain
// method calls. Constructed by withWorkspaceContainer's `ws`
// getter — consumers don't instantiate this directly.
export class WorkspaceContainerAPI extends RpcTarget implements IWorkspaceContainerAPI {
  readonly #container: NonNullable<DurableObjectState["container"]>;
  readonly #ctx: DurableObjectState;
  readonly #runtimeIdentity: CurrentContainerRuntimeIdentity;
  readonly #clientSecret: ContainerClientSecret;
  readonly #launchRecord: CurrentContainerLaunchRecord;

  constructor(ctx: DurableObjectState) {
    super();
    if (!ctx.container) {
      throw new Error(
        "WorkspaceContainerAPI: DO is not container-enabled (attach a container to its exports.durableObject() in cloudflare.config.ts)",
      );
    }
    this.#container = ctx.container;
    this.#ctx = ctx;
    this.#runtimeIdentity = new CurrentContainerRuntimeIdentity(ctx.storage);
    this.#clientSecret = new ContainerClientSecret(ctx.storage);
    this.#launchRecord = new CurrentContainerLaunchRecord(ctx.storage);
  }

  async start(spec: ContainerLaunchSpec): Promise<ContainerRuntimeInfo> {
    // If a prior generation has died, commit to a fresh one: the
    // destroy clears any platform-side carcass, and the start that
    // follows is unconditional. We cannot rely on
    // this.#container.running to flip to false synchronously after
    // destroy resolves, so guarding the start against it would let
    // a stale-running flag skip the re-launch entirely.
    const priorExit = containerExitInfo(this.#ctx);
    // Resolved before any launch so the value written into the
    // container's environment is the same one later incarnations read
    // back and present on their requests.
    const clientSecret = await this.#clientSecret.ensure();
    const requested = await launchRecordFor(spec);

    if (priorExit !== null) {
      try {
        await destroyContainerExpectingExit(this.#ctx, this.#container);
      } catch {
        // best-effort — the next start() will surface any real
        // platform-side failure.
      }
      return this.#launchAs(spec, clientSecret, requested, "launched");
    }
    if (!this.#container.running) {
      return this.#launchAs(spec, clientSecret, requested, "launched");
    }

    // A container is already running. Adopting it is only correct if it
    // was launched with the spec being asked for now: the environment
    // and the internet flag cannot be changed on a live container, so
    // adopting a mismatched one would silently drop what this caller
    // wants. An absent record means something started the container
    // without going through here, which is the same problem.
    const actual = await this.#launchRecord.get();
    if (actual === null || !sameLaunch(actual, requested)) {
      console.warn({
        message:
          actual === null
            ? "container was started outside WorkspaceContainerAPI; relaunching so the requested environment applies"
            : "running container was launched with a different spec; relaunching",
        component: "workspace-container",
        requested,
        actual,
      });
      try {
        await destroyContainerExpectingExit(this.#ctx, this.#container);
      } catch {
        // best-effort, as above.
      }
      return this.#launchAs(spec, clientSecret, requested, "relaunched");
    }

    // A Durable Object incarnation can be reconstructed while its
    // container stays alive. Reuse the durable runtime id rather
    // than treating the new WebSocket as a new process.
    const runtime =
      (await this.#runtimeIdentity.get()) ?? (await this.#runtimeIdentity.markStarted());
    installContainerMonitor(this.#ctx, this.#container, () => this.#runtimeIdentity.clear(runtime));
    return { runtimeId: runtime.id, clientSecret, outcome: "adopted" };
  }

  async restart(spec: ContainerLaunchSpec): Promise<ContainerRuntimeInfo> {
    // destroy() resolves once the platform has torn down the
    // attached container. A subsequent start() launches a fresh
    // generation — ports re-bind, the computerd daemon comes up clean.
    // destroyContainerExpectingExit flips the lifecycle flag so
    // the monitor handler logs the exit as intentional.
    try {
      await destroyContainerExpectingExit(this.#ctx, this.#container);
    } catch {
      // tolerate a flaky destroy — start() below will either
      // succeed against a fresh generation or surface its own
      // failure.
    }
    const clientSecret = await this.#clientSecret.ensure();
    return this.#launchAs(spec, clientSecret, await launchRecordFor(spec), "launched");
  }

  async setInactivityTimeout(durationMs: number): Promise<void> {
    await this.#container.setInactivityTimeout(durationMs);
  }

  async #launchAs(
    spec: ContainerLaunchSpec,
    clientSecret: string,
    record: ContainerLaunchRecord,
    outcome: "launched" | "relaunched",
  ): Promise<ContainerRuntimeInfo> {
    const runtime = await this.#runtimeIdentity.markStarted();
    const { env, name, containerSnapshot, ...passthrough } = spec;
    // The platform types image and containerSnapshot as mutually
    // exclusive arms of a union, so each is built as its own literal.
    // Spreading an optional `image` onto a shared object does not
    // typecheck against either arm: the snapshot arm requires the key
    // to be absent, and `string | undefined` is not `undefined`.
    const common = {
      ...passthrough,
      enableInternet: spec.enableInternet,
      // Assigned after the spread so the secret wins over a
      // caller-supplied value. The container refuses requests that do
      // not present it, so a caller overriding it would lock the host
      // out of its own container.
      env: { ...env, RPC_CLIENT_SECRET: clientSecret },
    };
    try {
      this.#container.start(
        containerSnapshot === undefined
          ? { ...common, image: this.#resolveImage(name) }
          : { ...common, containerSnapshot },
      );
    } catch (error) {
      await this.#runtimeIdentity.clear(runtime);
      throw error;
    }
    // Written after the start is accepted, so a failed launch does not
    // leave a record claiming the container holds this spec.
    await this.#launchRecord.set(record);
    installContainerMonitor(this.#ctx, this.#container, () => this.#runtimeIdentity.clear(runtime));
    return { runtimeId: runtime.id, clientSecret, outcome };
  }

  /**
   * Resolve the image the container boots from.
   *
   * Under this scheduling policy the durable object owns the container
   * lifecycle, so the platform supplies no image of its own and
   * `start()` has to name one. The deploy prepares the images declared
   * in the container's `images` map and exposes them as
   * `ctx.container.images`, keyed by the name used there.
   *
   * Only reached when no snapshot was supplied. A snapshot already
   * carries the filesystem an image would provide, and the platform
   * types the two as mutually exclusive, so that case never needs an
   * image resolved.
   */
  #resolveImage(name: string | undefined): string {
    const images = this.#container.images;
    const available = Object.keys(images ?? {});
    if (available.length === 0) {
      // Empty `images` means the platform schedules this container and
      // picks the image from the container's `image`. That is a
      // valid deployment, just not one this backend serves, and it
      // cannot be rescued here: no image name would resolve. Naming
      // the other backend is the whole value of this message, because
      // the symptom otherwise is a container that never becomes
      // healthy for no visible reason.
      throw new Error(
        "container has no prepared images. This backend drives containers the " +
          'durable object schedules, which requires `schedulingPolicy: "durable-object"` ' +
          "and an `images` map in the container's defineContainer() in cloudflare.config.ts. A " +
          "platform-scheduled container is served by LegacyContainerBackend " +
          "from @cloudflare/computer/backends/container-legacy.",
      );
    }

    const wanted = name ?? DEFAULT_IMAGE_NAME;
    const image = images?.[wanted];
    if (image === undefined) {
      // Almost always an images key that does not match what the code
      // asks for, so list what the deployment actually prepared.
      throw new Error(
        `container image "${wanted}" is not available; prepared images: ${available.join(", ")}`,
      );
    }
    return image;
  }

  async status() {
    return { running: this.#container.running, exit: containerExitInfo(this.#ctx) };
  }

  async exitInfo(): Promise<ContainerExitInfo | null> {
    return containerExitInfo(this.#ctx);
  }

  async interceptAllOutboundHttp(ref: WorkspaceRef, token: string) {
    const exports = (this.#ctx as unknown as { exports: Record<string, unknown> }).exports as {
      WorkspaceProxy: (opts: { props: WorkspaceRef & { egressToken: string } }) => Fetcher;
    };
    const proxy = exports.WorkspaceProxy({
      props: { ...withHostName(ref, this.#ctx), egressToken: token },
    });
    await Promise.all([
      this.#container.interceptAllOutboundHttp(proxy),
      this.#container.interceptOutboundHttps("*", proxy),
    ]);
  }

  async interceptOutboundHttp(host: string, ref: WorkspaceRef) {
    // ctx.exports.WorkspaceProxy is bound by name in the
    // consumer's Worker (they re-export WorkspaceProxy from this
    // package). The cast keeps us independent of the consumer's
    // worker-configuration.d.ts.
    // ctx.exports is present at runtime but not on the public
    // DurableObjectState type; cast through unknown to reach it.
    const exports = (this.#ctx as unknown as { exports: Record<string, unknown> }).exports as {
      WorkspaceProxy: (opts: { props: WorkspaceRef }) => Fetcher;
    };
    await this.#container.interceptOutboundHttp(
      host,
      exports.WorkspaceProxy({ props: withHostName(ref, this.#ctx) }),
    );
  }

  fetchPort(port: number, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    // Short-circuit if the container is known to have exited.
    // WorkspaceTransportError is classified by
    // isWorkspaceTransportFailure, so the Workspace cache drops
    // the stale handle and the next operation reconnects against
    // a fresh generation.
    const exit = containerExitInfo(this.#ctx);
    if (exit !== null) {
      throw new WorkspaceTransportError(`container exited: ${exit.reason}`);
    }
    return this.#container.getTcpPort(port).fetch(input, init);
  }

  port(port: number) {
    return this.#container.getTcpPort(port);
  }
}

// TS requires a mixin class's constructor to take a single rest
// parameter, so we widen here. DurableObject's runtime signature
// is still (ctx, env); the rest tuple just makes TS happy. We
// don't constrain the instance shape because DurableObject's
// `ctx` is protected — visible inside the mixin's class body via
// `extends Base`, but not as a public structural property.
// oxlint-disable-next-line typescript/no-explicit-any -- mixin constructor shape requires any[]
type DOCtor = new (...args: any[]) => object;

// Mixin: add a single `getWorkspaceContainer()` method to a DO
// class. Returns a fresh WorkspaceContainerAPI bound to this DO's
// ctx. One name added to the consumer's class — nothing to
// forward to super, nothing else to override. A method (not a
// getter) so it crosses Workers RPC as a callable, and the
// long-form name keeps it from colliding with anything the
// consumer's base class might already expose.
//
// Same-DO usage (Agent owns the container):
//
//   export class Agent extends withWorkspaceContainer(
//     class extends DurableObject<Env> {},
//   ) {
//     #backend = new ContainerBackend({
//       container: () => this,
//       workspace: { binding: "Agent", id: this.ctx.id.toString() },
//     });
//   }
//
// Cross-DO usage (pool member owns the container):
//
//   export class ComputerdHost extends withWorkspaceContainer(
//     class extends DurableObject<Env> {},
//   ) {}
//
//   #backend = new ContainerBackend({
//     container: () => this.env.ComputerdHost.get(memberId),
//     workspace: { binding: "Agent", id: this.ctx.id.toString() },
//   });
//
// Constructor type the mixin returns. Written explicitly so
// rolldown-plugin-dts can emit a stable .d.ts (anonymous returned
// classes with method declarations trip its TS transformer).
export type WithWorkspaceContainerCtor<TBase extends DOCtor> = TBase &
  (new (
    // oxlint-disable-next-line typescript/no-explicit-any -- mirror mixin constructor shape
    ...args: any[]
  ) => InstanceType<TBase> & { getWorkspaceContainer(): WorkspaceContainerAPI });

/**
 * Adds the container host surface that `ContainerBackend` dials to a durable object class.
 *
 * Experimental: this API may change in any release and is not yet
 * suitable for production use.
 */
export function withWorkspaceContainer<TBase extends DOCtor>(
  Base: TBase,
): WithWorkspaceContainerCtor<TBase> {
  class WithWorkspaceContainer extends Base {
    getWorkspaceContainer(): WorkspaceContainerAPI {
      return new WorkspaceContainerAPI((this as unknown as { ctx: DurableObjectState }).ctx);
    }
  }
  return WithWorkspaceContainer as WithWorkspaceContainerCtor<TBase>;
}
