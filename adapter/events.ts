import type { AgentContext, SessionUpdate, StateUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { Contracts } from "nanocode-ts";
import { LiveEvent, Subagents } from "nanocode-ts/client";

type Message = { id: number; body: string; to: number; from: { agent_id?: number } };
type Update = Subagents.Update & {
  event?: unknown;
  message?: { message_id: number; thread: { messages: Message[] } };
};
const text = (text: string) => ({ type: "text" as const, text });
export const failed = (message: string): StateUpdate => ({ state: "idle", stopReason: "error", error: { code: -32603, message } });

export function status(value: Contracts.AgentStatus): StateUpdate {
  switch (value.state) {
    case "failed": return failed(value.error);
    case "interrupted": case "closed": return { state: "idle", stopReason: "cancelled" };
    case "completed": return { state: "idle", stopReason: "end_turn" };
    default: return { state: "running" };
  }
}

export class Events {
  readonly parents = new Map<number, string>();
  readonly lengths = new Map<string, number>();
  readonly messages = new Set<number>();

  constructor(readonly client: AgentContext, readonly root: string, readonly child?: number) {}

  id(child = this.child) {
    return child === undefined ? this.root : this.root + ":" + child;
  }

  send(update: SessionUpdate, sessionId = this.id()) {
    return this.client.notify("session/update", { sessionId, update });
  }

  async logged(entry: Contracts.LoggedEvent) {
    const body = entry.event as { source?: string; event?: { type: string; payload: { input?: string } } };
    if (body.source === "agent" && body.event?.type === "input.accepted" && body.event.payload.input) {
      await this.send({ sessionUpdate: "user_message", messageId: entry.request_id ?? String(entry.seq), content: [text(body.event.payload.input)] });
    }
    const event = LiveEvent.fromLogged(entry);
    if (event) await this.push(event);
  }

  async push(event: LiveEvent.LiveEvent, sessionId = this.id()) {
    if (event.type === "subagent") return this.subagent(event.update as Update, event);
    if (event.type === "text" || event.type === "reasoning") {
      const messageId = [sessionId, event.request_id, event.item].join("/");
      const have = this.lengths.get(messageId) ?? 0;
      const offset = typeof event.offset === "number" ? event.offset : have;
      const delta = String(event.delta).slice(Math.max(0, have - offset));
      if (!delta) return;
      this.lengths.set(messageId, have + delta.length);
      const chunk = { messageId, content: text(delta) };
      await this.send(event.type === "text" ? { sessionUpdate: "agent_message_chunk", ...chunk } : { sessionUpdate: "agent_thought_chunk", ...chunk }, sessionId);
    }
    if (event.type === "tool_start" || event.type === "tool_end") {
      await this.send({
        sessionUpdate: "tool_call_update", toolCallId: String(event.call_id), title: String(event.name),
        status: event.type === "tool_start" ? "in_progress" : event.status === "failed" ? "failed" : "completed",
        rawInput: event.args, rawOutput: event.result,
      }, sessionId);
    }
  }

  private async subagent(update: Update, event: LiveEvent.LiveEvent): Promise<void> {
    if (update.type === "message" && update.message) {
      const message = update.message.thread.messages.find(m => m.id === update.message!.message_id);
      if (!message || this.messages.has(message.id)) return;
      this.messages.add(message.id);
      const recipient = this.id(message.to);
      const sender = message.from.agent_id === undefined ? this.root : this.id(message.from.agent_id);
      await this.send({ sessionUpdate: "session_message", messageId: "msg-" + message.id, senderSessionId: sender, recipientSessionId: recipient, content: [text(message.body)] }, this.child === undefined ? recipient : this.id());
      return;
    }
    const id = update.type === "added" ? update.agent?.id : update.id;
    if (typeof id !== "number" || (this.child !== undefined && this.child !== id)) return;
    const child = this.id(id);
    if (update.type === "added") {
      const parent = typeof update.agent?.parent === "number" ? this.id(update.agent.parent) : this.root;
      this.parents.set(id, parent);
      const task = String(update.agent?.task ?? "");
      if (this.child === undefined) {
        await this.send({ sessionUpdate: "subagent_update", sessionId: child, title: String(update.agent?.role ?? "Agent " + id), description: task, state: { state: "running" }, capabilities: { cancel: {} } }, parent);
        await this.send({ sessionUpdate: "session_message", senderSessionId: parent, recipientSessionId: child, messageId: "task-" + id, content: [text(task)] }, child);
      } else await this.send({ sessionUpdate: "user_message", messageId: "task-" + id, content: [text(task)] });
    } else if (update.type === "event") {
      const next = LiveEvent.fromLogged({ event: { source: "agent", event: update.event }, request_id: String(event.request_id), seq: Number(event.seq), created_at: Number(event.at) });
      if (next) await this.push(next, child);
    } else if (update.type === "status" || update.type === "completion") {
      const result = update.status as Contracts.AgentStatus;
      if (update.type === "completion" && result.state === "completed" && result.output != null) {
        await this.send({ sessionUpdate: "agent_message", messageId: "result-" + event.seq, content: [text(typeof result.output === "string" ? result.output : JSON.stringify(result.output))] }, child);
      }
      if (this.child === undefined) await this.send({ sessionUpdate: "subagent_update", sessionId: child, state: status(result) }, this.parents.get(id) ?? this.root);
    }
  }
}
