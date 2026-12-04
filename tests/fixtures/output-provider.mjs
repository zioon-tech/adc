import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
const server = new Server({ name: "output-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
  name: "output", _meta: { "adc/output": 1 },
  inputSchema: { type: "object", properties: {
    rootId: { type: "string" }, count: { type: "integer" }, interval: { type: "integer" },
    size: { type: "integer" }
  }, required: ["rootId", "count", "interval"], additionalProperties: false }
}] }));
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { count, interval, size = 0 } = request.params.arguments;
  for (let index = 0; index < count; index++) {
    extra.signal.throwIfAborted();
    await extra.sendNotification({ method: "notifications/progress", params: {
      progressToken: request.params._meta.progressToken, progress: index,
      message: JSON.stringify({ index, text: `输出 ${index} ` + "x".repeat(size), emittedAt: Date.now() })
    } });
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return { content: [{ type: "text", text: JSON.stringify({ count }) }], structuredContent: { count } };
});
await server.connect(new StdioServerTransport());
