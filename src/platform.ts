import { homedir, tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

const app = "org.ladybird.Ladybird";
export function platformConfig(
  os: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
  temp: string,
) {
  if (os !== "linux" && os !== "darwin")
    throw Error("Supported platforms: Linux and macOS");
  const flatpak = os === "linux" && !env.LADYBIRD_DRIVER;
  const profile = env.LADYBIRD_PROFILE;
  if (profile && !/^[a-zA-Z0-9_-]{1,48}$/.test(profile))
    throw Error("Invalid profile name");
  const data = flatpak
    ? "/var/data"
    : os === "darwin"
      ? join(home, "Library", "Application Support")
      : join(home, ".local/share");
  const profilePath = profile
    ? join(data, "ladybird-mcp", profile)
    : join(flatpak ? "/tmp" : temp, "ladybird-mcp-" + randomUUID());
  const staging = "ladybird-mcp-upload-" + randomUUID();
  const stageRoot = join(
    flatpak ? join(home, ".var/app", app, "data") : temp,
    staging,
  );
  const downloadDir =
    env.LADYBIRD_DOWNLOAD_DIR ||
    (os === "darwin" ? join(home, "Downloads") : undefined);
  if (downloadDir && !isAbsolute(downloadDir))
    throw Error("Expected an absolute download directory");
  return {
    command: flatpak ? "flatpak" : env.LADYBIRD_DRIVER || "ladybird-driver",
    args: [
      ...(flatpak ? ["run", "--command=ladybird-driver", app] : []),
      "--listen-address",
      "127.0.0.1",
      "--port",
      "0",
      ...(env.LADYBIRD_MODE === "headless" ? ["--headless"] : []),
      "--profile-path",
      profilePath,
    ],
    temporaryProfile: !flatpak && !profile ? profilePath : undefined,
    stageRoot,
    browserStage: flatpak ? join("/var/data", staging) : stageRoot,
    downloadDir,
  };
}
export const platform = platformConfig(
  process.platform,
  process.env,
  homedir(),
  tmpdir(),
);
