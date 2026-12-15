import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "./client.mjs";
test("inspect and detach from an external browser", async (t) => {
  const headless = process.env.LADYBIRD_MODE !== "launch";
  const fixture = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<title>Tab ${req.url}</title><input aria-label="Name"><p>Åäö</p>
 <script>setInterval(()=>{console.log('hello');fetch('/ping?hidden=secret')},300)</script>`);
  });
  await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  t.after(() => fixture.close());
  const url = "http://127.0.0.1:" + fixture.address().port;
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = String(reservation.address().port);
  await new Promise((resolve) => reservation.close(resolve));
  const browser = spawn(
    "flatpak",
    [
      "run",
      "org.ladybird.Ladybird",
      ...(headless ? ["--headless=manual"] : []),
      "--temporary-profile",
      "--devtools=" + port,
      url + "/one",
      ...(headless ? [] : [url + "/two"]),
    ],
    { detached: true, stdio: "ignore" },
  );
  t.after(() => {
    if (browser.exitCode === null) process.kill(-browser.pid, "SIGTERM");
  });
  let id;
  for (let run = 0; run < 2; run++) {
    const { client, call } = await connect(t, {
      LADYBIRD_MODE: "attach",
      LADYBIRD_DEVTOOLS_PORT: port,
    });
    let tabs = [];
    for (let i = 0; i < 30; i++) {
      await delay(250);
      tabs = JSON.parse(await call("list_tabs").catch(() => "[]"));
      if (
        tabs.filter((x) => x.title.startsWith("Tab /")).length ===
        (headless ? 1 : 2)
      )
        break;
    }
    assert.equal(
      tabs.filter((x) => x.title.startsWith("Tab /")).length,
      headless ? 1 : 2,
    );
    await assert.rejects(call("snapshot"), /Select a tab/);
    id ??= tabs.find((x) => x.title === "Tab /one").id;
    await call("select_tab", { id });
    assert.match(await call("snapshot"), /Åäö/);
    let network = "[]";
    for (let i = 0; i < 30 && !network.includes("ping"); i++) {
      await delay(200);
      network = await call("network");
    }
    assert.match(await call("console"), /hello/);
    assert.match(network, /ping/);
    assert.doesNotMatch(network, /secret/);
    if (!headless) {
      await call("select_tab", {
        id: tabs.find((x) => x.title === "Tab /two").id,
      });
      assert.match(await call("snapshot"), /Tab .*two/);
    }
    await client.close();
  }
});
