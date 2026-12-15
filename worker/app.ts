import { env as bindings } from "cloudflare:workers";
import { App, Cas, Gateway, Split } from "nanocode-ts/cloudflare";
import { Tempo } from "nanocode-ts/machines";
import { admitPublic, kvListings, serveDemoRoute, withTiming } from "./demo";
import type { Env } from "./env";
import { CLAUDE_MODELS } from "./models";
import { charge, privateTools, tools } from "./tools";
import { ACCOUNT, account, owner, visitor, VISITOR, wallets } from "./wallets";

const PUBLIC_ACCOUNT = "public";

const LOCATION_HINTS = new Set<DurableObjectLocationHint>(["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"]);

function withLocationHint(env: Env): Env {
  const hint = env.DO_LOCATION_HINT;
  if (!hint || !LOCATION_HINTS.has(hint)) return env;
  const sessions = env.SESSIONS;
  const hinted = new Proxy(sessions, {
    get(target, prop) {
      if (prop === "get") {
        return (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions) =>
          target.get(id, options?.locationHint ? options : { ...options, locationHint: hint });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, SESSIONS: hinted };
}


async function authenticate(request: Request, env: Env): Promise<string | null> {
  if (await owner(request, env)) return ACCOUNT;
  if (env.CHAT_PUBLIC !== "1") return null;
  const query = new URL(request.url).searchParams.get("visitor");
  return (await visitor(request)) ?? (query ? await visitor(new Request(request.url, { headers: { [VISITOR]: query } })) : null) ?? PUBLIC_ACCOUNT;
}

export interface LocalWorkspace {
  interpreter?: WebAssembly.Module;
  psh?: WebAssembly.Module;
  pythonModule?: WebAssembly.Module;
}

// Reference Cloudflare Worker for nanocode-ts:
// - worker/front.ts: slim front + gates + resume WASM (0 secrets; no python/psh/interpreter WASM)
// - worker/sandbox.ts: psh.wasm + interpreter.wasm + cached SqlFileSystem (woken lazily on bash/wasm calls)
// - worker/python.ts: python.wasm + python.data (woken lazily on python3 calls)
// - worker/objects.ts: Durable Objects (0 WASM, ~1.4 MiB, local colo placement, holds secrets)
function baseOptions(local?: LocalWorkspace): App.create.Options<Env> {
  const env = bindings as Env;
  return {
    activeCacheMs: 30_000,
    authenticate,
    chaos: true,
    durableSubagents: true,
    egress: wallets.egress(env =>
      Gateway.create(env.AI, {
        id: env.AI_GATEWAY_ID,
        serviceTier: env.OPENAI_SERVICE_TIER,
        firstByteMs: Number(env.MODEL_FIRST_BYTE_MS) || undefined,
      }),
    ),
    limits: session => (session.provider === "claude" && session.model && !CLAUDE_MODELS.has(session.model) ? { max_tokens: Tempo.outputTokens } : undefined),
    payers: ["deployment", "plan", "wallet"],
    plans: { vault: env => env.PLANS, relay: env => env.RELAY, account },
    retainedTurns: 8,
    github: { token: (env, authority) => authority.account_id === ACCOUNT && env.CHAT_PUBLIC !== "1" ? env.GITHUB_TOKEN : undefined },
    tools: env.CHAT_PUBLIC === "1" ? charge : env.BOAT_CALLS && env.BOAT_API_KEY && env.BOAT_SANDBOX_ID ? tools : privateTools,
    workspace: {
      blobs: (_authority, env) => (env.SANDBOX_BLOBS ? Cas.r2(env.SANDBOX_BLOBS, { prefix: "" }) : undefined),
      ...(local?.interpreter ? { interpreter: local.interpreter } : {}),
      ...(local?.psh ? { psh: local.psh } : {}),
      ...(local?.pythonModule ? { pythonModule: local.pythonModule } : {}),
      python: env => env.PYTHON,
      sandbox: env => env.SANDBOX,
    },
    ...wallets.nanocode,
    hands: "attached",
    ...(wallets.nanocode.mcp ? { mcp: { ...wallets.nanocode.mcp, store: kvListings } } : {}),
  };
}

function wrapHandler(nanocode: App.create.ReturnType<Env>) {
  const handler = {
    async fetch(request, env, ctx) {
      const demo = serveDemoRoute(request, env);
      if (demo) return demo;
      const started = performance.now();
      const { refused, request: forwarded } = await admitPublic(request, env);
      const admitted = performance.now();
      const routedEnv = withLocationHint(env);
      const response = refused ?? (await wallets.fetch(forwarded, routedEnv)) ?? (await nanocode.fetch(forwarded, routedEnv, ctx));
      return withTiming(response, started, admitted);
    },
  } satisfies ExportedHandler<Env>;

  return { handler, nanocode };
}

export function createApp(local?: LocalWorkspace) {
  return wrapHandler(App.create<Env>(baseOptions(local)));
}

export function createSplitApp() {
  return wrapHandler(Split.create<Env>(baseOptions()));
}
