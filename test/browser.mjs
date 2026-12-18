import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { PNG } from "pngjs";
import { connect, openPage } from "./client.mjs";
test("agent workflow", async (t) => {
  const http = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/long") {
      res.end(
        Array.from(
          { length: 150 },
          (_, i) => `<button>Row ${i} ${"&quot;".repeat(220)}</button>`,
        ).join(""),
      );
      return;
    }
    res.end(
      req.url === "/second"
        ? "<title>Second</title>Second page"
        : `<title>Fixture</title>
 <h2>First</h2><button onclick="this.remove()">Save</button>
 <h2>Second</h2><input type=password value="private-value"><label>Name<input id=user></label>
 <button onclick="setTimeout(()=>document.querySelector('p').textContent='Saved '+user.value,250)">Save</button>
 <p></p><div style="height:3000px"></div>`,
    );
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const url = "http://127.0.0.1:" + http.address().port;
  const { call, client } = await connect(t);
  await openPage(call, url);
  await call("wait_for", { text: "First" });
  const partial = JSON.parse(await call("snapshot", { limit: 2 }));
  assert.equal(partial.nextOffset, 2);
  assert.match(
    JSON.parse(await call("snapshot", { offset: partial.nextOffset })).rows[0],
    /Second/,
  );
  const page = await call("snapshot");
  assert.doesNotMatch(page, /private-value/);
  const { rows } = JSON.parse(page);
  const ref = (i) => rows[i].match(/\[(e\d+)\]/)[1];
  const index = rows.findIndex(
    (x) => x.startsWith("h2") && x.includes("Second"),
  );
  assert.ok(index > 0);
  await call("click", { ref: ref(1) });
  await assert.rejects(call("click", { ref: ref(1) }), /stale|element/i);
  await call("type", { ref: ref(index + 2), text: "Ad" });
  await call("type", { ref: ref(index + 2), text: "a", append: true });
  await call("press_key", { key: "End" });
  await call("click", { ref: ref(index + 3) });
  await call("wait_for", { text: "Saved Ada" });
  const blocked = assert.rejects(
    call("wait_for", { text: "missing", timeoutMs: 400 }),
    /Timed out/,
  );
  const cancelled = client.callTool(
    { name: "browser_navigate", arguments: { url: url + "/second" } },
    undefined,
    { signal: AbortSignal.timeout(100) },
  );
  await assert.rejects(cancelled, /abort|timeout/i);
  await blocked;
  assert.match(await call("snapshot"), /Saved Ada/);
  await assert.rejects(
    call("wait_for", { text: "absent", timeoutMs: 100 }),
    /Timed out/,
  );
  assert.ok(JSON.parse(await call("scroll", { y: 500 }))[1] > 0);
  const png = PNG.sync.read(Buffer.from(await call("screenshot"), "base64"));
  assert.ok(png.width > 0 && png.height > 0);
  const first = JSON.parse(await call("list_tabs")).current;
  const second = await call("new_tab", { url: url + "/second" });
  assert.notEqual(first, second);
  await assert.rejects(call("click", { ref: ref(1) }), /Stale/);
  assert.match(await call("snapshot"), /Second page/);
  await call("select_tab", { id: first });
  assert.match(await call("snapshot"), /Saved Ada/);
  await call("select_tab", { id: second });
  await call("close_tab");
  const old = JSON.parse(await call("snapshot"))
    .rows.find((row) => row.startsWith("["))
    .match(/\[(e\d+)\]/)[1];
  await call("navigate", { url: url + "/second" });
  await assert.rejects(call("click", { ref: old }), /Stale/);
  await call("back");
  await call("wait_for", { text: "First" });
  await call("forward");
  await call("refresh");
  await call("wait_for", { text: "Second page" });
  await call("navigate", { url: url + "/long" });
  await call("wait_for", { text: "Row 0" });
  let offset = 0;
  do {
    const raw = await call("snapshot", { offset, limit: 150 });
    assert.ok(raw.length <= 50000, "Snapshots must fit without breaking JSON");
    const part = JSON.parse(raw);
    assert.ok(part.rows.length > 0);
    for (const row of part.rows) {
      assert.ok(row.includes(`Row ${offset} `));
      offset++;
    }
    if (part.nextOffset === null) break;
    assert.equal(part.nextOffset, offset);
  } while (offset < 150);
  assert.equal(offset, 150);
});
