import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

test("cancelling an active download stops the file watcher", async () => {
  process.env.LADYBIRD_DOWNLOAD_DIR = tmpdir();
  const { download } = await import("../dist/transfers.js");
  const controller = new AbortController();
  let clicked = false;
  const driver = {
    operation: controller.signal,
    async call() {
      clicked = true;
      controller.abort();
    },
  };
  await assert.rejects(download(driver, "/element/test", randomUUID(), 5000), {
    name: "AbortError",
  });
  assert.ok(clicked);
});
