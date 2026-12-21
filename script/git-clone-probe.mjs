// Deploys script/git-clone-probe/worker.ts, clones each repository
// on it through @cloudflare/computer/git, prints one JSON line per
// clone, then deletes the Worker. Run `npm run build` first: the
// Worker bundles packages/computer/dist.
//
// Usage, from the repository root:
//   node script/git-clone-probe.mjs <label> [repo-url ...]
//
// The label suffixes the Worker name, so two builds can be compared
// side by side. Without URLs it clones a fixed ladder of public
// repositories. Set CLOUDFLARE_ACCOUNT_ID on multi-account logins.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const [label, ...urls] = process.argv.slice(2);
if (!label) throw new Error("usage: node script/git-clone-probe.mjs <label> [repo-url ...]");

const repos = urls.length
  ? urls
  : [
      "https://github.com/sindresorhus/is-plain-obj",
      "https://github.com/expressjs/express",
      "https://github.com/honojs/hono",
      "https://github.com/vitejs/vite",
      "https://github.com/facebook/react",
      "https://github.com/cloudflare/workers-sdk",
    ];

const config = fileURLToPath(new URL("git-clone-probe/wrangler.jsonc", import.meta.url));
const name = `computer-git-clone-probe-${label}`;
const wrangler = (...args) =>
  execFileSync("npx", ["wrangler", ...args, "-c", config, "--name", name], { encoding: "utf8" });

try {
  const deployed = wrangler("deploy");
  const origin = deployed.match(/https:\/\/\S+\.workers\.dev/)?.[0];
  if (!origin) throw new Error(`no workers.dev URL in wrangler output:\n${deployed}`);
  for (const repo of repos) {
    const response = await fetch(`${origin}/?url=${encodeURIComponent(repo)}`, {
      signal: AbortSignal.timeout(600_000),
    }).catch((error) => ({ status: "fetch-error", text: async () => String(error) }));
    const body = await response.text();
    let result;
    try {
      result = JSON.parse(body);
    } catch {
      result = { ok: false, error: body.slice(0, 300) };
    }
    console.log(JSON.stringify({ label, repo, status: response.status, ...result }));
  }
} finally {
  wrangler("delete", "--force");
}
