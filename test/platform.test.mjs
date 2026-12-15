import test from "node:test";
import assert from "node:assert/strict";
import { platformConfig } from "../dist/platform.js";
const config = (os, env = {}) => platformConfig(os, env, "/Users/test", "/tmp");
test("macOS uses a native executable with host paths and a temporary profile", () => {
  const mac = config("darwin");
  assert.equal(mac.command, "ladybird-driver");
  assert.equal(mac.stageRoot, mac.browserStage);
  assert.equal(mac.downloadDir, "/Users/test/Downloads");
  assert.match(mac.temporaryProfile, /^\/tmp\/ladybird-mcp-/);
  assert.equal(mac.args.at(-1), mac.temporaryProfile);
  assert.ok(!mac.args.includes("--headless"));
});
test("macOS supports an explicit driver, persistent profile and custom downloads", () => {
  const mac = config("darwin", {
    LADYBIRD_MODE: "headless",
    LADYBIRD_DRIVER: "/Applications/Test App/ladybird-driver",
    LADYBIRD_PROFILE: "work",
    LADYBIRD_DOWNLOAD_DIR: "/tmp/downloads",
  });
  assert.equal(mac.command, "/Applications/Test App/ladybird-driver");
  assert.equal(mac.temporaryProfile, undefined);
  assert.equal(
    mac.args.at(-1),
    "/Users/test/Library/Application Support/ladybird-mcp/work",
  );
  assert.equal(mac.downloadDir, "/tmp/downloads");
  assert.ok(mac.args.includes("--headless"));
});
test("Linux maps sandbox uploads and validates profile names", () => {
  const linux = config("linux");
  assert.equal(linux.command, "flatpak");
  assert.match(linux.browserStage, /^\/var\/data\//);
  assert.equal(linux.temporaryProfile, undefined);
  assert.throws(() => config("linux", { LADYBIRD_PROFILE: "../other" }));
});
