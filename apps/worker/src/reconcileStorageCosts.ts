import { pathToFileURL } from "node:url";
import { reconcileCosts } from "./jobs/costReconciliation";
import { withStorageUsage } from "./jobs/storageUsage";
import { MAX_COST_INPUT_BYTES } from "./reconcileCosts";

const exitCodes = {
  within_tolerance: 0,
  outside_tolerance: 1,
  incomplete: 2,
} as const;

export async function runStorageCostReconciliation(input: AsyncIterable<Uint8Array>) {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body = "";
    for await (const chunk of input) {
      size += chunk.byteLength;
      if (size > MAX_COST_INPUT_BYTES) throw new Error("cost_input_too_large");
      body += decoder.decode(chunk, { stream: true });
    }

    const value: unknown = JSON.parse(body + decoder.decode());
    const report = reconcileCosts(withStorageUsage(value));
    return { exitCode: exitCodes[report.status], line: `${JSON.stringify(report)}\n` };
  } catch {
    return { exitCode: 3, line: '{"status":"invalid"}\n' };
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { exitCode, line } = await runStorageCostReconciliation(process.stdin);
  process.exitCode = exitCode;
  process.stdout.on("error", () => {
    process.exitCode = 3;
  });
  process.stdout.write(line);
}
