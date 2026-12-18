import test from "node:test";
import assert from "node:assert/strict";
import { releaseActions, WebDriverError } from "../dist/driver.js";

test("action cleanup distinguishes release, dialogs and closed tabs", async () => {
  for (const [code, expected] of [
    [null, "released"],
    ["unexpected alert open", "dialog"],
    ["no such window", "closed"],
  ]) {
    const driver = {
      async call(path, body, method) {
        assert.equal(path, "/actions");
        assert.equal(body, undefined);
        assert.equal(method, "DELETE");
        if (code) throw new WebDriverError(code, "", 404);
      },
    };
    assert.equal(await releaseActions(driver), expected);
  }
  await assert.rejects(
    releaseActions({
      async call() {
        throw new WebDriverError("invalid session id", "", 404);
      },
    }),
    /invalid session id/,
  );
});
