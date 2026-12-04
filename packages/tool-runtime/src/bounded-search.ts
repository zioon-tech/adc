import { Worker } from "node:worker_threads";
import { ErrorCodes, ProtocolError } from "@adc/protocol";

/** Regex evaluation is isolated from the Node event loop and terminated on
 * budget exhaustion, including pathological expressions. No shell or PCRE. */
export async function boundedSearch(
  files: Array<{ path: string; content: string }>, args: Record<string, any>,
  timeoutMs = 2500, signal?: AbortSignal
): Promise<Array<{ path: string; line: number; text: string; before?: string[]; after?: string[] }>> {
  const worker = new Worker(`
    const {parentPort, workerData: d} = require("node:worker_threads");
    try {
      const re = d.args.regex ? new RegExp(d.args.query, d.args.ignoreCase ? "i" : "") : null;
      const needle = d.args.ignoreCase ? d.args.query.toLowerCase() : d.args.query;
      const matches = []; let bytes = 0, truncated = false;
      outer: for (const file of d.files) {
        const lines = file.content.split(/\\r?\\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (re ? re.test(line) : (d.args.ignoreCase ? line.toLowerCase() : line).includes(needle)) {
            const item = {path: file.path, line: i+1, text: line.slice(0, 2000),
              before: lines.slice(Math.max(0,i-(d.args.beforeContext || 0)),i).map(s=>s.slice(0,2000)),
              after: lines.slice(i+1,i+1+(d.args.afterContext || 0)).map(s=>s.slice(0,2000))};
            bytes += JSON.stringify(item).length;
            if (bytes > 2*1024*1024) {truncated = true; break outer;}
            matches.push(item);
            if (matches.length >= d.args.maxMatches) {truncated = true; break outer;}
          }
        }
      }
      parentPort.postMessage({matches,truncated});
    } catch (error) {parentPort.postMessage({error: error.message});}
  `, { eval: true, workerData: { files, args } });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, matches?: any[]) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
      void worker.terminate();
      if (error) reject(error); else resolve(matches ?? []);
    };
    const abort = () => finish(new ProtocolError(ErrorCodes.CANCELLED, "file search cancelled", false));
    const timer = setTimeout(() => finish(new ProtocolError(ErrorCodes.EXECUTION_FAILED, "file search exceeded its regex/time budget", false)), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    worker.once("message", (data) => {
      if (data.matches) Object.defineProperty(data.matches, "truncated", { value: data.truncated });
      finish(data.error ? new ProtocolError(ErrorCodes.INVALID_REQUEST, `Invalid search expression: ${data.error}`, false) : undefined, data.matches);
    });
    worker.once("error", (error) => finish(error));
    worker.once("exit", (code) => { if (!settled) finish(new Error(`Search worker exited (${code})`)); });
  });
}
