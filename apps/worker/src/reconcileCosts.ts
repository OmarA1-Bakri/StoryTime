import { pathToFileURL } from "node:url";
import { reconcileCosts } from "./jobs/costReconciliation";

export const MAX_COST_INPUT_BYTES = 8 * 1024 * 1024;

const exitCodes = {
  within_tolerance: 0,
  outside_tolerance: 1,
  incomplete: 2,
} as const;

export async function runCostReconciliation(input: AsyncIterable<Uint8Array>) {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body = "";
    for await (const chunk of input) {
      size += chunk.byteLength;
      if (size > MAX_COST_INPUT_BYTES) throw new Error("cost_input_too_large");
      body += decoder.decode(chunk, { stream: true });
    }

    const report = reconcileCosts(JSON.parse(body + decoder.decode()));
    return { exitCode: exitCodes[report.status], line: `${JSON.stringify(report)}\n` };
  } catch {
    return { exitCode: 3, line: '{"status":"invalid"}\n' };
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { exitCode, line } = await runCostReconciliation(process.stdin);
  process.exitCode = exitCode;
  process.stdout.on("error", () => {
    process.exitCode = 3;
  });
  process.stdout.write(line);
}
