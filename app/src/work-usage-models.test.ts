// `work usage models` against a stub pinboard: the request it makes and what
// it prints, plus formatModelUsage on its own.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatModelUsage } from "./work.js";

const APP_DIR = fileURLToPath(new URL("..", import.meta.url));

const MODELS = [
  { model: "claude-sonnet-5-5", runs: 12, totalCostUsd: 9.6, meanCostUsd: 0.8, tasks: 10, sentBackTasks: 2, sendBackShare: 0.2 },
  { model: "claude-opus-5-5", runs: 4, totalCostUsd: 14, meanCostUsd: 3.5, tasks: 4, sentBackTasks: 0, sendBackShare: 0 },
];

function stubPinboard(requests: string[]): Promise<Server> {
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    const url = new URL(req.url ?? "/", "http://stub");
    if (url.pathname !== "/api/usage/models") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ since: url.searchParams.get("since"), models: MODELS }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function runWork(port: number, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/work.ts", ...args], {
      cwd: APP_DIR,
      env: { ...process.env, PINBOARD_URL: `http://127.0.0.1:${port}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("work usage models asks pinboard for the window and prints one line per model", { timeout: 30_000 }, async () => {
  const requests: string[] = [];
  const server = await stubPinboard(requests);
  try {
    const { port } = server.address() as AddressInfo;
    const result = await runWork(port, ["usage", "models", "--since=2026-11-12"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(requests, [`/api/usage/models?since=${encodeURIComponent("2026-11-12T00:00:00.000Z")}`]);
    assert.deepEqual(result.stdout.trim().split("\n"), [
      "Agent runs per model since 2026-11-12:",
      "  claude-sonnet-5-5  12 run(s)  $9.60 total  $0.80/run  sent back 2/10 task(s) (20%)",
      "  claude-opus-5-5    4 run(s)  $14.00 total  $3.50/run  sent back 0/4 task(s) (0%)",
    ]);

    // without --since it asks for the past 28 days
    requests.length = 0;
    const before = Date.now();
    assert.equal((await runWork(port, ["usage", "models"])).code, 0);
    const since = new Date(new URL(requests[0], "http://stub").searchParams.get("since")!);
    const days = (before - since.getTime()) / 86_400_000;
    assert.ok(days > 27.9 && days < 28.1, `default window was ${days} days`);
  } finally {
    server.close();
  }
});

test("formatModelUsage says so when nothing ran and shows a missing share as -", () => {
  assert.deepEqual(formatModelUsage({ since: "2026-12-01T00:00:00.000Z", models: [] }), ["Agent runs per model since 2026-12-01:", "  none"]);
  const [, line] = formatModelUsage({
    since: "2026-12-01T00:00:00.000Z",
    models: [{ model: "unrecorded", runs: 0, totalCostUsd: 0, meanCostUsd: 0, tasks: 0, sentBackTasks: 0, sendBackShare: null }],
  });
  assert.match(line, /sent back 0\/0 task\(s\) \(-\)$/);
});
