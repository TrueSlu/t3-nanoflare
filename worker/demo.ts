import { Remote } from "nanocode-ts";
import { Limit, Relay } from "nanocode-ts/cloudflare";
import * as Account from "nanocode-ts/machines/server";
import type { Env } from "./env";
import { PLAN_MODELS, PUBLIC_MODELS } from "./models";
import { owner, visitor } from "./wallets";

const THEMES = new Map([
  ["claude", "/claude"],
  ["codex", "/chatgpt"],
  ["nanocode", "/nanocode"],
]);
const PUBLIC_PROMPT_CHARACTERS = 2000;
const PUBLIC_ROUTE = /^\/(?:sessions\/[^/]+\/(?:turns(?:\/[^/]+(?:\/cancel)?)?|events|crash|warm|hands(?:\/[^/]+)?|files(?:\/.+)?|blobs\/[^/]+)|v1\/(?:keys|me)|api\/device\/(?:code|token)|plans(?:\/(?:claude|codex)(?:\/(?:sign-in|complete))?)?)$/;
const ARCHIVE = /^\/api\/github\/([\w.-]+)\/([\w.-]+)\/(.+)$/;

const refuse = (error: string, status: number) => Response.json({ error }, { status });

async function archive(pathname: string): Promise<Response> {
  const match = ARCHIVE.exec(pathname);
  if (!match) return refuse("use /api/github/OWNER/REPO/REF", 404);
  const upstream = await fetch(`https://codeload.github.com/${match[1]}/${match[2]}/tar.gz/${match[3]}`, {
    headers: { "user-agent": "nanocode-cloudflare-durable" },
  });
  return new Response(upstream.body, {
    headers: {
      "cache-control": "public, max-age=300",
      "content-type": upstream.headers.get("content-type") ?? "application/x-gzip",
    },
    status: upstream.status,
  });
}

async function onPlan(request: Request, env: Env, provider: unknown): Promise<boolean> {
  const name = await visitor(request);
  if (!name || (provider !== "claude" && provider !== "codex")) return false;
  return await env.PLANS.get(env.PLANS.idFromName(name)).signedIn(provider).catch(() => false);
}

export function kvListings(env: Env) {
  return {
    get: (key: string) => env.MCP_LISTINGS_KV.get(key, { cacheTtl: Number(env.MCP_LISTING_CACHE_TTL_S) }),
    put: (key: string, value: string, ttlMs: number) =>
      env.MCP_LISTINGS_KV.put(key, value, { expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000)) }),
  };
}

export function serveDemoRoute(request: Request, env: Env): Promise<Response> | Response | undefined {
  const { pathname, searchParams } = new URL(request.url);
  if ((request.method === "GET" || request.method === "HEAD") && pathname === "/") {
    const page = THEMES.get(searchParams.get("theme") ?? "nanocode");
    return page ? env.ASSETS.fetch(new URL(page, request.url), { method: request.method }) : refuse("theme is claude, codex or nanocode", 404);
  }
  if (request.method === "POST" && (pathname === "/api/device/code" || pathname === "/api/device/token")) {
    return Account.device(request, pathname.slice("/api/device/".length));
  }
  if (request.method === "GET" && pathname.startsWith("/api/github/")) return archive(pathname);
  if (request.method === "GET" && pathname === "/install") return Response.redirect("https://nanocode.xyz/install", 308);
  if ((request.method === "GET" || request.method === "HEAD") && pathname === "/how-it-works") {
    return Response.redirect("https://nanocode.xyz/experiments/durable-nanocode-on-cloudflare", 308);
  }
  if (request.method === "GET" && pathname === "/relay") return Relay.route(request, { namespace: env.HAND_RELAYS });
  return undefined;
}

export async function admitPublic(
  request: Request,
  env: Env,
): Promise<{ refused?: Response; request: Request }> {
  if (env.CHAT_PUBLIC !== "1" || (await owner(request, env))) return { request };
  const { pathname } = new URL(request.url);
  if (pathname === "/health") return { request };
  if (!PUBLIC_ROUTE.test(pathname)) return { refused: refuse("this route needs the access token", 403), request };
  if (
    /\/hands(?:\/[^/]+)?$/.test(pathname) &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
    !Remote.bearerToken(request)?.startsWith("nch_")
  ) {
    return { refused: refuse("hands attach with the session's hand token", 403), request };
  }
  const isReadOnlyPoll =
    (request.method === "GET" || request.method === "HEAD") &&
    /\/(?:events|files(?:\/.+)?)$/.test(pathname);
  if (
    !isReadOnlyPoll &&
    !(await env.PUBLIC_RATE.limit({ key: Limit.client(request.headers.get("cf-connecting-ip")!) })).success
  ) {
    return { refused: refuse("too many requests, try again in a minute", 429), request };
  }
  if (request.method !== "POST" || !/\/(?:turns|warm)$/.test(pathname)) return { request };
  const raw = await request.text();
  const nextRequest = new Request(request.url, {
    body: raw,
    headers: request.headers,
    method: request.method,
  });
  let body: { model?: unknown; payer?: unknown; prompt?: unknown; provider?: unknown; thinking?: unknown } | undefined;
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    body = undefined;
  }
  if (typeof body?.prompt === "string" && body.prompt.length > PUBLIC_PROMPT_CHARACTERS) {
    return { refused: refuse(`prompts are limited to ${PUBLIC_PROMPT_CHARACTERS} characters`, 413), request: nextRequest };
  }
  const provider = body?.provider ?? "claude";
  const model = String(body?.model ?? (provider === "codex" ? "gpt-6.1-sol" : env.CLAUDE_MODEL ?? "claude-opus-5-5"));
  const payer = body?.payer;
  if (payer === "wallet") {
    return {
      refused: provider === "claude" || provider === "codex" ? undefined : refuse("provider is claude or codex", 400),
      request: nextRequest,
    };
  }
  const open = PUBLIC_MODELS[model];
  const fits = open?.provider === provider && (body?.thinking === undefined || open.efforts.includes(String(body.thinking)));
  const planned = payer === "plan" || (payer === undefined && !fits && (await onPlan(nextRequest, env, provider)));
  const catalog = payer === "plan" ? PLAN_MODELS : planned ? { ...PUBLIC_MODELS, ...PLAN_MODELS } : PUBLIC_MODELS;
  const allowed = catalog[model];
  if (!allowed || allowed.provider !== provider) {
    return {
      refused: refuse(
        payer === "plan"
          ? `your plan serves ${Object.keys(catalog).join(", ")}`
          : `this deployment serves ${Object.keys(catalog).join(", ")}, and more with Tempo ID or your own ChatGPT or Claude plan`,
        403,
      ),
      request: nextRequest,
    };
  }
  if (body?.thinking !== undefined && !allowed.efforts.includes(String(body.thinking))) {
    return { refused: refuse(`${model} takes ${allowed.efforts.join(", ")}`, 403), request: nextRequest };
  }
  return { request: nextRequest };
}

let loaded: number | undefined;
let served = 0;

export function withTiming(response: Response, started: number, admitted: number): Response {
  loaded ??= Date.now();
  served++;
  if (response.webSocket || response.status === 101) return response;
  const timed = new Response(response.body, response);
  timed.headers.append(
    "server-timing",
    `admit;dur=${Math.round(admitted - started)}, worker;dur=${Math.round(performance.now() - started)}, isolate;dur=${Date.now() - loaded};desc=${served}`,
  );
  return timed;
}
