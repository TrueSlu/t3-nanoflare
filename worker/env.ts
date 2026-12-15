import type { HandRelay, PlanVault, RelayContainer } from "nanocode-ts/cloudflare/objects";
import type * as Python from "nanocode-ts/cloudflare/python";
import type * as Sandbox from "nanocode-ts/cloudflare/sandbox";
import type { Env as Machines } from "nanocode-ts/machines/cloudflare";

export const ACCOUNT = "owner";

export interface Env extends Machines.Env {
  BOAT_API_KEY?: string;
  BOAT_SANDBOX_ID?: string;
  BOAT_CALLS?: R2Bucket;
  GITHUB_TOKEN?: string;
  PYTHON?: Python.Service;
  SANDBOX?: Sandbox.Service;
  SANDBOX_BLOBS?: R2Bucket;
  AI: Ai;
  ASSETS: Fetcher;
  AI_GATEWAY_ID: string;
  OPENAI_SERVICE_TIER: string;
  MODEL_FIRST_BYTE_MS?: string;
  DO_LOCATION_HINT?: DurableObjectLocationHint;
  ACCESS_TOKEN_SHA256: string;
  CHAT_PUBLIC: string;
  HAND_RELAYS: DurableObjectNamespace<HandRelay>;
  PUBLIC_RATE: RateLimit;
  MCP_LISTINGS_KV: KVNamespace;
  MCP_LISTING_CACHE_TTL_S: string;
  PLANS: DurableObjectNamespace<PlanVault>;
  RELAY: DurableObjectNamespace<RelayContainer>;
  PLAN_SECRET?: string;
  TEMPO_SPONSOR_KEY?: string;
  TEMPO_SPONSOR_ACCOUNT?: string;
}
