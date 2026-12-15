import * as Wallets from "nanocode-ts/machines/cloudflare/wallets";
import * as Account from "nanocode-ts/machines/server";
import { ACCOUNT, type Env } from "./env";

// The account and wallet setup both scripts share: the Worker routes wallet requests, and the
// objects script holds the Wallet class. Nothing here may import the runner, which brings its wasm.

export const visitor = Account.visitor;
export const VISITOR = Account.visitorHeader;

const DIGEST = /^[0-9a-f]{64}$/;
export { ACCOUNT };

const ownerChecks = new WeakMap<Request, Promise<boolean>>();

export function owner(request: Request, env: Env): Promise<boolean> {
  const cached = ownerChecks.get(request);
  if (cached) return cached;
  const check = (async () => {
    const header = request.headers.get("authorization") ?? "";
    if (!DIGEST.test(env.ACCESS_TOKEN_SHA256) || !header.startsWith("Bearer ")) return false;
    const actual = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(header.slice("Bearer ".length)));
    const expected = Uint8Array.from(env.ACCESS_TOKEN_SHA256.match(/../g)!, byte => parseInt(byte, 16));
    return crypto.subtle.timingSafeEqual(actual, expected);
  })();
  ownerChecks.set(request, check);
  return check;
}

export async function account(request: Request, env: Env): Promise<string | null> {
  if (await owner(request, env)) return ACCOUNT;
  return env.CHAT_PUBLIC === "1" ? visitor(request) : null;
}

const hex = (name: string, value: string | undefined): `0x${string}` | undefined => {
  if (value === undefined) return undefined;
  if (!/^0x[0-9a-fA-F]+$/.test(value)) throw new Error(`${name} is not a 0x-prefixed hex string`);
  return value as `0x${string}`;
};

const sponsor = (env: Env) => {
  const key = hex("TEMPO_SPONSOR_KEY", env.TEMPO_SPONSOR_KEY);
  return key && {
    key,
    account: hex("TEMPO_SPONSOR_ACCOUNT", env.TEMPO_SPONSOR_ACCOUNT),
    allowance: { budget: "0.05", calls: 10, windowMs: 3_600_000 },
    deposit: { opening: "0.01", topUp: "0.01", maximum: "0.05" },
  };
};

export const wallets = Wallets.create<Env>({ account, kv: true, scripts: true, sponsor });
