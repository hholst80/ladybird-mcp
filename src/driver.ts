import { spawn, type ChildProcess } from "node:child_process";
import { platform } from "./platform.js";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export class WebDriverError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message ? `${code}: ${message}` : code);
    this.name = "WebDriverError";
  }
}

async function responseJson(response: Response, maxBytes: number) {
  if (!response.body) throw Error("Empty WebDriver response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw Error(`WebDriver response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  let payload: any;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Error("WebDriver sent a non-JSON reply");
  }
  const value = payload.value;
  if (!response.ok)
    throw new WebDriverError(
      value?.error || "unknown error",
      String(value?.message || response.statusText).slice(0, 2000),
      response.status,
    );
  return value;
}

export class Driver {
  // The tool queue runs one operation at a time. Never dispatch a follow-up
  // WebDriver command after its caller has cancelled the operation.
  operation?: AbortSignal;
  private child?: ChildProcess;
  private base = "";
  private session = "";
  private closed = false;
  private async request(
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
    timeout = 35000,
    maxBytes = 64 * 1024 * 1024,
  ) {
    const response = await fetch(this.base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
      redirect: "error",
    });
    return responseJson(response, maxBytes);
  }
  isClosed() {
    return this.closed;
  }
  async start() {
    if (this.closed) throw Error("Session closed");
    if (this.child) {
      if (this.child.exitCode !== null || this.child.signalCode)
        throw Error(
          "Ladybird driver exited. Restart MCP to start a new session.",
        );
      return;
    }
    const child = (this.child = spawn(platform.command, platform.args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    }));
    try {
      const lines = createInterface({ input: child.stdout });
      const ready = Promise.race([
        once(lines, "line").then(([chunk]) => {
          const match = /Listening on 127\.0\.0\.1:(\d+)/.exec(String(chunk));
          if (!match) throw Error("Unexpected driver startup response");
          return "http://127.0.0.1:" + match[1];
        }),
        once(child, "exit").then(() => {
          throw Error(
            "Driver stopped during startup. Check the Ladybird Flatpak.",
          );
        }),
        once(child, "error").then(([error]) => {
          throw error;
        }),
        delay(15000, undefined, { ref: false }).then(() => {
          throw Error("Driver startup timed out");
        }),
      ]);
      child.stderr.pipe(process.stderr, { end: false });
      this.base = await ready;
      const session = await this.request("/session", {
        capabilities: { alwaysMatch: { unhandledPromptBehavior: "ignore" } },
      });
      this.session = "/session/" + session.sessionId;
      console.error("Ladybird", session.capabilities.browserVersion);
      await this.request(this.session + "/timeouts", {
        pageLoad: 20000,
        script: 10000,
      });
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  call(path: string, body?: object, method?: string, maxBytes?: number) {
    this.operation?.throwIfAborted();
    return this.request(this.session + path, body, method, undefined, maxBytes);
  }
  script(script: string, ...args: unknown[]) {
    return this.call("/execute/sync", { script, args });
  }
  execute(script: string, args: unknown[]) {
    return this.call("/execute/sync", { script, args }, undefined, 1024 * 1024);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    if (!child?.pid) return;
    if (child.exitCode !== null || child.signalCode) return;
    if (this.session)
      await this.request(this.session, undefined, "DELETE", 2500).catch(
        () => {},
      );
    if (child.exitCode !== null || child.signalCode) return;
    const exit = once(child, "exit");
    const stop = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {}
    };
    stop("SIGTERM");
    await Promise.race([exit, delay(1200, undefined, { ref: false })]);
    if (child.exitCode === null && !child.signalCode) stop("SIGKILL");
  }
}

export async function releaseActions(d: Driver) {
  try {
    await d.call("/actions", undefined, "DELETE");
    return "released" as const;
  } catch (error) {
    if (error instanceof WebDriverError) {
      if (error.code === "unexpected alert open") return "dialog" as const;
      if (error.code === "no such window") return "closed" as const;
    }
    throw error;
  }
}
