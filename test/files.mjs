import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { connect, openPage } from "./client.mjs";
test("upload a local binary and download the authenticated response via Ladybird", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lb-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = "roundtrip-" + randomUUID() + ".bin";
  const data = randomBytes(2 * 1024 * 1024 + 31);
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const sha256 = digest(data);
  await writeFile(join(dir, filename), data);
  await symlink(join(dir, filename), join(dir, "alias"));
  let uploaded;
  const server = createServer(async (req, res) => {
    if (req.url === "/upload") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      uploaded = Buffer.concat(chunks);
      res.setHeader("Set-Cookie", "accepted=yes; HttpOnly; Path=/");
      res.end("Accepted");
    } else if (
      req.url === "/download" &&
      req.headers.cookie?.includes("accepted=yes") &&
      uploaded
    ) {
      res.setHeader("Content-Disposition", "attachment; filename=" + filename);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", uploaded.length);
      res.write(uploaded.subarray(0, 500000));
      setTimeout(() => res.end(uploaded.subarray(500000)), 600);
    } else {
      res.setHeader("Content-Type", "text/html");
      res.end(
        `<input type=file id="pick"><button onclick="fetch('/upload',{method:'POST',body:document.querySelector('input').files[0]}).then(r=>r.text()).then(s=>document.querySelector('p').textContent=s)">Send</button><p></p><a download href="/download">Download</a><button onclick="return confirm('Stop download?')">Guarded download</button>        <input aria-label="Dynamic" onfocus="this.type='file'">`,
      );
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { call, client } = await connect(t, { LADYBIRD_UPLOAD_DIR: dir });
  const url = "http://127.0.0.1:" + server.address().port;
  await openPage(call, url);
  await call("wait_for", { text: "Download" });
  const rows = JSON.parse(await call("snapshot")).rows;
  const ref = (kind) =>
    rows.find((x) => x.includes("] " + kind)).match(/\[(e\d+)\]/)[1];
  async function transfer(name, kind) {
    const response = await client.callTool({
      name: "browser_" + name,
      arguments: { ref: ref(kind), filename },
    });
    assert.equal(response.content.length, 1);
    assert.equal(response.content[0].type, "text");
    assert.ok(JSON.stringify(response).length < 1024);
    assert.ok(!response.isError, response.content[0].text);
    const result = JSON.parse(response.content[0].text);
    assert.deepEqual(Object.keys(result).sort(), ["bytes", "path", "sha256"]);
    assert.equal(basename(result.path), filename);
    assert.equal(result.bytes, data.length);
    assert.equal(result.sha256, sha256);
    return result.path;
  }
  await assert.rejects(
    call("upload", { ref: ref("file"), filename: "../outside" }),
    /invalid/i,
  );
  await assert.rejects(
    call("upload", { ref: ref("file"), filename: "alias" }),
    /ELOOP/,
  );
  await assert.rejects(
    call("type", { ref: ref("file"), text: filename }),
    /browser_upload/,
  );
  await assert.rejects(
    call("type", { ref: ref("textbox"), text: "ordinary text" }),
    /editable text field/,
  );
  await transfer("upload", "file");
  await call("click", { ref: ref("button") });
  await call("wait_for", { text: "Accepted" });
  assert.equal(digest(uploaded), sha256);
  const output = await transfer("download", "link");
  t.after(() => rm(output, { force: true }));
  assert.equal(digest(await readFile(output)), sha256);
  await assert.rejects(
    call("download", { ref: ref("link"), filename }),
    /already exists/,
  );
  const guarded = rows
    .find((row) => row.includes("Guarded download"))
    .match(/\[(e\d+)\]/)[1];
  await assert.rejects(
    call("download", {
      ref: guarded,
      filename: "cancelled-" + filename,
      timeoutMs: 1000,
    }),
    /watcher|timed out/i,
  );
});
