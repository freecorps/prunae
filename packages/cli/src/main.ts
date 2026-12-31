import { createInterface } from "node:readline/promises";
import { run } from "./cli.ts";

const interrupted = new AbortController();
let count = 0;
const interrupt = () => {
  // The first one cancels the review on the server; the second one does not wait for it.
  if (++count > 1) process.exit(2);
  interrupted.abort();
};
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);

// Node ends these with 1, which means "findings". Whoever read the results is gone, or they cannot be trusted.
process.stdout.on("error", () => process.exit(2));
// Without progress, nor the list of what is sent, a review under way is canceled.
process.stderr.on("error", () => interrupted.abort());
process.on("uncaughtException", () => {
  process.exitCode = 2;
  process.stderr.write("Something went wrong.\n", () => process.exit(2));
});

async function confirm(question: string, signal: AbortSignal): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  // With readline open, Ctrl+C arrives here instead of as a signal.
  terminal.on("SIGINT", interrupt);
  // End of input counts as no.
  const closed = new Promise<string>(resolve => terminal.once("close", () => resolve("")));
  try {
    return /^y(?:es)?$/i.test((await Promise.race([terminal.question(`${question} [y/N] `, { signal }), closed])).trim());
  } finally {
    terminal.close();
  }
}

process.exitCode = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  out: text => void process.stdout.write(text),
  err: text => void process.stderr.write(text),
  signal: interrupted.signal,
  ...(process.stdin.isTTY && process.stderr.isTTY ? { confirm } : {}),
});
