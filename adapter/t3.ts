import type { Contracts } from "nanocode-ts";

export const t3: Contracts.HostTool = {
  name: "t3_mcp",
  description: 'Relay to the attached T3 Code MCP server. Call tools.t3_mcp({hand:"t3"}) to list tools and schemas, then tools.t3_mcp({hand:"t3",name,arguments}) to call a listed tool.',
  parameters: {
    type: "object",
    properties: { name: { type: "string" }, arguments: { type: "object" } },
    additionalProperties: false,
  },
};
