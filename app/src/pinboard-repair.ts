// The repair run the pinboard watchdog starts when pinboard is down
// (pinboard-watchdog.ts decides when; this file is what runs).
//
// One unattended `claude -p` session, with no pinboard task row behind it
// since pinboard is the thing that is down: a worktree of pinboard's workspace
// clone on origin/main, a fixed prompt (repo, deploy declaration, last commit
// on main, last health-check output), $5 and 30 minutes. Its seat is the first
// enabled license from the last license list the dispatcher saw, since
// pinboard can't be asked for one.
//
// What it may do is narrow: read logs and container state on pinboard's host,
// `docker compose restart`, redeploy pinboard, or revert the last commit on
// main, push (never force) and redeploy. The never list (volumes and the
// postgres data directory, down-migrations, deleting anything, force pushes,
// other services and hosts) is enforced by permission-gate.ts's repair mode as
// a PreToolUse hook that denies, not only by the prompt.
//
// When pinboard answers again, reportRecovery files what the run did as a
// pinboard task for a human to read.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DISALLOWED_TOOLS, DEFAULT_EFFORT, DEFAULT_MODEL, modelArgs } from "./agent-settings.js";
import { REPAIR_DENIED_TOOLS, type RepairScope } from "./permission-gate.js";
import { homelabRoot, workspaceRoot } from "./paths.js";
import type { Actor, CreateTaskInput } from "./pinboard.js";
import type { Notifier, RecoveryRecord, RepairContext } from "./pinboard-watchdog.js";
import { deployStepsFor, isHostStep, type DeployDeclaration } from "./pipeline.js";
import { ensureWorkspaceTrusted, runnerSettings } from "./runner.js";
import { agentEnv, claudeBin, resolveSpawnEnv } from "./spawn-env.js";
import { lastKnownConfigPath, repairLicense } from "./last-known-config.js";
import { TASK_ROOT, resolveDefaultBranch } from "./workdir.js";

// The operator's bounds for one run. Not configurable on purpose: raising
// them is a decision, not a setting.
export const REPAIR_BUDGET_USD = 5;
export const REPAIR_TIMEOUT_MS = 30 * 60 * 1000;

export interface RepairConfig {
  enabled: boolean;
  // pinboard's workspace clone, null when none is found.
  repoPath: string | null;
  // The service name deploy-service.sh takes.
  service: string;
  // The pinboard project the recovery task goes into.
  projectSlug: string;
  homelabRoot: string;
  worktreeRoot: string;
  lastKnownConfigPath: string;
  pinboardUrl: string;
}

// PINBOARD_REPAIR_REPO (absolute, or relative to the workspace root), else a
// `pinboard` git checkout in the homelab org directory, else in any org.
export function findPinboardRepo(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | null {
  const root = workspaceRoot(env, home);
  const configured = env.PINBOARD_REPAIR_REPO;
  if (configured) return isAbsolute(configured) ? configured : join(root, configured);
  const candidates = [join(homelabRoot(env, home), "pinboard")];
  try {
    for (const org of readdirSync(root, { withFileTypes: true })) {
      if (org.isDirectory()) candidates.push(join(root, org.name, "pinboard"));
    }
  } catch {
    // No workspace.
  }
  return candidates.find((path) => existsSync(join(path, ".git"))) ?? null;
}

export function repairConfig(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): RepairConfig {
  const repoPath = findPinboardRepo(env, home);
  return {
    enabled: env.PINBOARD_REPAIR !== "off",
    repoPath,
    service: repoPath ? basename(repoPath) : "pinboard",
    projectSlug: env.PINBOARD_REPAIR_PROJECT || "pinboard",
    homelabRoot: homelabRoot(env, home),
    worktreeRoot: env.WORK_TASK_ROOT ?? TASK_ROOT,
    lastKnownConfigPath: lastKnownConfigPath(env, home),
    pinboardUrl: (env.PINBOARD_URL ?? "http://pinboard:8095").replace(/\/+$/, ""),
  };
}

// --- prompt ----------------------------------------------------------------

export interface RepairFacts {
  pinboardUrl: string;
  repoPath: string;
  worktree: string;
  service: string;
  homelabDir: string;
  declaration: DeployDeclaration;
  hosts: string[];
  mainBranch: string;
  // The tip of main when the run started: normally what the last deploy shipped.
  lastCommit: { sha: string; date: string; subject: string } | null;
  recentCommits: string[];
  outageStartedAt: string;
  lastError: string | null;
}

export function buildRepairPrompt(f: RepairFacts): string {
  const declaration = f.declaration.ok
    ? ["```json", JSON.stringify({ steps: f.declaration.steps, ...(f.declaration.release ? { release: f.declaration.release } : {}) }, null, 2), "```"]
    : [`None usable: ${f.declaration.error}`];
  const last = f.lastCommit ? `\`${f.lastCommit.sha}\` from ${f.lastCommit.date}: ${f.lastCommit.subject}` : "unknown (the clone could not be read)";
  const deployScript = join(f.homelabDir, "scripts", "deploy-service.sh");
  return [
    "# pinboard is down: repair run",
    "",
    `pinboard has failed its health check (GET ${f.pinboardUrl}/health or GET ${f.pinboardUrl}/api/plan) without a break since ${f.outageStartedAt}. ` +
      "You are foreman's repair run for it. Nobody is watching and pinboard can't be asked anything, so there is no `work task ask`: " +
      "find out why, act within the rules below, and report. A restart that brings it back is a good result; you don't have to find a deeper fix.",
    "",
    "## What is known",
    "",
    `- pinboard's repo: your working directory, ${f.worktree}, a detached worktree of ${f.repoPath} at origin/${f.mainBranch}. Read its AGENTS.md first.`,
    `- Host(s) it runs on: ${f.hosts.length > 0 ? f.hosts.join(", ") : "unknown"}`,
    `- Last commit on ${f.mainBranch}, normally what the last deploy shipped: ${last}`,
    "- Recent commits on main:",
    ...(f.recentCommits.length > 0 ? f.recentCommits.map((c) => `  - ${c}`) : ["  - none read"]),
    `- Last health-check output: ${f.lastError ?? "none recorded"}`,
    "- Deploy declaration:",
    "",
    ...declaration,
    "",
    "## Allowed, in this order of escalation",
    "",
    `1. Read logs and container state on pinboard's host over ssh (\`docker compose ps\`, \`docker compose logs --tail=200\`, \`df -h\`, \`free -m\`). ${deployScript} shows how it connects.`,
    "2. `docker compose restart` in pinboard's compose directory on that host.",
    `3. Redeploy pinboard: \`${deployScript} ${f.service}\`.`,
    `4. Only if the last deploy plainly broke it: \`git revert --no-edit <sha>\` here, \`git push origin HEAD:${f.mainBranch}\` (never force), then redeploy as in 3.`,
    "",
    `After each step, check both endpoints (\`curl -s -o /dev/null -w '%{http_code}' ${f.pinboardUrl}/health\` and \`.../api/plan\`) before going further.`,
    "",
    "## Never",
    "",
    "- touch the postgres data directory or any docker volume",
    "- run a down-migration or write to the database",
    "- delete anything (files, containers, images, branches, tags)",
    "- force-push or rewrite main",
    "- change any other service, or act on any other host",
    "",
    "These are enforced as well: a denied command stays denied, so don't look for a way around it. If the rules leave nothing to try, stop and say so.",
    "",
    "## When you finish",
    "",
    "Answer with the structured output: `outcome` is `fixed` when both endpoints answer 2xx again, else `not_fixed`; " +
      "`summary` is what you found and why pinboard was down, as far as you can tell; `actions` lists each thing you did, in order; " +
      "`commits` names any commit you pushed.",
  ].join("\n");
}

export const REPAIR_SCHEMA = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["fixed", "not_fixed"] },
    summary: { type: "string" },
    actions: { type: "array", items: { type: "string" } },
    commits: { type: "string" },
  },
  required: ["outcome", "summary", "actions"],
} as const;

// --- permissions -------------------------------------------------------------

// The runner's denies minus the blanket `git push` (a revert has to reach
// main), plus the repair run's own. The PreToolUse hook in repairSettings is
// the real boundary; these are the coarse first line.
export const REPAIR_DISALLOWED_TOOLS = [
  ...DEFAULT_DISALLOWED_TOOLS.filter((t) => t !== "Bash(git push:*)"),
  ...REPAIR_DENIED_TOOLS,
  "Bash(git push --force:*)",
  "Bash(git push --force-with-lease:*)",
  "Bash(git push -f:*)",
  "Bash(git push --delete:*)",
  "Bash(docker volume:*)",
  "Bash(rm:*)",
];

const SHELL_SAFE = /^[A-Za-z0-9._:-]+$/;

export function repairScope(facts: Pick<RepairFacts, "hosts" | "service" | "pinboardUrl" | "worktree" | "mainBranch">): RepairScope {
  let urlHost: string[] = [];
  try {
    urlHost = [new URL(facts.pinboardUrl).hostname];
  } catch {
    // A PINBOARD_URL that does not parse adds no host.
  }
  return {
    hosts: [...new Set([...facts.hosts, ...urlHost])].filter((h) => SHELL_SAFE.test(h)),
    service: facts.service,
    worktree: facts.worktree,
    mainBranch: facts.mainBranch,
  };
}

// The runner's inline settings (Bash timeouts, telemetry opt-out) plus the
// deny hook, which gets its scope through its own command line's env. A hook
// that fails to run at all would let the call through (Claude Code only
// blocks on exit 2), so any failure of the gate itself exits 2.
export function repairSettings(scope: RepairScope): string {
  const isTs = import.meta.url.endsWith(".ts");
  const gatePath = fileURLToPath(new URL(`./permission-gate${isTs ? ".ts" : ".js"}`, import.meta.url));
  const command = isTs ? `npx tsx ${gatePath}` : `${process.execPath} ${gatePath}`;
  const service = SHELL_SAFE.test(scope.service) ? scope.service : "pinboard";
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  const hookEnv = [
    "PINBOARD_REPAIR_GATE_RUN=1",
    `PINBOARD_REPAIR_HOSTS=${scope.hosts.join(",")}`,
    `PINBOARD_REPAIR_SERVICE=${service}`,
    ...(scope.worktree ? [`PINBOARD_REPAIR_WORKTREE=${quote(scope.worktree)}`] : []),
    ...(scope.mainBranch && SHELL_SAFE.test(scope.mainBranch) ? [`PINBOARD_REPAIR_MAIN=${scope.mainBranch}`] : []),
  ].join(" ");
  return JSON.stringify({
    ...JSON.parse(runnerSettings()),
    hooks: {
      PreToolUse: [{ matcher: "Bash|Write|Edit|NotebookEdit", hooks: [{ type: "command", command: `${hookEnv} ${command} || { echo 'pinboard repair gate failed, refusing' >&2; exit 2; }` }] }],
    },
  });
}

export function repairArgs(prompt: string, facts: RepairFacts, budgetUsd: number = REPAIR_BUDGET_USD): string[] {
  return [
    "-p",
    prompt,
    // the worktree's git dir lives in the workspace clone, and the deploy
    // script in the homelab checkout.
    "--add-dir",
    facts.repoPath,
    "--add-dir",
    facts.homelabDir,
    "--output-format",
    "stream-json",
    "--verbose",
    ...modelArgs(DEFAULT_MODEL, DEFAULT_EFFORT),
    "--max-budget-usd",
    String(budgetUsd),
    // Same reasoning as runner.ts: no approval surface, so bypass, with the
    // denies (and the hook) as the boundary.
    "--permission-mode",
    "bypassPermissions",
    "--permission-prompts",
    "none",
    "--disallowedTools",
    REPAIR_DISALLOWED_TOOLS.join(","),
    "--json-schema",
    JSON.stringify(REPAIR_SCHEMA),
    "--settings",
    repairSettings(repairScope(facts)),
  ];
}

// --- the run -----------------------------------------------------------------

export type RepairOutcome = "fixed" | "not_fixed" | "timed_out" | "failed" | "not_started" | "interrupted";

export interface RepairRunResult {
  outcome: RepairOutcome;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  costUsd: number | null;
  summary: string;
  actions: string[];
  // Bash commands the session ran, in order.
  commands: string[];
  // `<short sha> <subject>` of each commit that reached main during the run.
  commitsPushed: string[];
  note: string | null;
}

const OUTCOME_LABELS: Record<RepairOutcome, string> = {
  fixed: "fixed",
  not_fixed: "not fixed",
  timed_out: "timed out",
  failed: "failed",
  not_started: "could not start",
  interrupted: "interrupted",
};

export function outcomeLabel(outcome: RepairOutcome): string {
  return OUTCOME_LABELS[outcome];
}

export interface SessionResult {
  is_error: boolean;
  result: string;
  total_cost_usd?: number;
}

export interface SessionOutcome {
  result: SessionResult | null;
  commands: string[];
  timedOut: boolean;
  stderr: string;
}

export type SessionRunner = (args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<SessionOutcome>;

// Spawns `claude` and reads its stream-json: the Bash commands it runs, and
// the final result line. Past the timeout it gets SIGTERM, then SIGKILL.
export const spawnSession: SessionRunner = (args, cwd, env, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn(claudeBin(), args, { cwd, env });
    child.stdin.end();
    const commands: string[] = [];
    let result: SessionResult | null = null;
    let stderr = "";
    let buffer = "";
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        let line: Record<string, unknown>;
        try {
          line = JSON.parse(raw);
        } catch {
          continue;
        }
        if (line.type === "result") result = line as unknown as SessionResult;
        commands.push(...bashCommands(line));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }, timeoutMs);
    child.on("error", (err) => {
      stderr += String(err);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ result, commands, timedOut, stderr });
    });
  });

export function bashCommands(line: Record<string, unknown>): string[] {
  if (line.type !== "assistant") return [];
  const content = (line.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter((b): b is { type: string; name: string; input: { command?: unknown } } => b?.type === "tool_use" && b.name === "Bash")
    .map((b) => b.input?.command)
    .filter((c): c is string => typeof c === "string");
}

// Synchronous in the dispatch process, so bounded: a fetch stuck on the
// network must not freeze the dispatcher and the watchdog with it.
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", timeout: 120_000 }).toString().trim();
}

function lines(text: string): string[] {
  return text.split("\n").filter(Boolean);
}

export interface RepairDeps {
  config: RepairConfig;
  notify: Notifier;
  log: (message: string) => void;
  now: () => number;
  runSession?: SessionRunner;
  // Workspace trust for the worktree; runner.ts's, which patches ~/.claude.json.
  trust?: (path: string) => void;
  env?: NodeJS.ProcessEnv;
}

function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
}

export function gatherRepairFacts(ctx: RepairContext, config: RepairConfig, repoPath: string, worktree: string, mainBranch: string): RepairFacts {
  let declaration = deployStepsFor(config.service, config.homelabRoot);
  if (!declaration.ok && existsSync(join(repoPath, ".homelab", "deploy.json"))) {
    declaration = deployStepsFor(basename(repoPath), dirname(repoPath));
  }
  const hosts = declaration.ok ? [...new Set(declaration.steps.filter(isHostStep).map((s) => s.host))] : [];
  let lastCommit: RepairFacts["lastCommit"] = null;
  let recentCommits: string[] = [];
  try {
    const [sha, date, ...subject] = git(worktree, ["log", "-1", "--format=%h%x09%cI%x09%s", `origin/${mainBranch}`]).split("\t");
    lastCommit = { sha, date, subject: subject.join("\t") };
    recentCommits = lines(git(worktree, ["log", "-8", "--format=%h %cI %s", `origin/${mainBranch}`]));
  } catch {
    // Left unknown in the prompt.
  }
  return {
    pinboardUrl: config.pinboardUrl,
    repoPath,
    worktree,
    service: config.service,
    homelabDir: join(config.homelabRoot, "homelab"),
    declaration,
    hosts,
    mainBranch,
    lastCommit,
    recentCommits,
    outageStartedAt: ctx.outageStartedAt,
    lastError: ctx.lastError,
  };
}

export function interpretSession(session: SessionOutcome): Pick<RepairRunResult, "outcome" | "costUsd" | "summary" | "actions" | "note"> {
  const costUsd = typeof session.result?.total_cost_usd === "number" ? session.result.total_cost_usd : null;
  if (session.timedOut) {
    return { outcome: "timed_out", costUsd, summary: `The session ran past ${REPAIR_TIMEOUT_MS / 60_000} min and was stopped.`, actions: [], note: null };
  }
  if (!session.result) {
    return { outcome: "failed", costUsd, summary: "The session ended without a result.", actions: [], note: session.stderr.slice(-500) || null };
  }
  if (session.result.is_error) {
    return { outcome: "failed", costUsd, summary: session.result.result || "The session ended with an error (often the budget cap).", actions: [], note: session.stderr.slice(-500) || null };
  }
  try {
    const parsed = JSON.parse(session.result.result) as { outcome?: string; summary?: string; actions?: unknown; commits?: string };
    return {
      outcome: parsed.outcome === "fixed" ? "fixed" : "not_fixed",
      costUsd,
      summary: parsed.summary ?? "",
      actions: Array.isArray(parsed.actions) ? parsed.actions.map(String) : [],
      note: parsed.commits ? `The run reported these commits: ${parsed.commits}` : null,
    };
  } catch {
    return { outcome: "not_fixed", costUsd, summary: session.result.result, actions: [], note: null };
  }
}

export async function runRepair(ctx: RepairContext, deps: RepairDeps): Promise<RepairRunResult> {
  const { config, log } = deps;
  const env = deps.env ?? process.env;
  const startedMs = deps.now();
  const finish = async (fields: Partial<RepairRunResult> & Pick<RepairRunResult, "outcome" | "summary">): Promise<RepairRunResult> => {
    const endedMs = deps.now();
    const result: RepairRunResult = {
      costUsd: null,
      actions: [],
      commands: [],
      commitsPushed: [],
      note: null,
      ...fields,
      startedAt: new Date(startedMs).toISOString(),
      endedAt: new Date(endedMs).toISOString(),
      durationMs: endedMs - startedMs,
    };
    log(`pinboard-repair: ended, ${outcomeLabel(result.outcome)}`);
    const cost = result.costUsd === null ? "" : `, $${result.costUsd.toFixed(2)}`;
    const pushed = result.commitsPushed.length > 0 ? ` Pushed: ${result.commitsPushed.join("; ")}.` : "";
    await deps
      .notify(`pinboard repair run: ${outcomeLabel(result.outcome)}`, `${result.summary} (${Math.round(result.durationMs / 60_000)} min${cost}).${pushed}`.trim(), 4)
      .catch(() => {});
    return result;
  };

  if (!config.repoPath || !existsSync(join(config.repoPath, ".git"))) {
    return finish({ outcome: "not_started", summary: "No pinboard checkout found in the workspace (set PINBOARD_REPAIR_REPO)." });
  }
  const repoPath = config.repoPath;
  const spawnEnv = resolveSpawnEnv(repairLicense(config.lastKnownConfigPath), env);
  if (!spawnEnv.ok) return finish({ outcome: "not_started", summary: `No credential for the run: ${spawnEnv.reason}` });

  let worktree: string;
  let mainBranch: string;
  let before: string;
  try {
    mainBranch = resolveDefaultBranch(repoPath);
    git(repoPath, ["fetch", "--quiet", "origin", mainBranch]);
    mkdirSync(config.worktreeRoot, { recursive: true });
    worktree = join(config.worktreeRoot, `pinboard-repair-${stamp(startedMs)}`);
    git(repoPath, ["worktree", "add", "--detach", worktree, `origin/${mainBranch}`]);
    before = git(worktree, ["rev-parse", "HEAD"]);
  } catch (err) {
    return finish({ outcome: "not_started", summary: `Could not prepare a worktree of ${repoPath}: ${err instanceof Error ? err.message : String(err)}` });
  }

  const facts = gatherRepairFacts(ctx, config, repoPath, worktree, mainBranch);
  (deps.trust ?? ensureWorkspaceTrusted)(worktree);
  log(`pinboard-repair: starting in ${worktree} (budget $${REPAIR_BUDGET_USD}, ${REPAIR_TIMEOUT_MS / 60_000} min)`);
  await deps
    .notify("pinboard repair run started", `A repair run is looking at pinboard (budget $${REPAIR_BUDGET_USD}, ${REPAIR_TIMEOUT_MS / 60_000} min).`, 4)
    .catch(() => {});

  const session = await (deps.runSession ?? spawnSession)(
    repairArgs(buildRepairPrompt(facts), facts),
    worktree,
    agentEnv(spawnEnv.env, {
      WORK_ACTOR_TYPE: "agent",
      WORK_ACTOR_NAME: "pinboard-repair",
      // foreman's container has the host's docker socket; the run's docker
      // commands belong on pinboard's host, over ssh, never on this one.
      DOCKER_HOST: "unix:///nonexistent/docker.sock",
      BASH_DEFAULT_TIMEOUT_MS: "600000",
      BASH_MAX_TIMEOUT_MS: "1800000",
    }, env),
    REPAIR_TIMEOUT_MS,
  );
  const interpreted = interpretSession(session);

  let commitsPushed: string[] = [];
  const notes = interpreted.note ? [interpreted.note] : [];
  try {
    git(worktree, ["fetch", "--quiet", "origin", mainBranch]);
    commitsPushed = lines(git(worktree, ["log", "--format=%h %s", `${before}..origin/${mainBranch}`]));
    const unpushed = lines(git(worktree, ["log", "--format=%h %s", `origin/${mainBranch}..HEAD`]));
    if (unpushed.length > 0) {
      notes.push(`Unpushed commits are left in ${worktree}: ${unpushed.join("; ")}`);
    } else {
      git(repoPath, ["worktree", "remove", "--force", worktree]);
    }
  } catch (err) {
    notes.push(`Could not compare the worktree with origin: ${err instanceof Error ? err.message : String(err)}`);
  }

  return finish({ ...interpreted, commands: session.commands, commitsPushed, note: notes.length > 0 ? notes.join("\n") : null });
}

// What the watchdog records for a run whose result never came back: foreman
// restarted while it was going, which took the session down with it.
export function interruptedRun(record: Pick<RecoveryRecord, "startedAt" | "recoveredAt">): RepairRunResult {
  return {
    outcome: "interrupted",
    startedAt: record.startedAt,
    endedAt: record.recoveredAt,
    durationMs: 0,
    costUsd: null,
    summary:
      "foreman restarted while the repair run was going, so its result was lost. It may have pushed commits to main or " +
      "redeployed before that: check main's log and any pinboard-repair-* worktree left in the task root.",
    actions: [],
    commands: [],
    commitsPushed: [],
    note: null,
  };
}

// --- reporting -----------------------------------------------------------------

export const REPAIR_ACTOR: Actor = { actorType: "foreman", actorName: "pinboard-repair" };

export interface RecoveryClient {
  listProjects(): Promise<{ id: number; slug: string }[]>;
  createTask(input: CreateTaskInput): Promise<{ id: number }>;
  claimTask(taskId: number, actor: Actor): Promise<unknown>;
  advancePipeline(taskId: number, actor: Actor, to: string): Promise<unknown>;
}

const MAX_COMMANDS = 40;

export function recoveryDescription(record: RecoveryRecord, run: RepairRunResult): string {
  const cost = run.costUsd === null ? "unknown" : `$${run.costUsd.toFixed(2)}`;
  const commands = run.commands.slice(0, MAX_COMMANDS).map((c) => `- \`${c.replace(/`/g, "'").replace(/\n/g, " ")}\``);
  if (run.commands.length > MAX_COMMANDS) commands.push(`- ... and ${run.commands.length - MAX_COMMANDS} more`);
  return [
    `pinboard failed its health check from ${record.startedAt} until ${record.recoveredAt} (${record.minutes} min). ` +
      `Last health-check output: ${record.lastError ?? "none recorded"}.`,
    "",
    `foreman's repair run: **${outcomeLabel(run.outcome)}**.`,
    "",
    `- Started ${run.startedAt}, ran ${Math.round(run.durationMs / 60_000)} min, cost ${cost} (caps: $${REPAIR_BUDGET_USD}, ${REPAIR_TIMEOUT_MS / 60_000} min).`,
    `- Commits pushed to main: ${run.commitsPushed.length > 0 ? run.commitsPushed.join("; ") : "none"}`,
    ...(run.note ? [`- Note: ${run.note}`] : []),
    "",
    "## What the run found",
    "",
    run.summary || "(no summary)",
    "",
    "## What it did",
    "",
    ...(run.actions.length > 0 ? run.actions.map((a, i) => `${i + 1}. ${a}`) : ["(nothing reported)"]),
    "",
    "## Commands it ran",
    "",
    ...(commands.length > 0 ? commands : ["(none)"]),
    "",
    "Check the cause is understood and nothing else needs fixing, then close this task.",
  ].join("\n");
}

// Files the run as a task in the pinboard project, in `review` for a human.
// pinboard creates tasks no further than `defined`, so it is claimed and moved
// to review through the pipeline, as a run's own result would be. The task id
// is kept on the record, so a retry after a half-done report does not file a
// second task.
export async function reportRecovery(
  record: RecoveryRecord,
  run: RepairRunResult,
  deps: { client: RecoveryClient; notify: Notifier; projectSlug: string },
): Promise<number> {
  let taskId = record.taskId ?? null;
  if (taskId === null) {
    const project = (await deps.client.listProjects()).find((p) => p.slug === deps.projectSlug);
    if (!project) throw new Error(`no pinboard project '${deps.projectSlug}' to file the repair run in`);
    const task = await deps.client.createTask({
      projectId: project.id,
      title: `Repair run: ${outcomeLabel(run.outcome)}`,
      description: recoveryDescription(record, run),
      status: "defined",
      executorMode: "human",
    });
    taskId = task.id;
    record.taskId = taskId;
  }
  await deps.client.claimTask(taskId, REPAIR_ACTOR);
  await deps.client.advancePipeline(taskId, REPAIR_ACTOR, "review");
  await deps.notify(`pinboard repair run: ${outcomeLabel(run.outcome)}`, `pinboard is back. The repair run is filed as task #${taskId} for review.`).catch(() => {});
  return taskId;
}
