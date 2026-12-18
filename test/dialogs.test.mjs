import test from "node:test";
import assert from "node:assert/strict";
import {
  dialogCleanupFailure,
  dialogSummary,
  restorePendingDialogGuard,
  withDialogGuard,
} from "../dist/dialogs.js";
import { WebDriverError } from "../dist/driver.js";

test("cancelled guarded actions do not dispatch cleanup commands", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const controller = new AbortController();
  let scripts = 0;
  const driver = {
    operation: controller.signal,
    async script() {
      scripts++;
      return { token: "installed" };
    },
  };
  await assert.rejects(
    withDialogGuard(driver, async () => {
      controller.abort();
      throw Error("action stopped");
    }),
    /action stopped/,
  );
  assert.equal(scripts, 1);
  let restorations = 0;
  const otherContext = {
    async script() {
      restorations++;
      return { found: false };
    },
  };
  await restorePendingDialogGuard(otherContext);
  assert.equal(restorations, 1);
  t.mock.timers.tick(61001);
  await restorePendingDialogGuard(otherContext);
  assert.equal(restorations, 1);
});

test("dialog cleanup preserves completed decisions across dialogs and closed tabs", () => {
  assert.equal(
    dialogCleanupFailure(new WebDriverError("unexpected alert open", "", 500)),
    "deferred",
  );
  assert.equal(
    dialogCleanupFailure(new WebDriverError("no such window", "", 404)),
    "closed",
  );
  assert.equal(dialogCleanupFailure(Error("other")), undefined);
  assert.equal(
    dialogCleanupFailure(new WebDriverError("invalid session id", "", 404)),
    undefined,
  );
});

test("dialog summaries stay within the response budget", () => {
  const events = Array.from({ length: 20 }, () => ({
    type: "confirm",
    message: "\u0001".repeat(1000),
    answer: "cancelled",
  }));
  const summary = dialogSummary(events);
  assert.ok(summary.length < 40000);
  assert.match(summary, /truncated/);
});
