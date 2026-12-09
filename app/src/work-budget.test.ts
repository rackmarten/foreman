// `work budget today` and `work budget ack` against a stub pinboard: the
// requests they make, what they print, and that --hook stays silent and exits
// 0 when pinboard is down or slow.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK_TIMEOUT_MS, hookOutput } from "./budget.js";

const APP_DIR = fileURLToPath(new URL("..", import.meta.url));

const LINE = "Today: $3.00 of $10.00 used (agents $2.00, you $1.00 of $4.00 reserve).";
const BUDGET = { line: LINE, project: null };
const PROJECTS = [
  { id: 7, slug: "foreman", name: "foreman" },
  { id: 9, slug: "pinboard", name: "pinboard" },
];

interface Seen {
  method: string;
  url: string;
  body: string;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk.toString();
  return body;
}

// `delayMs` holds back the /budget/today answer.
function stubPinboard(seen: Seen[], delayMs = 0): Promise<Server> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    seen.push({ method: req.method ?? "", url: req.url ?? "", body: await readBody(req) });
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/api/budget/today") setTimeout(() => json(200, BUDGET), delayMs);
    else if (url.pathname === "/api/budget/ack") json(200, { projectId: 9, day: "2026-12-09" });
    else if (url.pathname === "/api/projects") json(200, PROJECTS);
    else res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function runWork(
  pinboardUrl: string,
  args: string[],
  opts: { stdin?: string; env?: Record<string, string> } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["--import", "tsx", "src/work.ts", ...args], {
      cwd: APP_DIR,
      env: { ...process.env, PINBOARD_URL: pinboardUrl, ...opts.env },
      stdio: "pipe",
    });
    child.stdin.end(opts.stdin);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
  });
}

const urlOf = (server: Server): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

test("work budget today prints the line and passes session and cwd", { timeout: 30_000 }, async () => {
  const seen: Seen[] = [];
  const server = await stubPinboard(seen);
  try {
    const result = await runWork(urlOf(server), ["budget", "today", "--session=abc", "--cwd=/work/foreman"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), LINE);
    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.url}`),
      [`GET /api/budget/today?sessionId=abc&cwd=${encodeURIComponent("/work/foreman")}`],
    );

    const json = await runWork(urlOf(server), ["budget", "today", "--json"]);
    assert.deepEqual(JSON.parse(json.stdout), BUDGET);
  } finally {
    server.close();
  }
});

test("work budget today fails loudly without --hook when pinboard is down", { timeout: 30_000 }, async () => {
  const server = await stubPinboard([]);
  const url = urlOf(server);
  server.close();
  const result = await runWork(url, ["budget", "today"]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
});

test("work budget today --hook prints the hook JSON", { timeout: 30_000 }, async () => {
  const seen: Seen[] = [];
  const server = await stubPinboard(seen);
  try {
    const result = await runWork(urlOf(server), ["budget", "today", "--hook", "--session=abc", "--cwd=/work/foreman"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      systemMessage: LINE,
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: LINE },
    });
  } finally {
    server.close();
  }
});

test("work budget today --hook reads session, cwd and event from the hook's stdin; flags win", { timeout: 30_000 }, async () => {
  const seen: Seen[] = [];
  const server = await stubPinboard(seen);
  try {
    const stdin = JSON.stringify({ session_id: "s1", cwd: "/from/stdin", hook_event_name: "UserPromptSubmit" });
    const result = await runWork(urlOf(server), ["budget", "today", "--hook"], { stdin });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.equal(seen[0].url, `/api/budget/today?sessionId=s1&cwd=${encodeURIComponent("/from/stdin")}`);

    seen.length = 0;
    await runWork(urlOf(server), ["budget", "today", "--hook", "--session=flag", "--cwd=/from/flag"], { stdin });
    assert.equal(seen[0].url, `/api/budget/today?sessionId=flag&cwd=${encodeURIComponent("/from/flag")}`);
  } finally {
    server.close();
  }
});

test("work budget today --hook is silent and exits 0 when pinboard is unreachable", { timeout: 30_000 }, async () => {
  const server = await stubPinboard([]);
  const url = urlOf(server);
  server.close();
  const result = await runWork(url, ["budget", "today", "--hook"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
});

test("work budget today --hook is silent and exits 0 on an error answer", { timeout: 30_000 }, async () => {
  const server = createServer((_req, res) => res.writeHead(500).end("boom"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await runWork(urlOf(server), ["budget", "today", "--hook"]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
  } finally {
    server.close();
  }
});

test("work budget today --hook gives up on a slow pinboard and still exits 0", { timeout: 30_000 }, async () => {
  const server = await stubPinboard([], 10_000);
  try {
    const result = await runWork(urlOf(server), ["budget", "today", "--hook"], { env: { WORK_BUDGET_HOOK_TIMEOUT_MS: "300" } });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(result.ms < 8_000, `took ${result.ms}ms`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the hook's default timeout leaves room inside its 3s", () => {
  assert.ok(HOOK_TIMEOUT_MS < 3_000);
});

test("hookOutput names the event and defaults to SessionStart", () => {
  const output = JSON.parse(hookOutput(BUDGET, "UserPromptSubmit"));
  assert.equal(output.systemMessage, LINE);
  assert.deepEqual(output.hookSpecificOutput, { hookEventName: "UserPromptSubmit", additionalContext: LINE });
  assert.equal(JSON.parse(hookOutput(BUDGET)).hookSpecificOutput.hookEventName, "SessionStart");
});

test("work budget ack resolves a slug or an id and posts the project id", { timeout: 30_000 }, async () => {
  const seen: Seen[] = [];
  const server = await stubPinboard(seen);
  try {
    const bySlug = await runWork(urlOf(server), ["budget", "ack", "pinboard"]);
    assert.equal(bySlug.code, 0, bySlug.stderr);
    assert.equal(bySlug.stdout.trim(), "Acknowledged pinboard's budget for 2026-12-09.");
    const ack = seen.find((s) => s.url === "/api/budget/ack");
    assert.equal(ack?.method, "POST");
    assert.deepEqual(JSON.parse(ack?.body ?? "{}"), { projectId: 9 });

    seen.length = 0;
    assert.equal((await runWork(urlOf(server), ["budget", "ack", "7"])).code, 0);
    assert.deepEqual(JSON.parse(seen.find((s) => s.url === "/api/budget/ack")?.body ?? "{}"), { projectId: 7 });
  } finally {
    server.close();
  }
});

test("work budget ack rejects an unknown project and a missing argument", { timeout: 30_000 }, async () => {
  const seen: Seen[] = [];
  const server = await stubPinboard(seen);
  try {
    const unknown = await runWork(urlOf(server), ["budget", "ack", "nope"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /no project matching 'nope'/);
    assert.ok(!seen.some((s) => s.url === "/api/budget/ack"));

    const missing = await runWork(urlOf(server), ["budget", "ack"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Usage: work budget ack/);
  } finally {
    server.close();
  }
});
