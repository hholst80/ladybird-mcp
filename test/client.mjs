import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
export async function connect(t, env = {}) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: {
      ...process.env,
      LADYBIRD_MODE:
        process.env.LADYBIRD_MODE === "launch" ? "launch" : "headless",
      LADYBIRD_DISABLE_EXECUTE: "",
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

export async function openPage(call, target) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await call("navigate", { url: target });
    await delay(100);
    const page = JSON.parse(await call("snapshot"));
    if (page.url !== "about:blank") return page;
  }
  throw Error(`Navigation left the browser at about:blank: ${target}`);
}
