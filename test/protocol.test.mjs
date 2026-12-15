import test from "node:test";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
test("safe default tools and validation without a browser", async (t) => {
  const { client, call } = await connect(t, {
    PATH: "",
    LADYBIRD_MODE: "launch",
    LADYBIRD_DRIVER: "",
  });
  const names = (await client.listTools()).tools.map((x) => x.name);
  assert.ok(names.includes("browser_snapshot"));
  assert.ok(!names.includes("browser_evaluate"));
  for (const url of [
    "file:///etc/hosts",
    "javascript:void(0)",
    "data:text/plain,x",
  ])
    await assert.rejects(call("navigate", { url }), /invalid/i);
  await assert.rejects(call("snapshot"), /ENOENT/);
});
test("driver crash does not silently replace the session", async (t) => {
  const bin = fileURLToPath(new URL("./fixtures", import.meta.url));
  const { call } = await connect(t, {
    PATH: bin + ":" + process.env.PATH,
    LADYBIRD_DRIVER: bin + "/flatpak",
    LADYBIRD_MODE: "headless",
  });
  await assert.rejects(call("list_tabs"), /fetch failed/);
  await delay(100);
  await assert.rejects(call("list_tabs"), /driver exited/);
});
test("attach exposes inspection tools only", async (t) => {
  const { client, call } = await connect(t, {
    LADYBIRD_MODE: "attach",
    LADYBIRD_DEVTOOLS_PORT: "0",
  });
  const names = (await client.listTools()).tools.map((x) => x.name);
  assert.ok(names.includes("browser_console"));
  assert.ok(!names.includes("browser_click"));
  await assert.rejects(call("list_tabs"), /Invalid DevTools port/);
});
