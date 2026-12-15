import * as Objects from "nanocode-ts/cloudflare/objects";
import type { Env as Shared } from "./env";
import { wallets } from "./wallets";

// The Durable Objects of the split deployment, with no runner wasm, so an object waking up loads
// a small isolate. Work an object would run itself (watch socket turns, warms, alarm recovery)
// goes to the Worker's SessionRunner over RUNNER; requests reaching this script go to FRONT.
interface Env extends Shared {
  FRONT: Fetcher;
  RUNNER: Objects.Runner;
}

export const { AgentSession } = Objects.create<Env>({ activeCacheMs: 30_000, chaos: true, hands: "attached", runner: env => env.RUNNER });
export const { Wallet } = wallets;
export { HandRelay, PlanVault, RelayContainer } from "nanocode-ts/cloudflare/objects";

export default {
  fetch: (request, env) => env.FRONT.fetch(request),
} satisfies ExportedHandler<Env>;
