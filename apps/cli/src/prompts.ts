// SPDX-License-Identifier: Apache-2.0
import readline from "node:readline/promises";

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function ask(question: string, fallback?: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const suffix = fallback ? ` (${fallback})` : "";
    const answer = (await rl.question(`${question}${suffix}: `)).trim();
    return answer || fallback || "";
  } finally {
    rl.close();
  }
}

export async function choose<T extends string>(question: string, options: readonly T[], fallback: T): Promise<T> {
  for (;;) {
    const answer = (await ask(`${question} [${options.join("/")}]`, fallback)).toLowerCase();
    const match = options.find((option) => option === answer);
    if (match) return match;
    console.log(`Choose one of: ${options.join(", ")}`);
  }
}

export async function confirm(question: string, fallback: boolean): Promise<boolean> {
  const answer = await choose(question, ["y", "n"] as const, fallback ? "y" : "n");
  return answer === "y";
}

export async function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) return readStdinLine();
  process.stdout.write(`${question}: `);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u0003") {
          cleanup();
          reject(new Error("Cancelled."));
          return;
        }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    stdin.on("data", onData);
  });
}

export async function readStdinLine(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").split(/\r?\n/u)[0] ?? "";
}
