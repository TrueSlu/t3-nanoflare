import { Readable, Writable } from "node:stream";
import { createHash } from "node:crypto";
import { agent, ContentBlock, ndJsonStream, PROTOCOL_VERSION, type SessionInfo } from "@agentclientprotocol/sdk/experimental/v2";
import { mcp } from "./relay.js";
import { Session, transport } from "./session.js";
import { config, create, model, save, sessions } from "./store.js";

const opened = new Map<string, Session>();
function get(id: string) {
  const session = opened.get(id);
  if (!session) throw new Error("Unknown session");
  return session;
}

const app = agent()
  .onRequest("initialize", () => ({
    protocolVersion: PROTOCOL_VERSION,
    info: { name: "nanoflare", version: "1" },
    capabilities: { session: { mcp, prompt: {} } },
  }))
  .onRequest("session/new", ({ params, client }) => {
    const saved = create(params.cwd);
    opened.set(saved.id, new Session(saved, client, params.mcpServers ?? []));
    return { sessionId: saved.id, configOptions: config(saved) };
  })
  .onRequest("session/list", async ({ params }) => {
    const list: SessionInfo[] = [];
    for (const saved of sessions()) {
      if (params.cwd && saved.cwd !== params.cwd) continue;
      const { cwd, updatedAt, id } = saved;
      list.push({ cwd, updatedAt, sessionId: id, title: "Nanoflare " + id });
      for (const entry of await transport(saved).subagents!.agents()) {
        list.push({ cwd, updatedAt, sessionId: id + ":" + entry.agent_id, title: entry.role + " · " + entry.task });
      }
    }
    return { sessions: list };
  })
  .onRequest("session/resume", async ({ params, client }) => {
    const { sessionId, cwd, replayFrom } = params;
    const [root, child] = sessionId.split(":");
    const saved = sessions().find(s => s.id === root && s.cwd === cwd);
    if (!saved || (child !== undefined && sessionId !== root + ":" + Number(child))) throw new Error("Unknown session or project");
    if (replayFrom && replayFrom.type !== "start") throw new Error("Unsupported replay cursor");
    await opened.get(sessionId)?.close();
    const session = new Session(saved, client, params.mcpServers ?? [], child === undefined ? undefined : Number(child));
    await session.load(Boolean(replayFrom));
    opened.set(sessionId, session);
    return { configOptions: config(saved) };
  })
  .onRequest("session/set_config_option", ({ params }) => {
    const session = get(params.sessionId);
    const { saved } = session;
    if (session.child !== undefined || "abort" in session.phase) throw new Error("Cannot change this session now");
    const value = params.value;
    if (typeof value !== "string") throw new Error("Expected a selection");
    if (params.configId === "model") {
      const next = model(value);
      saved.model = next.id;
      saved.effort = next.effort;
    } else if (params.configId === "effort" && model(saved.model).efforts.some(e => e === value)) saved.effort = value;
    else throw new Error("Invalid config selection");
    if (session.phase.kind !== "new") save(saved);
    return { configOptions: config(saved) };
  })
  .onRequest("session/prompt", async ({ params }) => {
    const session = get(params.sessionId);
    const prompt = params.prompt.map(block => {
      if (ContentBlock.isResourceLink(block)) return block.name + " " + block.uri;
      if (!ContentBlock.isText(block)) throw new Error("Only text prompts are supported");
      return block.text;
    }).join("\n");
    const key = params.idempotencyKey == null ? undefined : createHash("sha256").update(params.idempotencyKey).digest("hex");
    if (key && session.saved.insertions[key]) return { messageId: session.saved.insertions[key] };
    const messageId = crypto.randomUUID();
    await session.prompt(prompt, messageId, key);
    await session.events.send({ sessionUpdate: "user_message", messageId, content: params.prompt });
    return { messageId };
  })
  .onNotification("session/cancel", async ({ params }) => {
    const [root, child] = params.sessionId.split(":");
    const session = opened.get(params.sessionId) ?? get(root);
    try {
      if (child !== undefined) await session.cloud.subagents!.interrupt(Number(child));
      else await session.cancel();
    } catch {
      await session.events.send({ sessionUpdate: "agent_message", messageId: crypto.randomUUID(), content: [{ type: "text", text: "Cancellation outcome unknown" }] });
    }
  })
  .onRequest("session/close", async ({ params }) => {
    await get(params.sessionId).close();
    opened.delete(params.sessionId);
    return {};
  });

const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
await connection.closed;
await Promise.all(Array.from(opened.values(), session => session.close()));
