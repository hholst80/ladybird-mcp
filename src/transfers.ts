import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdir, open, readFile, rm, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { Transform, Writable } from "node:stream";
import { z } from "zod";
import type { Driver } from "./driver.js";
import { platform } from "./platform.js";

export const filename = z
  .string()
  .min(1)
  .max(255)
  .regex(
    /^[^.\\/\x00-\x1f\x7f][^\\/\x00-\x1f\x7f]*$/u,
    "Expected a plain, non-hidden filename",
  );
const home = homedir();
const uploadRoot =
  process.env.LADYBIRD_UPLOAD_DIR || join(home, "ladybird-uploads");
const { stageRoot } = platform;
export async function cleanup() {
  await rm(stageRoot, { recursive: true, force: true });
  if (platform.temporaryProfile)
    await rm(platform.temporaryProfile, { recursive: true, force: true });
}

async function downloads() {
  if (platform.downloadDir) return platform.downloadDir;
  const file = join(
    process.env.XDG_CONFIG_HOME || join(home, ".config"),
    "user-dirs.dirs",
  );
  const config = await readFile(file, "utf8").catch(() => "");
  const dir =
    config
      .match(/^XDG_DOWNLOAD_DIR="([^"]+)"$/m)?.[1]
      ?.replace(/^\$HOME(?=\/|$)/, () => home) ?? join(home, "Downloads");
  if (!isAbsolute(dir)) throw Error("Invalid XDG download directory");
  return dir;
}
async function metadata(path: string, destination?: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw Error("Expected a regular file");
    const hash = createHash("sha256");
    const stream = file.createReadStream({ autoClose: false });
    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const sink = destination
      ? createWriteStream(destination, { flags: "wx", mode: 0o600 })
      : new Writable({
          write(_chunk, _encoding, done) {
            done();
          },
        });
    await pipeline(stream, meter, sink);
    if (bytes !== stat.size) throw Error("File size changed during transfer");
    return { path, bytes, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}
export async function upload(d: Driver, path: string, name: string) {
  if (!isAbsolute(uploadRoot))
    throw Error("Use an absolute LADYBIRD_UPLOAD_DIR");
  if ((await d.call(path + "/property/type")) !== "file")
    throw Error("Select an input of type file");
  const id = randomUUID();
  const dir = join(stageRoot, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const result = await metadata(join(uploadRoot, name), join(dir, name));
  await d.call(path + "/value", {
    text: join(platform.browserStage, id, name),
  });
  return result;
}
export async function download(
  d: Driver,
  path: string,
  name: string,
  timeout: number,
  click: () => Promise<unknown> = () => d.call(path + "/click", {}),
) {
  const dir = await downloads();
  const output = join(dir, name);
  d.operation?.throwIfAborted();
  const watcher = spawn(
    "python3",
    [
      "-I",
      fileURLToPath(new URL("../scripts/watch_download.py", import.meta.url)),
      dir,
      name,
    ],
    { stdio: ["ignore", "pipe", "inherit"], timeout, signal: d.operation },
  );
  const lines = createInterface({ input: watcher.stdout })[
    Symbol.asyncIterator
  ]();
  const failed = new Promise<never>((_, reject) =>
    watcher.once("error", reject),
  );
  async function expect(status: string) {
    const line = await Promise.race([lines.next(), failed]);
    if (line.value !== status)
      throw Error(
        "Download watcher stopped or timed out waiting for " + output,
      );
  }
  let diagnostics = "";
  try {
    await expect("ready");
    const exists = await lstat(output).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (exists) throw Error("Download already exists: " + output);
    diagnostics = String((await click()) ?? "");
    await expect("done");
    return await metadata(output);
  } catch (error) {
    if (diagnostics) throw Error(`${error}; ${diagnostics}`);
    throw error;
  } finally {
    watcher.kill();
  }
}
