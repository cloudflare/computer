/**
 * A container-backed target: the adapter a Durable Object with a container binding needs to
 * satisfy `ExecTarget`, and a ready-made base class that starts its container on demand, with
 * hooks for routing its network, for persisting it (snapshots) and for destroying it.
 */
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { CA_ENV, TRUST_CA_SCRIPT } from "./egress";
import type { ExecTarget, ExecTargetOptions, ExecTargetProcess } from "./target";

/** The parts of the platform's `ExecProcess` we use. */
interface PlatformProcess {
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array> | null | undefined;
  readonly stdout: ReadableStream<Uint8Array> | null | undefined;
  readonly stderr: ReadableStream<Uint8Array> | null | undefined;
  readonly exitCode: Promise<number>;
  kill(signal?: number): void;
}

/** The parts of `ctx.container` we use. */
export interface PlatformContainer {
  readonly running: boolean;
  start(options?: Record<string, unknown>): void;
  exec(cmd: string[], options?: ExecTargetOptions): Promise<PlatformProcess>;
  setInactivityTimeout?(ms: number): Promise<void>;
  monitor(): Promise<void>;
  destroy?(reason?: unknown): Promise<void>;
  interceptAllOutboundHttp?(binding: Fetcher): Promise<void>;
  interceptOutboundHttps?(addr: string, binding: Fetcher): Promise<void>;
  snapshotContainer?(options?: {
    name?: string;
  }): Promise<{ id: string; size: number; name?: string }>;
  snapshotDirectory?(options: {
    dir: string;
    name?: string;
  }): Promise<{ id: string; size: number; dir: string; name?: string }>;
}

/**
 * Wraps the platform's process so it can be returned over Workers RPC. Read the streams with
 * `streams()`: a getter's result can be serialized more than once over RPC, which a JS-created
 * stream doesn't survive. A stream the process doesn't have is `null`, not `undefined`: over RPC,
 * a property that reads as undefined is reported as a method the receiver doesn't implement.
 */
export class ProcessHandle extends RpcTarget implements ExecTargetProcess {
  readonly #p: PlatformProcess;
  constructor(p: PlatformProcess) {
    super();
    this.#p = p;
  }
  get pid() {
    return this.#p.pid;
  }
  get stdin() {
    return this.#p.stdin ?? null;
  }
  get stdout() {
    return this.#p.stdout ?? null;
  }
  get stderr() {
    return this.#p.stderr ?? null;
  }
  get exitCode() {
    return this.#p.exitCode;
  }
  kill(signal?: number) {
    this.#p.kill(signal);
  }
  streams() {
    return {
      stdin: this.#p.stdin ?? null,
      stdout: this.#p.stdout ?? null,
      stderr: this.#p.stderr ?? null,
    };
  }
}

export const DEFAULT_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
/** How long the container must stay idle before a snapshot is taken, by default. */
export const DEFAULT_SNAPSHOT_DEBOUNCE_MS = 10 * 1000;
const ROOT = "0:0";

export interface ContainerExecOptions<Egress = undefined> {
  container: () => PlatformContainer | undefined;
  /** What to start the container with: an image or a snapshot, internet access, size. */
  startOptions: () => Record<string, unknown> | undefined;
  /** How long the container keeps running after the Durable Object goes idle, in ms. */
  inactivityTimeoutMs?: () => number;
  /**
   * Every process started has exited. To snapshot, use `snapshot` instead: it waits for the
   * container to settle, and holds commands back while it runs.
   */
  onIdle?: () => void;
  /**
   * Persist the container, such as with `container.snapshotContainer()` or
   * `snapshotDirectory()`, recording the result for the next `startOptions()`. It runs once the
   * container has been idle (no process running, no command on its way in) for
   * `snapshotDebounceMs`, and only if a command ran since the last one. While it runs, commands
   * queue and start in order once it settles, whether it succeeded or not: the platform's
   * exec() fails during a snapshot. A failed snapshot is logged and tried again at the next idle.
   *
   * It gets the platform's container. Call that directly; calling back into this `exec()`
   * would wait for the snapshot itself.
   */
  snapshot?: (container: PlatformContainer) => Promise<void>;
  /**
   * How long the container must stay idle before `snapshot` runs, in ms. Default 10 seconds. A
   * command in that window resets it, so short gaps between commands, like those between one
   * call's install check and its session, don't snapshot. The timer is held in memory: if the
   * Durable Object is evicted before it fires, that snapshot is skipped until the next idle.
   */
  snapshotDebounceMs?: () => number;
  /** The container stopped: cleanly (undefined) or with an error. */
  onStopped?: (error: unknown) => void;
  /**
   * Who processes run as when a call doesn't say. Default root (`0:0`), whatever the image's
   * `USER`: remote-exec installs itself under /usr/local/bin and keeps its state in /var/lib and
   * /run.
   */
  user?: string;
  /**
   * Where the container's HTTP and HTTPS go, given the `egress` value the call passed to
   * `exec()` (undefined if it passed none). Return a `Fetcher`, such as a `ctx.exports` entrypoint,
   * to intercept them all through it, or undefined to leave the network to the start options.
   *
   * A container has one route for all its processes, so it's routed for one egress at a time.
   * A command whose egress has the same `egressKey` as the route's uses it as it is. One with
   * another egress re-routes the container if nothing is using it, and is refused if commands
   * that started under the current route are still running: they'd otherwise send requests with
   * its credentials, or it with theirs. A command without an outbound is refused on a routed
   * container for the same reason.
   */
  outbound?: (egress: Egress | undefined) => Fetcher | undefined;
  /**
   * Identifies an egress, for telling whether a command's is the one the container is routed
   * for. Return undefined when it can't be told, and every command with that egress needs the
   * container to itself. The default is JSON for plain data (strings, numbers, booleans, null,
   * arrays, plain objects, with keys sorted) and undefined for anything else, such as a stub.
   */
  egressKey?: (egress: Egress | undefined) => string | undefined;
  /**
   * Keeps the container's route across restarts of the Durable Object, such as in its storage.
   * Commands started with reattach (`remoteExec()`'s `reattach`) keep running in the container
   * while the object restarts; with the route kept, a new instance refuses to re-route the
   * container for a different egress while any of them is still there, as it refuses while its
   * own commands run. Without it, a new instance knows of no route, as before.
   */
  routeStore?: RouteStore;
  /** Where remote-exec is in the container, to list its kept commands. */
  agentPath?: string;
}

/** Where `ContainerExec` keeps the container's route: a JSON string, or undefined for none. */
export interface RouteStore {
  load(): Promise<string | undefined>;
  save(route: string | undefined): Promise<void>;
}

/** remote-exec's default path (exec.ts's `DEFAULT_AGENT_PATH`), without importing all of exec.ts. */
const AGENT_PATH = "/usr/local/bin/remote-exec";

/** JSON for plain data, keys sorted; undefined for anything else. */
export function plainEgressKey(egress: unknown): string | undefined {
  const plain = (value: unknown): unknown => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : NOT_PLAIN;
    if (Array.isArray(value)) {
      const items = value.map(plain);
      return items.includes(NOT_PLAIN) ? NOT_PLAIN : items;
    }
    if (typeof value === "object") {
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) return NOT_PLAIN;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        const item = plain((value as Record<string, unknown>)[key]);
        if (item === NOT_PLAIN) return NOT_PLAIN;
        // Defined, not assigned: assigning "__proto__" would set the prototype and drop the key,
        // so two different egress values could share a key, and a route.
        Object.defineProperty(out, key, {
          value: item,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return NOT_PLAIN;
  };
  const value = plain(egress ?? null);
  return value === NOT_PLAIN ? undefined : JSON.stringify(value);
}
const NOT_PLAIN = Symbol("not plain");

/** What the running container's network is routed for. */
type Route = { kind: "none" } | { kind: "egress"; key: string | undefined };

/**
 * Whether `b` is known to be another egress than the route `a`: both keyed, and not the same.
 * Unkeyed egresses can't be told apart, so they're treated as before kept commands existed.
 */
function differs(a: Route | undefined, b: Route): boolean {
  if (a?.kind !== "egress" || a.key === undefined) return false;
  return b.kind !== "egress" || (b.key !== undefined && b.key !== a.key);
}

/** Whether a command wanting `b` can use a container routed as `a`. An unknown key matches nothing. */
function sameRoute(a: Route, b: Route): boolean {
  if (a.kind === "none" || b.kind === "none") return a.kind === b.kind;
  return a.key !== undefined && a.key === b.key;
}

/**
 * `ExecTarget` over a container: starts it on first use, then execs in it. When `outbound` returns
 * a `Fetcher`, the container sends all its HTTP and HTTPS through it, trusts the intercepting CA,
 * and has no other network unless the start options turn `enableInternet` on. Plain, so it can be
 * tested without a Durable Object; `ExecSandbox` is the Durable Object that uses it.
 */
export class ContainerExec<Egress = undefined> implements ExecTarget {
  readonly #options: ContainerExecOptions<Egress>;
  #running = 0;
  /** Commands on their way in: waiting for a snapshot or a start, or for the platform's exec(). */
  #entering = 0;
  /** A start or a re-route in progress: commands wait for it, then decide again. */
  #starting: Promise<void> | undefined;
  /**
   * How this object has set up the running container's network: undefined until it has, such as
   * after the Durable Object restarted with the container running.
   */
  #route: Route | undefined;
  /** Whether the running container trusts the intercepting CA. */
  #trusted = false;
  /**
   * The route an earlier instance set up, from `routeStore`, until this one sets up its own: to
   * tell whether a command's egress differs from the one kept commands run under.
   */
  #restored: Route | undefined;
  #restoring: Promise<void> | undefined;
  /** Commands admitted under the current route, until they exit or fail to start. */
  #users = 0;
  /** A command has run since the last snapshot. */
  #dirty = false;
  #snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  /** The snapshot in progress; it never rejects. */
  #snapshotting: Promise<void> | undefined;
  /** Commands that arrived during the snapshot, released in order when it settles. */
  readonly #queue: (() => void)[] = [];

  constructor(options: ContainerExecOptions<Egress>) {
    this.#options = options;
  }

  get running(): number {
    return this.#running;
  }

  /** Whether a snapshot is in progress. */
  get snapshotting(): boolean {
    return this.#snapshotting !== undefined;
  }

  /** Resolves once no snapshot is in progress, after the commands queued before it. */
  #afterSnapshot(): Promise<void> {
    if (this.#snapshotting === undefined) return Promise.resolve();
    return new Promise((resolve) => this.#queue.push(resolve));
  }

  #cancelSnapshot(): void {
    if (this.#snapshotTimer === undefined) return;
    clearTimeout(this.#snapshotTimer);
    this.#snapshotTimer = undefined;
  }

  /** (Re)start the debounce, if there is something to snapshot and nothing is using the container. */
  #scheduleSnapshot(): void {
    if (this.#options.snapshot === undefined || !this.#dirty) return;
    if (this.#running > 0 || this.#entering > 0 || this.#snapshotting !== undefined) return;
    this.#cancelSnapshot();
    const delay = this.#options.snapshotDebounceMs?.() ?? DEFAULT_SNAPSHOT_DEBOUNCE_MS;
    this.#snapshotTimer = setTimeout(() => {
      this.#snapshotTimer = undefined;
      this.#takeSnapshot();
    }, delay);
  }

  #takeSnapshot(): void {
    const snapshot = this.#options.snapshot;
    if (snapshot === undefined || !this.#dirty) return;
    // A command that got in after the timer was set cancels it, so this is only a safeguard.
    if (this.#running > 0 || this.#entering > 0 || this.#snapshotting !== undefined) return;
    const container = this.#options.container();
    // A stopped container has nothing left to snapshot.
    if (!container?.running) {
      this.#dirty = false;
      return;
    }
    this.#dirty = false;
    let kept = false;
    // The hook runs from a then(), so this is pending when it's assigned even if the hook throws
    // before returning a promise; the cleanup below can't run first and leave it set for good.
    this.#snapshotting = Promise.resolve()
      .then(async () => {
        // A command kept across a restart of either end runs with no exec of ours open: a
        // snapshot would catch it halfway. Try again once it's quiet for the debounce.
        if ((await this.#keptJobs(container)) > 0) {
          kept = true;
          return;
        }
        await snapshot(container);
      })
      .catch((error: unknown) => {
        console.error("container snapshot failed", String(error));
        this.#dirty = true;
      })
      .finally(() => {
        this.#snapshotting = undefined;
        // A failure isn't retried until the next idle, so a broken snapshot can't loop.
        for (const release of this.#queue.splice(0)) release();
        if (kept) {
          this.#dirty = true;
          this.#scheduleSnapshot();
        }
      });
  }

  /**
   * Waits for the snapshot in progress, if any. A command arriving meanwhile still queues behind
   * it; use this to know a snapshot has been written, in tests or before destroy.
   */
  async settled(): Promise<void> {
    await this.#snapshotting;
  }

  /** How many commands remote-exec keeps in the container (`remote-exec jobs`); 0 if it can't tell. */
  async #keptJobs(container: PlatformContainer): Promise<number> {
    try {
      const p = await container.exec([this.#options.agentPath ?? AGENT_PATH, "jobs"], {
        user: ROOT,
        stdout: "pipe",
        stderr: "ignore",
      });
      const [code, out] = await Promise.all([p.exitCode, new Response(p.stdout).text()]);
      return code === 0 ? out.split("\n").filter((line) => line.trim() !== "").length : 0;
    } catch {
      return 0;
    }
  }

  /** The route an earlier instance kept, once. */
  #restore(): Promise<void> {
    const store = this.#options.routeStore;
    if (store === undefined) return Promise.resolve();
    this.#restoring ??= store.load().then(
      (saved) => {
        if (saved !== undefined) this.#restored = JSON.parse(saved) as Route;
      },
      () => undefined,
    );
    return this.#restoring;
  }

  /** Set the route this object has set up, and keep it for the next instance. */
  #setRoute(route: Route | undefined): void {
    this.#route = route;
    this.#restored = undefined;
    const store = this.#options.routeStore;
    if (store === undefined) return;
    // Only an egress route matters to the next instance; "none" or unknown are the same to it.
    void store
      .save(route?.kind === "egress" ? JSON.stringify(route) : undefined)
      .catch((error: unknown) => console.error("can't keep the container's route", String(error)));
  }

  #get(): PlatformContainer {
    const container = this.#options.container();
    if (!container) throw new Error("this Durable Object has no container binding");
    return container;
  }

  /**
   * Admit a command: start the container or route its network as `egress` needs, then count it
   * as a user of that route until `#leave()`. Commands wait for a start or re-route in progress,
   * then decide again. The admission itself is synchronous after the last await, so two commands
   * can't both see an unused container and route it two ways.
   */
  async #admit(egress: Egress | undefined): Promise<void> {
    await this.#restore();
    for (;;) {
      if (this.#starting !== undefined) {
        await this.#starting;
        continue;
      }
      const container = this.#get();
      const outbound = this.#options.outbound?.(egress);
      const wanted: Route =
        outbound === undefined
          ? { kind: "none" }
          : { kind: "egress", key: (this.#options.egressKey ?? plainEgressKey)(egress) };
      let setUp: Promise<void>;
      if (!container.running) {
        setUp = this.#start(container, outbound, wanted);
      } else if (this.#route !== undefined && sameRoute(this.#route, wanted)) {
        this.#users += 1;
        return;
      } else if (outbound === undefined) {
        // Nothing to route; a container this object routed can't be unrouted, and one it knows
        // nothing about (the Durable Object restarted) is taken as it is.
        if (this.#route?.kind === "egress")
          throw new Error(
            "this container's network is routed through another caller's egress, and this command has none: pass the egress with every command",
          );
        // The Durable Object restarted while the container ran, so how it's routed isn't known.
        // It may still send requests through an earlier caller's egress, which only a command
        // with an egress of its own can replace; intercepts can't be taken back.
        if (this.#route === undefined && this.#options.outbound !== undefined)
          throw new Error(
            "this container was running before this Durable Object started, so it may still be routed through an earlier caller's egress: pass an egress with this command, or destroy the container",
          );
        this.#setRoute(wanted);
        this.#users += 1;
        return;
      } else if (this.#users > 0) {
        throw new Error(
          `this container's network is routed for a different egress, and ${this.#users} command(s) using it are still running: wait for them to exit, or give each egress its own container`,
        );
      } else if (differs(this.#route ?? this.#restored, wanted)) {
        // Nothing of ours runs, but commands kept across a restart of either Durable Object may:
        // they'd send requests through the new egress. Re-route only once they're gone.
        setUp = this.#keptJobs(container).then((kept) => {
          if (kept > 0)
            throw new Error(
              `this container's network is routed for a different egress, and ${kept} command(s) kept across a restart are still running: wait for them to exit, or give each egress its own container`,
            );
          return this.#reroute(container, outbound, wanted);
        });
      } else {
        setUp = this.#reroute(container, outbound, wanted);
      }
      this.#starting = setUp;
      try {
        // Registered before any waiter's, so this command is admitted before they decide again.
        await setUp;
      } finally {
        if (this.#starting === setUp) this.#starting = undefined;
      }
      this.#users += 1;
      return;
    }
  }

  /** A command admitted by `#admit()` exited, or failed to start. */
  #leave(): void {
    this.#users -= 1;
  }

  async #start(
    container: PlatformContainer,
    outbound: Fetcher | undefined,
    route: Route,
  ): Promise<void> {
    const options = this.#options.startOptions();
    this.#setRoute(undefined);
    this.#trusted = false;
    try {
      container.start(
        outbound === undefined
          ? options
          : {
              enableInternet: false,
              ...options,
              env: { ...(options?.env as Record<string, string> | undefined), ...CA_ENV },
            },
      );
    } catch (error) {
      // Started some other way in the meantime: route it like any running container.
      if (container.running || /already running/i.test(String(error))) {
        if (outbound === undefined) this.#setRoute(route);
        else await this.#reroute(container, outbound, route);
        return;
      }
      throw error;
    }
    container.monitor().then(
      () => this.#options.onStopped?.(undefined),
      (error: unknown) => {
        // Also how a destroy() shows up (SIGKILL, exit 137): onStopped decides what it means.
        console.info("container stopped", String(error));
        this.#options.onStopped?.(error);
      },
    );
    await container
      .setInactivityTimeout?.(
        this.#options.inactivityTimeoutMs?.() ?? DEFAULT_INACTIVITY_TIMEOUT_MS,
      )
      .catch(() => undefined);
    if (outbound === undefined) this.#setRoute(route);
    else await this.#reroute(container, outbound, route);
  }

  /**
   * Send the running container's HTTP and HTTPS through `outbound`. Registering an intercept again
   * replaces the last one. The CA is the platform's whichever binding intercepts, so it's trusted
   * once per container; the script can run again after a restart of this object.
   */
  async #reroute(container: PlatformContainer, outbound: Fetcher, route: Route): Promise<void> {
    if (
      container.interceptAllOutboundHttp === undefined ||
      container.interceptOutboundHttps === undefined
    ) {
      throw new Error("this container can't route its egress: it has no outbound interception");
    }
    // Until both intercepts are in, the container's route is neither the old one nor this one.
    this.#route = undefined;
    await container.interceptAllOutboundHttp(outbound);
    await container.interceptOutboundHttps("*", outbound);
    if (!this.#trusted) {
      const trust = await container.exec(["sh", "-c", TRUST_CA_SCRIPT], {
        user: ROOT,
        stdout: "ignore",
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([
        trust.exitCode,
        new Response(trust.stderr).text(),
      ]);
      if (exitCode !== 0) {
        throw new Error(`the container can't trust its egress CA (exit ${exitCode}): ${stderr}`);
      }
      this.#trusted = true;
    }
    this.#setRoute(route);
  }

  async exec(
    cmd: string[],
    options?: ExecTargetOptions,
    egress?: Egress,
  ): Promise<ExecTargetProcess> {
    // Counted from the start, so no snapshot can begin between the wait and the platform's exec().
    this.#entering += 1;
    this.#cancelSnapshot();
    let process: PlatformProcess;
    try {
      await this.#afterSnapshot();
      await this.#admit(egress);
      try {
        // exec() waits for a container that's still starting.
        const routed = this.#route?.kind === "egress";
        process = await this.#get().exec(cmd, {
          ...options,
          // The start's env reaches only the entrypoint, so a routed command needs the CA itself.
          ...(routed
            ? { env: { ...(options?.env as Record<string, string> | undefined), ...CA_ENV } }
            : {}),
          user: options?.user ?? this.#options.user ?? ROOT,
        });
      } catch (error) {
        this.#leave();
        throw error;
      }
      this.#running += 1;
      this.#dirty = true;
    } finally {
      this.#entering -= 1;
      // A command that failed to start leaves the container as it was: snapshot only if it's dirty.
      this.#scheduleSnapshot();
    }
    const exited = () => {
      this.#leave();
      this.#running -= 1;
      if (this.#running === 0) this.#options.onIdle?.();
      this.#scheduleSnapshot();
    };
    process.exitCode.then(exited, exited);
    return new ProcessHandle(process);
  }

  /** Stops the container, after any snapshot in progress; a pending one is dropped. */
  async destroy(): Promise<void> {
    this.#cancelSnapshot();
    await this.#snapshotting;
    this.#dirty = false;
    const container = this.#get();
    if (container.running) await container.destroy?.();
  }
}

/** What `executor()` takes besides the start options: its hooks, all optional. */
export interface ExecutorOptions<Egress = undefined> {
  /** How long the container keeps running after the Durable Object goes idle, in ms. Default 10 minutes. */
  inactivityTimeoutMs?: number;
  /** Who commands run as when a call doesn't say. Default root (`0:0`). */
  user?: string;
  /** Where the container's HTTP and HTTPS go, given the call's egress: see `ContainerExecOptions`. */
  outbound?: (egress: Egress | undefined) => Fetcher | undefined;
  /** Identifies an egress: see `ContainerExecOptions`. */
  egressKey?: (egress: Egress | undefined) => string | undefined;
  /** Persist the container once it has been idle for `snapshotDebounceMs`: see `ContainerExecOptions`. */
  snapshot?: (container: PlatformContainer) => Promise<void>;
  /** Default 10 seconds. */
  snapshotDebounceMs?: number;
  onIdle?: () => void;
  onStopped?: (error: unknown) => void;
}

/** The key the container's route is kept under in the Durable Object's storage. */
const ROUTE_KEY = "computer:remote-exec:route";

/** Keeps the container's route in the Durable Object's storage, for the next instance. */
function storageRouteStore(ctx: DurableObjectState): RouteStore {
  return {
    load: async () => {
      const value = await ctx.storage.get<string>(ROUTE_KEY);
      return typeof value === "string" ? value : undefined;
    },
    save: async (route) => {
      if (route === undefined) await ctx.storage.delete(ROUTE_KEY);
      else await ctx.storage.put(ROUTE_KEY, route);
    },
  };
}

// A Durable Object that restarts while its container runs starts without a timeout.
function reapplyInactivityTimeout(
  ctx: DurableObjectState,
  container: PlatformContainer | undefined,
  timeoutMs: () => number,
): void {
  if (!container?.running) return;
  void ctx.blockConcurrencyWhile(async () => {
    await container.setInactivityTimeout?.(timeoutMs()).catch(() => undefined);
  });
}

/**
 * Remote exec for a Durable Object with a container: it starts the container on the first command
 * with `start` (the options `ctx.container.start()` takes, or a function that returns them, say to
 * start from a snapshot), and keeps it running for 10 minutes after the last. Hold it in a private
 * field and give the class an `exec()` that calls it, since RPC reaches only the class's methods:
 *
 * ```ts
 * export class Sandbox extends DurableObject<Env> {
 *   #executor = executor(this, { enableInternet: false });
 *   exec(...args: ExecArgs) {
 *     return this.#executor.exec(...args);
 *   }
 * }
 * ```
 *
 * `hooks` route the container's network, snapshot it, and so on; `ExecSandbox` is the same as a
 * base class with methods to override.
 */
export function executor<Egress = undefined>(
  owner: object,
  start: Record<string, unknown> | (() => Record<string, unknown> | undefined) | undefined,
  hooks: ExecutorOptions<Egress> = {},
): ContainerExec<Egress> {
  const ctx = (owner as { ctx?: DurableObjectState }).ctx;
  if (ctx === undefined) throw new TypeError("executor() takes the Durable Object, as `this`");
  const container = () => (ctx as unknown as { container?: PlatformContainer }).container;
  const timeout = () => hooks.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
  const exec = new ContainerExec<Egress>({
    container,
    startOptions: typeof start === "function" ? start : () => start,
    inactivityTimeoutMs: timeout,
    ...(hooks.user === undefined ? {} : { user: hooks.user }),
    ...(hooks.outbound === undefined ? {} : { outbound: hooks.outbound }),
    ...(hooks.egressKey === undefined ? {} : { egressKey: hooks.egressKey }),
    ...(hooks.snapshot === undefined ? {} : { snapshot: hooks.snapshot }),
    ...(hooks.snapshotDebounceMs === undefined
      ? {}
      : { snapshotDebounceMs: () => hooks.snapshotDebounceMs ?? DEFAULT_SNAPSHOT_DEBOUNCE_MS }),
    ...(hooks.onIdle === undefined ? {} : { onIdle: hooks.onIdle }),
    ...(hooks.onStopped === undefined ? {} : { onStopped: hooks.onStopped }),
    routeStore: storageRouteStore(ctx),
  });
  reapplyInactivityTimeout(ctx, container(), timeout);
  return exec;
}

/** The arguments of an executor's `exec()`, for a Durable Object's own `exec()` to take. */
export type ExecArgs<Egress = undefined> = Parameters<ContainerExec<Egress>["exec"]>;

/**
 * A Durable Object whose container runs its image's entrypoint (or `sleep infinity`) and takes
 * commands through exec(). Subclasses choose the start options, may route the container's network
 * through `outbound()`, and may persist the container with `snapshot()`, which runs once commands
 * have been quiet for `snapshotDebounceMs()` and holds new commands back while it runs. The other
 * hooks are `onIdle()` after commands finish, `onStopped()` and `onDestroy()`.
 *
 * `Egress` is what callers may pass as `exec()`'s third argument, for `outbound()` to route the
 * container by: credentials to add, a stub that decides, anything that crosses Workers RPC.
 */
export abstract class ExecSandbox<E = unknown, Egress = undefined>
  extends DurableObject<E>
  implements ExecTarget
{
  protected abstract startOptions(): Record<string, unknown> | undefined;
  /**
   * How long the container keeps running after the last call. Default 10 minutes. A method, not a
   * field: the base constructor needs it before a subclass's fields exist.
   */
  protected inactivityTimeoutMs(): number {
    return DEFAULT_INACTIVITY_TIMEOUT_MS;
  }

  /**
   * Where the container's HTTP and HTTPS go, given the `egress` the call passed to exec(). Return
   * a `Fetcher`, usually an entrypoint of this Worker (`this.ctx.exports.MyEgress({ props })`),
   * and the container sends every HTTP and HTTPS request through it, with the intercepting CA
   * trusted and `enableInternet` off unless `startOptions()` turns it on. The default, undefined,
   * leaves the network to the start options.
   */
  protected outbound(_egress: Egress | undefined): Fetcher | undefined {
    return undefined;
  }

  /**
   * Identifies an egress, so commands with the same one share the container's route. One with
   * another re-routes an idle container, and is refused while others still run. The default is
   * JSON for plain data and undefined, "can't tell", for anything else, such as a stub: override it
   * when the egress carries something stable to compare, like a tenant id.
   */
  protected egressKey(egress: Egress | undefined): string | undefined {
    return plainEgressKey(egress);
  }

  /**
   * Persist the container, once it has been idle for `snapshotDebounceMs()` after commands ran.
   * Define it to snapshot; there is no default. Record what you take, and have `startOptions()`
   * start from it:
   *
   * ```ts
   * protected async snapshot(container: PlatformContainer) {
   *   const { id } = await container.snapshotContainer!();
   *   await this.ctx.storage.put("snapshot", id);
   * }
   * ```
   *
   * Commands that arrive while it runs wait for it, in order. Use `container` directly, not
   * `this.exec()`, which would wait for this snapshot.
   */
  protected snapshot?(container: PlatformContainer): Promise<void>;

  /** How long the container must be idle before `snapshot()` runs, in ms. Default 10 seconds. */
  protected snapshotDebounceMs(): number {
    return DEFAULT_SNAPSHOT_DEBOUNCE_MS;
  }

  #execTarget: ContainerExec<Egress> | undefined;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    reapplyInactivityTimeout(ctx, this.#container(), () => this.inactivityTimeoutMs());
  }

  #container(): PlatformContainer | undefined {
    return (this.ctx as unknown as { container?: PlatformContainer }).container;
  }

  /**
   * Made on first use rather than in the constructor: a subclass can define `outbound` or
   * `snapshot` as a field, which is only set once this constructor has returned.
   * Built in the constructor, a sandbox with an `outbound` field would run unrouted.
   */
  get #exec(): ContainerExec<Egress> {
    this.#execTarget ??= new ContainerExec<Egress>({
      container: () => this.#container(),
      startOptions: () => this.startOptions(),
      inactivityTimeoutMs: () => this.inactivityTimeoutMs(),
      onIdle: () => this.onIdle(),
      onStopped: (error) => this.onStopped(error),
      // Only a sandbox that overrides outbound() routes, and so has a route to be unsure of.
      ...(this.outbound === ExecSandbox.prototype.outbound
        ? {}
        : { outbound: (egress: Egress | undefined) => this.outbound(egress) }),
      egressKey: (egress) => this.egressKey(egress),
      snapshot: this.#snapshotHook(),
      snapshotDebounceMs: () => this.snapshotDebounceMs(),
      routeStore: storageRouteStore(this.ctx),
    });
    return this.#execTarget;
  }

  /**
   * `ctx.container.exec()`, starting the container first if it isn't running. `egress` is given
   * to `outbound()` when the container's network isn't routed yet.
   */
  async exec(
    cmd: string[],
    options?: ExecTargetOptions,
    egress?: Egress,
  ): Promise<ExecTargetProcess> {
    return this.#exec.exec(cmd, options, egress);
  }

  /** Stops the container and forgets it. */
  async destroy(): Promise<void> {
    await this.#exec.destroy();
    await this.onDestroy();
  }

  protected get busy(): boolean {
    return this.#exec.running > 0;
  }

  #snapshotHook(): ((container: PlatformContainer) => Promise<void>) | undefined {
    const snapshot = this.snapshot;
    return snapshot === undefined ? undefined : (container) => snapshot.call(this, container);
  }

  /** Whether `snapshot()` is running; commands wait for it. */
  protected get snapshotting(): boolean {
    return this.#exec.snapshotting;
  }

  protected onIdle(): void {}
  protected onStopped(_error: unknown): void {}
  protected async onDestroy(): Promise<void> {}
}

/** The part of a sandbox that takes an egress with each command, such as an `ExecSandbox` stub. */
export interface EgressTarget<Egress> {
  exec(
    cmd: string[],
    options: ExecTargetOptions | undefined,
    egress: Egress,
  ): Promise<ExecTargetProcess>;
}

/**
 * An `ExecTarget` that passes `egress` with every command, for `createExecModule()`'s `target`:
 *
 * ```ts
 * target: () => withEgress(env.SANDBOX.getByName(id), { token }),
 * ```
 */
export function withEgress<Egress>(sandbox: EgressTarget<Egress>, egress: Egress): ExecTarget {
  return { exec: (cmd, options) => sandbox.exec(cmd, options, egress) };
}
