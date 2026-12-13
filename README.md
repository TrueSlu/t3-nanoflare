<h1 align="center">durable-cloudflare</h1>

<p align="center">
  <a href="https://nanocode.xyz/cloudflare">Live Demo</a> · <a href="https://nanocode.xyz/experiments/durable-nanocode-on-cloudflare">How It Works</a> · <a href="https://nanocode.xyz/docs/guides/workers">Guide</a>
</p>

[nanocode](https://nanocode.xyz) agents in Cloudflare Durable Objects: one object per session, with the agent's journal in the object's own SQLite. A template and the source of [nanocode.xyz/cloudflare](https://nanocode.xyz/cloudflare).

<p align="center">
  <img alt="A turn goes from the client through the Worker to the session object, which journals in its SQLite and is restarted by an alarm after a reset" src="assets/session.svg" />
</p>

- **Durable.** Every model call and tool call is journaled. An object that resets mid-turn is started again by its alarm and continues from the last checkpoint.
- **No sandbox.** Code Mode cells run beside the agent in the object: bash on a workspace kept in the same SQLite, git, Python (nanocode-ts's python.wasm, in the same object) and WebAssembly.
- **One module.** The runtime is [nanocode-ts](https://github.com/nanocodexyz/nanocode-ts), the Nanocode durable agent harness compiled to WebAssembly. This repository holds the Worker, its tools and the page.

## Architecture

Production and local verification default to the four-worker split layout for low cold start and local Durable Object placement:

- **`worker/front.ts`** (`wrangler.front.jsonc`): Edge Worker running `Split.create()` (`nanocode-ts/cloudflare`) with slim `nanocode_wasm_front.wasm`, lean `nanocode_wasm_gates.wasm` `readModule` for read-only `GET /events` and cold `page()`, and `nanocode_resume.wasm` (total upload 4.45 MiB gzip, `front.js` 149 KB gzip, no `python.wasm`/`psh.wasm`/`interpreter.wasm`, 0 secrets).
- **`worker/sandbox.ts`** (`wrangler.sandbox.jsonc`): Isolated workspace Worker (`nanocode-ts/cloudflare/sandbox`) hosting `psh.wasm` + `interpreter.wasm` + cached `SqlFileSystem`, woken lazily on bash/git/wasm tool calls (0 secrets).
- **`worker/python.ts`** (`wrangler.python.jsonc`): Isolated Python Worker (`nanocode-ts/cloudflare/python`) hosting `python.wasm` + `python.data`, woken lazily on `python3` calls with its own 128 MiB isolate (0 secrets).
- **`worker/objects.ts`** (`wrangler.objects.jsonc`): Zero-WASM Durable Objects script (~1.4 MiB, 5 ms startup) for local-colo `AgentSession`, `Wallet`, `PlanVault`, and `RelayContainer` (holds secrets).
- **`worker/demo.ts`**: Public demo concerns (theme pages, public rate limits, GitHub archive proxy), kept separate from `worker/app.ts`.

## Run It

```sh
npm install
npm run dev               # Single-script wrangler dev at http://localhost:8787
npm run drill             # Crash a turn midway and verify alarm resume
npm run deploy:demo       # Deploy 4-worker split (python, sandbox, front, objects) to production
npm run deploy            # Single-script deploy (dev / personal account)
```

Model requests go through the account's AI Gateway (`AI_GATEWAY_ID` in `wrangler.jsonc`). `DECISIONS.md` records what each change established, with its measurements.
