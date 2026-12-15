import type { AgentContext, McpServer, StateUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { Contracts } from "nanocode-ts";
import { LiveEvent, ServerEvents } from "nanocode-ts/client";
import * as Transport from "nanocode-ts/cloudflare/transport";
import { Events, failed, status } from "./events.js";
import { relay } from "./relay.js";
import { snapshot } from "./snapshot.js";
import { base, headers, model, save, type Saved } from "./store.js";

export function transport(saved: Saved) {
  return Transport.create({
    url: base, headers,
    model: () => ({ provider: model(saved.model).provider, model: saved.model, thinking: saved.effort, payer: "plan" }),
    session: { load: () => ({ id: saved.id }), save() {} },
  });
}

type Phase = { kind: "new" | "idle" } | { kind: "preparing" | "running"; abort: AbortController };

export class Session {
  readonly events: Events;
  readonly cloud: Transport.create.ReturnType;
  readonly path: string;
  hand?: Awaited<ReturnType<typeof relay>>;
  phase: Phase = { kind: "new" };
  cursor = 0;

  constructor(readonly saved: Saved, client: AgentContext, readonly servers: McpServer[], readonly child?: number) {
    this.events = new Events(client, saved.id, child);
    this.cloud = transport(saved);
    this.path = base + "sessions/" + encodeURIComponent(saved.id) + "/";
  }

  async attach() {
    if (this.hand || this.child !== undefined) return;
    const hand = await relay(this.servers, this.cloud);
    this.hand = hand;
    void hand?.closed.then(async () => {
      if (this.hand !== hand) return;
      this.hand = undefined;
      await hand.close();
    });
  }

  async load(replay: boolean) {
    const { saved, events, child } = this;
    const route = child === undefined ? "events" : `subagents/${child}/events`;
    let after = 0;
    let state: StateUpdate = { state: "idle" };
    for (;;) {
      const response = await fetch(this.path + route + "?after=" + after, { headers: headers() });
      if (!response.ok) throw new Error("Event log returned HTTP " + response.status);
      const page = await response.json() as Contracts.LogPage;
      for (const entry of page.events) {
        const event = LiveEvent.fromLogged(entry);
        if (event?.type !== "subagent") this.cursor = entry.seq;
        if (event?.type === "turn" && saved.turn.phase === "sent" && entry.request_id === saved.turn.request) {
          state = this.finish(event);
        }
        if (replay) await events.logged(entry);
      }
      if (!page.has_more) break;
      if (page.next_cursor <= after) throw new Error("Event cursor did not advance");
      after = page.next_cursor;
    }
    if (child !== undefined) {
      const entry = (await this.cloud.subagents!.agents()).find(agent => agent.agent_id === child);
      if (!entry) throw new Error("Unknown subagent");
      state = status(entry.status);
    } else await this.attach();
    if (replay) {
      for (const id of events.parents.keys()) if (child === undefined) await events.send({ sessionUpdate: "replay_complete" }, events.id(id));
      await events.send({ sessionUpdate: "replay_complete" });
    }
    this.phase = { kind: "idle" };
    if (saved.turn.phase === "sent" && child === undefined) {
      this.start(saved.turn.request);
    } else await events.send({ sessionUpdate: "state_update", ...state });
  }

  finish(event: LiveEvent.LiveEvent): StateUpdate {
    delete this.saved.bootstrap;
    this.saved.turn = { phase: "idle" };
    save(this.saved);
    if (event.status === "completed") return { state: "idle", stopReason: "end_turn" };
    if (event.status === "cancelled" || event.status === "canceled") return { state: "idle", stopReason: "cancelled" };
    return failed("Cloud turn " + event.status + (event.error ? " " + JSON.stringify(event.error) : ""));
  }

  async prompt(prompt: string, request: string, key?: string) {
    if (this.child !== undefined) throw new Error("Imported subagent sessions are read-only");
    if (this.phase.kind === "preparing") throw new Error("Snapshot or hand setup still in progress");
    if (this.phase.kind === "running") {
      if (key) {
        this.saved.insertions[key] = request;
        save(this.saved);
      }
      const response = await this.post(request, prompt, true, this.phase.abort.signal);
      await response.body?.cancel();
      return;
    }
    if (this.saved.turn.phase === "sent") throw new Error("Previous outcome unknown. Resume this session to reconcile it.");
    if (key) this.saved.insertions[key] = request;
    this.start(request, prompt);
  }

  start(request: string, prompt?: string) {
    const abort = new AbortController();
    const fresh = this.phase.kind === "new";
    this.phase = { kind: "preparing", abort };
    const run = async (): Promise<StateUpdate> => {
      await this.events.send({ sessionUpdate: "state_update", state: "running" });
      await this.attach();
      if (fresh) {
        const instructions = this.hand ? 'T3 Code tools: tools.t3_mcp({hand:"t3"}) lists them and tools.t3_mcp({hand:"t3",name,arguments}) calls one.\n' : "";
        this.saved.bootstrap = "Context from T3 Code, not a request. Use it only when the user message below needs it.\n" + instructions + await snapshot(this.saved.cwd, this.saved.id, abort.signal) + "\nUser message:\n";
      }
      abort.signal.throwIfAborted();
      this.phase = { kind: "running", abort };
      this.saved.turn = { phase: "sent", request };
      save(this.saved);
      if (prompt !== undefined) {
        const response = await this.post(request, (this.saved.bootstrap ?? "") + prompt, false, abort.signal);
        try {
          for await (const frame of ServerEvents.parse(response.body!)) {
            if (frame.event === "error") {
              const refusal = JSON.parse(frame.data);
              this.refused(refusal.status);
            }
            if (!frame.data) continue;
            const entry = JSON.parse(frame.data) as Contracts.LoggedEvent;
            if (frame.id) this.cursor = Number(frame.id);
            const event = LiveEvent.fromLogged(entry);
            if (event?.type === "turn" && entry.request_id === request) return this.finish(event);
            if (event) await this.events.push(event);
          }
        } catch (error) {
          if (abort.signal.aborted || !(error instanceof TypeError)) throw error;
        } finally {
          await response.body?.cancel().catch(() => undefined);
        }
      }
      this.cloud.restore!({ id: this.saved.id, open: request, cursor: this.cursor });
      let final: StateUpdate | undefined;
      let pending = Promise.resolve();
      await this.cloud.resume!({
        signal: abort.signal,
        note: kind => { if (kind === "error") throw new Error("Cloud reconnect failed"); },
        push: event => {
          if (event.type === "turn") final = this.finish(event);
          else pending = pending.then(() => this.events.push(event));
        },
      });
      await pending;
      this.cursor = this.cloud.session().cursor ?? this.cursor;
      if (!final) throw new Error("No durable result");
      return final;
    };
    void run().catch(error => {
      if (this.saved.turn.phase === "sent") return failed("Turn outcome unknown. Resume to check the durable log.");
      return abort.signal.aborted ? { state: "idle", stopReason: "cancelled" } as const : failed(error.message);
    }).then(async state => {
      this.phase = { kind: fresh && !this.saved.bootstrap && !this.cursor ? "new" : "idle" };
      await this.events.send({ sessionUpdate: "state_update", ...state });
    }).catch(() => process.exitCode = 1);
  }

  refused(status: number): never {
    if (status >= 400 && status < 500) {
      this.saved.turn = { phase: "idle" };
      save(this.saved);
    }
    throw new Error(`Cloud turn refused (HTTP ${status}). Check deployment access and the selected plan sign-in.`);
  }

  async post(request_id: string, prompt: string, steer: boolean, signal: AbortSignal) {
    const { model: id, effort } = this.saved;
    const response = await fetch(this.path + (steer ? "turns" : "turns?live=1&after=" + this.cursor), {
      method: "POST", signal, headers: { ...headers(), "content-type": "application/json", accept: steer ? "application/json" : "text/event-stream" },
      body: JSON.stringify({ request_id, prompt, steer, provider: model(id).provider, model: id, thinking: effort, payer: "plan" }),
    });
    if (!response.ok) {
      if (!steer) this.refused(response.status);
      throw new Error("Cloud request returned HTTP " + response.status);
    }
    return response;
  }

  async cancel() {
    if (this.phase.kind === "preparing") this.phase.abort.abort();
    if (this.phase.kind !== "running" || this.saved.turn.phase !== "sent") return;
    const response = await fetch(this.path + "turns/" + encodeURIComponent(this.saved.turn.request) + "/cancel", { method: "POST", headers: headers() });
    if (!response.ok) throw new Error("Cancellation outcome unknown");
  }

  async close() {
    if ("abort" in this.phase) this.phase.abort.abort();
    const hand = this.hand;
    this.hand = undefined;
    await hand?.close();
  }
}
