import { readFile } from "node:fs/promises";
import { assertSupportedMcpServers, McpServer } from "@agentclientprotocol/sdk/experimental/v2";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hand, type Contracts } from "nanocode-ts";
import type { Relay } from "nanocode-ts/client";
import { t3 } from "./t3.js";

export const mcp = { stdio: {}, http: {} };
let wasm: Promise<WebAssembly.Module> | undefined;

function unavailable(): never {
  throw new Error("No local workspace or network access");
}

export async function relay(servers: McpServer[], source: Relay.Source) {
  const selected = servers.filter(server => server.name === "t3-code");
  if (!selected.length) return;
  assertSupportedMcpServers(selected, mcp);
  const server = selected[0];
  const client = new Client({ name: "nanoflare", version: "1" });
  try {
    if (McpServer.isStdio(server)) {
      await client.connect(new StdioClientTransport({
        command: server.command, args: server.args, stderr: "ignore",
        env: Object.fromEntries((server.env ?? []).map(entry => [entry.name, entry.value])),
      }));
    } else if (McpServer.isHttp(server)) {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: Object.fromEntries((server.headers ?? []).map(entry => [entry.name, entry.value])) },
      }));
    } else throw new Error("Unsupported T3 MCP transport");
    const definitions: Contracts.HostTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      for (const tool of page.tools) {
        definitions.push({ name: tool.name, description: tool.description ?? tool.name, parameters: tool.inputSchema });
      }
      cursor = page.nextCursor;
    } while (cursor);
    const access = await source.hand();
    if (!access) throw new Error("Missing hand access");
    wasm ??= readFile(new URL(import.meta.resolve("nanocode-ts/nanocode_wasm.wasm"))).then(bytes => WebAssembly.compile(bytes));
    const hand = await Hand.connect(await wasm, {
      ...access, url: access.url.replace(/\/hands\/machine$/, "/hands/t3"), name: "t3", toolsOnly: true,
      cwd: { toJSON: () => null } as unknown as string,
      workspace: { read: unavailable, write: unavailable, remove: unavailable, run: unavailable },
      fetch: unavailable,
      tools: {
        definitions: [t3],
        async call(tool, input, signal) {
          if (tool !== t3.name) throw new Error("Unknown relay tool");
          const { name, arguments: args } = input as { name?: string; arguments?: Record<string, unknown> };
          if (name === undefined && args === undefined) return definitions;
          if (!definitions.some(tool => tool.name === name)) throw new Error("Unknown T3 tool");
          return client.callTool({ name: name!, arguments: args ?? {} }, undefined, { signal });
        },
      },
    });
    return { close: async () => { hand.close(); await client.close(); }, closed: hand.closed };
  } catch (error) {
    await client.close();
    throw error;
  }
}
