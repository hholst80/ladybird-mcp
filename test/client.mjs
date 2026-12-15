import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
export async function connect(t, env = {}) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: {
      ...process.env,
      LADYBIRD_MODE:
        process.env.LADYBIRD_MODE === "launch" ? "launch" : "headless",
      ...env,
    },
  });
  await client.connect(transport);
  t.after(() => client.close());
  async function call(name, args = {}) {
    const result = await client.callTool({
      name: "browser_" + name,
      arguments: args,
    });
    const item = result.content[0];
    if (result.isError) throw Error(item.text);
    assert.ok(item);
    return item.type === "image" ? item.data : item.text;
  }
  return { client, call, transport };
}
