import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMaestro } from "./device-targets.mjs";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

try {
  process.exitCode = runMaestro({
    run: (command, args, options) =>
      spawnSync(command, args, {
        cwd: mobileRoot,
        encoding: "utf8",
        shell: process.platform === "win32" && command === "maestro",
        ...options,
      }),
    env: process.env,
    hostPlatform: process.platform,
    hasSuiteConfig: (suitePath) =>
      Boolean(
        statSync(path.join(mobileRoot, suitePath, "config.yaml"), {
          throwIfNoEntry: false,
        })?.isFile(),
      ),
    log: (message) => console.log(`[mobile:e2e] ${message}`),
  });
} catch (error) {
  console.error(`[mobile:e2e] ${error.message}`);
  process.exitCode = 1;
}
