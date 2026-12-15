import { createConnection, Socket } from "node:net";
import { inspectPage } from "./page.js";

// Firefox Remote Debugging Protocol packets are length-prefixed UTF-8.
// The MCP tool queue allows one pending protocol exchange at a time.
type Packet = Record<string, any>;
type Pending = {
  match: (packet: Packet) => boolean;
  resolve: (packet: Packet) => void;
  reject: (err: Error) => void;
};
export class Inspector {
  private socket?: Socket;
  private pending?: Pending;
  private buffer = Buffer.alloc(0);
  private target?: Packet;
  private watcher?: string;
  private logs: Record<string, unknown[]> = {};
  async connect() {
    if (this.socket) return;
    const port = Number(process.env.LADYBIRD_DEVTOOLS_PORT ?? 6000);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw Error("Invalid DevTools port");
    const socket = (this.socket = createConnection(port, "127.0.0.1"));
    socket.on("data", (chunk) => {
      if (socket !== this.socket) return;
      try {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (this.buffer.length) {
          const split = this.buffer.indexOf(58);
          if (split < 0 && this.buffer.length < 10) return;
          const n = Number(this.buffer.subarray(0, split));
          if (split < 1 || !Number.isSafeInteger(n) || n <= 0 || n > 16000000)
            throw Error("Invalid DevTools frame");
          const end = split + 1 + n;
          if (this.buffer.length < end) return;
          const packet = JSON.parse(
            this.buffer.subarray(split + 1, end).toString(),
          );
          this.buffer = this.buffer.subarray(end);
          this.receive(packet);
        }
      } catch {
        this.close(Error("Invalid DevTools response"));
      }
    });
    socket.on("error", (err) => {
      if (socket === this.socket) this.close(err);
    });
    socket.on("close", () => {
      if (socket === this.socket) this.close();
    });
    await this.exchange(
      (p) => p.from === "root" && p.applicationType === "browser",
    );
  }
  close(error = Error("DevTools disconnected")) {
    this.socket?.destroy();
    this.socket = undefined;
    this.buffer = Buffer.alloc(0);
    this.target = this.watcher = undefined;
    this.logs = {};
    this.pending?.reject(error);
  }
  private receive(p: Packet) {
    if (
      p.from === this.watcher &&
      p.type === "target-available-form" &&
      p.target?.isTopLevelTarget
    )
      this.target = p.target;
    if (p.from === this.watcher && p.type === "target-destroyed-form")
      this.target = undefined;
    if (
      p.type === "resources-available-array" &&
      this.target &&
      [this.watcher, this.target.actor].includes(p.from)
    ) {
      for (const [kind, items] of p.array) {
        if (kind !== "network-event" && kind !== "console-message") continue;
        const list = (this.logs[kind] ??= []);
        for (const item of items) {
          list.push(
            kind === "network-event"
              ? {
                  method: item.method,
                  url: String(item.url).split(/[?#]/)[0].slice(0, 500),
                }
              : {
                  level: item.level,
                  message: JSON.stringify(item.arguments ?? []).slice(0, 500),
                },
          );
          if (list.length > 60) list.shift();
        }
      }
    }
    if (p.error && this.pending)
      this.pending.reject(Error(p.message ?? p.error));
    else if (this.pending?.match(p)) this.pending.resolve(p);
  }
  private exchange(match: Pending["match"], request?: Packet) {
    return new Promise<Packet>((resolve, reject) => {
      const timer = setTimeout(
        () => this.close(Error("DevTools request timed out")),
        5000,
      );
      const done = () => {
        clearTimeout(timer);
        this.pending = undefined;
      };
      this.pending = {
        match,
        resolve: (p) => {
          done();
          resolve(p);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      };
      if (request) {
        const json = JSON.stringify(request);
        this.socket!.write(Buffer.byteLength(json) + ":" + json);
      }
    });
  }
  private async list() {
    const response = await this.exchange(
      (p) => p.from === "root" && Array.isArray(p.tabs),
      { to: "root", type: "listTabs" },
    );
    return response.tabs as Packet[];
  }
  async tabs() {
    return (await this.list()).map(({ browserId, title, url }) => ({
      id: String(browserId),
      title,
      url,
    }));
  }
  async select(id: string) {
    const tab = (await this.list()).find((t) => String(t.browserId) === id);
    if (!tab) throw Error("Tab not found");
    this.target = this.watcher = undefined;
    this.logs = {};
    const { actor } = await this.exchange(
      (p) => p.from === tab.actor && p.actor,
      { to: tab.actor, type: "getWatcher" },
    );
    this.watcher = actor;
    await this.exchange((p) => p.from === actor && p.target?.isTopLevelTarget, {
      to: actor,
      type: "watchTargets",
      targetType: "frame",
    });
    await this.exchange((p) => p.from === actor && !p.type, {
      to: actor,
      type: "watchResources",
      resourceTypes: ["console-message", "network-event"],
    });
    return id;
  }
  events(kind: string) {
    if (!this.target) throw Error("Select a tab first");
    return this.logs[kind] ?? [];
  }
  async snapshot(limit: number, offset: number) {
    const to = this.target?.consoleActor;
    if (!to) throw Error("Select a tab first");
    const text =
      "JSON.stringify((" +
      inspectPage.toString() +
      ")(" +
      limit +
      "," +
      offset +
      "),(k,v)=>k==='element'?undefined:v)";
    const packet = await this.exchange(
      (p) => p.from === to && p.type === "evaluationResult",
      { to, type: "evaluateJSAsync", text },
    );
    if (packet.hasException) throw Error(packet.exceptionMessage);
    if (typeof packet.result !== "string")
      throw Error("Snapshot unavailable. Try a lower limit.");
    return JSON.parse(packet.result);
  }
}
