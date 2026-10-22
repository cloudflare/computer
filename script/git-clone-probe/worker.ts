// Worker for script/git-clone-probe.mjs. Each request clones one
// repository into a fresh Durable Object's workspace through
// @cloudflare/computer/git, reports the outcome, and wipes the object.

import { DurableObject } from "cloudflare:workers";

import { Workspace } from "@cloudflare/computer";
import { createGitClient } from "@cloudflare/computer/git";

interface Env {
  PROBE: DurableObjectNamespace<CloneProbe>;
}

export class CloneProbe extends DurableObject<Env> {
  async clone(url: string, depth: number): Promise<Record<string, unknown>> {
    const started = Date.now();
    try {
      const ws = new Workspace({ storage: this.ctx.storage, git: createGitClient() });
      await ws.ready();
      await ws.git.clone({ url, depth });
      const files = (await ws.git.lsFiles()).length;
      return { ok: true, seconds: (Date.now() - started) / 1000, files };
    } catch (error) {
      return { ok: false, seconds: (Date.now() - started) / 1000, error: String(error) };
    } finally {
      await this.ctx.storage.deleteAll();
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const url = params.get("url");
    if (!url) return new Response("missing ?url=", { status: 400 });
    const depth = Number(params.get("depth") ?? 1);
    const probe = env.PROBE.get(env.PROBE.newUniqueId());
    try {
      return Response.json(await probe.clone(url, depth));
    } catch (error) {
      // An object that exceeds its memory limit is reset, and the
      // call rejects here instead of returning.
      return Response.json({ ok: false, error: String(error) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
