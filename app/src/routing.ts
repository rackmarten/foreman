// I12a: deterministic routing - which agent should run a task when the
// caller didn't explicitly request one via `--agent=`. Pure and
// synchronous (no network call), same as runner.ts's own
// pickNextRunnableTask, so it's unit-testable without a live pinboard.
//
// Zero rules configured is deliberately a no-op: every task falls back to
// `fallbackAgentName` (the runner's own default), so adding this feature
// doesn't change existing behavior until the operator actually adds rules.

import type { Agent, RoutingRule } from "./pinboard.js";

export interface ResolvedAgent {
  name: string;
  model: string | null;
  autonomyLevel: number | null;
  // I12b: which executor actually runs the task - "cli" (claude -p, the
  // original I4a pipeline) vs. "8ball" (free local models, no repo/worktree/
  // PR - see eightball.ts).
  executor: string;
  // which license (and so which OAuth token, see spawn-env.ts)
  // this agent's run counts against and spawns under. null only for
  // runner.ts's own explicit `--agent=` path when the named agent doesn't
  // resolve to a real, enabled row - every agent returned from here (rule
  // match or fallback) always has a real license.
  licenseId: number | null;
}

interface RoutableTask {
  taskType: string;
  labels: { name: string }[];
  // read by routeTask's Sonnet route only; optional so a caller that never
  // routes by effort can leave it out.
  estimatedEffort?: number | null;
  // the floor a resolved agent must clear - see clearsFloor
  // below. null means no floor (matches every enabled agent), the same as
  // before this field existed.
  autonomyLevel: number | null;
}

function toResolved(agent: Agent): ResolvedAgent {
  return { name: agent.name, model: agent.model, autonomyLevel: agent.autonomyLevel, executor: agent.executor, licenseId: agent.licenseId };
}

function clearsAutonomyFloor(task: RoutableTask, agent: Agent): boolean {
  return task.autonomyLevel === null || agent.autonomyLevel >= task.autonomyLevel;
}

// The agent of the best enabled routing rule matching the task, if any.
function ruleMatch(task: RoutableTask, rules: RoutingRule[], agents: Agent[]): Agent | undefined {
  const enabledAgentsById = new Map(agents.filter((a) => a.enabled && clearsAutonomyFloor(task, a)).map((a) => [a.id, a]));
  const labelNames = new Set(task.labels.map((l) => l.name));

  const matches = rules.filter(
    (r) =>
      r.enabled &&
      enabledAgentsById.has(r.agentId) &&
      (r.taskType === null || r.taskType === task.taskType) &&
      (r.labelName === null || labelNames.has(r.labelName)),
  );
  if (matches.length === 0) return undefined;

  matches.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const weightDiff = enabledAgentsById.get(b.agentId)!.routingWeight - enabledAgentsById.get(a.agentId)!.routingWeight;
    if (weightDiff !== 0) return weightDiff;
    return a.id - b.id;
  });
  return enabledAgentsById.get(matches[0].agentId);
}

// which license the caller is dispatching for, when it is
// dispatching for one in particular. The dispatch loop asks once per enabled
// license, so an unrouted task must fall back to *that* seat's own runner
// rather than always to the single global fallback name - otherwise a second
// license never starts anything unless the operator writes a routing rule for
// every task, and the loop's per-license budget question is answered for a
// task that would then run on the other license anyway.
//
// Undefined means "no particular seat" (the `work task run` path and every
// pre-#152 caller): fallback is the named agent, exactly as before.
export function resolveAgentForTask(
  task: RoutableTask,
  rules: RoutingRule[],
  agents: Agent[],
  fallbackAgentName: string,
  preferLicenseId?: number,
): ResolvedAgent | null {
  // a rule match or the fallback agent is only usable if its own
  // autonomyLevel clears the task's floor - routing used to hand back an
  // agent that runner.ts's own post-hoc check would then refuse anyway,
  // which is both wasted work (a claim + lease taken for nothing) and,
  // worse, a null autonomyLevel agent slipping through unchecked. Filtering
  // here means a task with no eligible agent is refused up front instead.
  const clearsFloor = (agent: Agent) => clearsAutonomyFloor(task, agent);
  const ruleAgent = ruleMatch(task, rules, agents);
  if (ruleAgent) return toResolved(ruleAgent);

  // No degenerate fallback any more: a fallback agent that doesn't exist,
  // isn't enabled, or doesn't clear the floor means no agent may run this
  // task, not a synthetic agent with a null autonomyLevel that bypassed the
  // check entirely.
  const eligible = agents.filter((a) => a.enabled && clearsFloor(a));

  if (preferLicenseId !== undefined) {
    // This seat's own unattended runner. Restricted to executor "cli" on
    // purpose: a license's fallback is the agent that runs the full
    // worktree/PR pipeline, not its LLM gateway executor (free local inference,
    // deliberately reachable only through an explicit routing rule) and not
    // its "cli-host" chat persona. The named global fallback still sorts
    // first when it belongs to this license, so on a single-seat install the
    // answer is the same agent as before this task - by a different route,
    // since the dispatcher now always names a seat once any license row
    // exists. A Sonnet agent sorts after the seat's other runners: it is
    // reached through routeTask's Sonnet route, not as the seat's default.
    const onLicense = eligible
      .filter((a) => a.licenseId === preferLicenseId && a.executor === "cli")
      .sort((a, b) => {
        if (a.name === fallbackAgentName) return -1;
        if (b.name === fallbackAgentName) return 1;
        if (isSonnetModel(a.model) !== isSonnetModel(b.model)) return isSonnetModel(a.model) ? 1 : -1;
        if (b.routingWeight !== a.routingWeight) return b.routingWeight - a.routingWeight;
        return a.id - b.id;
      });
    return onLicense.length > 0 ? toResolved(onLicense[0]) : null;
  }

  const fallback = eligible.find((a) => a.name === fallbackAgentName);
  return fallback ? toResolved(fallback) : null;
}

// The Sonnet route. A task small enough (estimatedEffort <= SONNET_MAX_EFFORT,
// default 3) and carrying none of OPUS_LABELS runs on its license's Sonnet cli
// agent instead of the license's usual runner, when that license has one
// enabled. Everything else routes exactly as resolveAgentForTask does, and a
// matching routing rule still wins over this. An escalation (a retry after a
// failed attempt, a pipeline handback, a task back from rework) skips the
// Sonnet route, so that run goes to the usual (Opus) runner.
//
// Only the agent row's model says which agent is "the Sonnet one", so the
// operator switches the route on or off per license by enabling or disabling
// that agent; SONNET_MAX_EFFORT=0 switches it off everywhere.
export const OPUS_LABELS = ["architecture", "security", "design", "opus"] as const;
export const DEFAULT_SONNET_MAX_EFFORT = 3;

export function resolveSonnetMaxEffort(env: NodeJS.ProcessEnv = process.env, warn: (m: string) => void = console.warn): number {
  const raw = env.SONNET_MAX_EFFORT;
  if (raw === undefined || raw === "") return DEFAULT_SONNET_MAX_EFFORT;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0) return n;
  warn(`ignoring SONNET_MAX_EFFORT '${raw}', expected a whole number >= 0; using ${DEFAULT_SONNET_MAX_EFFORT}`);
  return DEFAULT_SONNET_MAX_EFFORT;
}

export function isSonnetModel(model: string | null): boolean {
  return model !== null && /sonnet/i.test(model);
}

// Whether the task itself qualifies for the Sonnet route. A task with no
// effort estimate does not: unknown size is treated like a big one.
export function sonnetEligible(task: RoutableTask, sonnetMaxEffort: number): boolean {
  if (task.estimatedEffort == null || task.estimatedEffort > sonnetMaxEffort) return false;
  return !task.labels.some((l) => (OPUS_LABELS as readonly string[]).includes(l.name));
}

export interface TaskRoute {
  agent: ResolvedAgent;
  // the agent a failed attempt of this run retries on (the license's usual
  // runner). Set only when `agent` is the Sonnet route's pick.
  escalateTo: ResolvedAgent | null;
  // one line on why this agent, for the run's comments and log; null when
  // routing went exactly as resolveAgentForTask would have.
  reason: string | null;
}

export function routeTask(
  task: RoutableTask,
  rules: RoutingRule[],
  agents: Agent[],
  fallbackAgentName: string,
  preferLicenseId: number | undefined,
  options: { sonnetMaxEffort: number; escalation: string | null },
): TaskRoute | null {
  const base = resolveAgentForTask(task, rules, agents, fallbackAgentName, preferLicenseId);
  if (base === null) return null;
  const plain: TaskRoute = { agent: base, escalateTo: null, reason: null };
  if (ruleMatch(task, rules, agents)) return plain;
  if (!sonnetEligible(task, options.sonnetMaxEffort)) return plain;
  if (base.executor !== "cli" || isSonnetModel(base.model)) return plain;

  const sonnet = agents
    .filter((a) => a.enabled && a.executor === "cli" && a.licenseId === base.licenseId && isSonnetModel(a.model) && clearsAutonomyFloor(task, a))
    .sort((a, b) => b.routingWeight - a.routingWeight || a.id - b.id)[0];
  if (!sonnet) return plain;

  const effort = `effort ${task.estimatedEffort} <= ${options.sonnetMaxEffort}`;
  if (options.escalation !== null) {
    return { ...plain, reason: `${effort}, but ${options.escalation}, so it runs on ${base.name} instead of ${sonnet.name}` };
  }
  return { agent: toResolved(sonnet), escalateTo: base, reason: `${effort}, routed to ${sonnet.name}` };
}

// Why a run of this task starts escalated, or null. `events` is the task's
// journal; only moves into rework are read from it (pinboard resets
// attemptCount when a task is requeued, so the journal is what remembers a
// rework).
export function escalationReason(
  task: { attemptCount: number; repairReason: string | null },
  events: { eventType: string; payload: unknown }[],
): string | null {
  if (task.attemptCount > 0) return `attempt ${task.attemptCount + 1} retries a failed one`;
  if (task.repairReason !== null) return `the pipeline handed it back (${task.repairReason})`;
  const backFromRework = events.some((e) => {
    if (e.eventType === "reject") return true;
    if (e.eventType !== "status" && e.eventType !== "pipeline") return false;
    const to = (e.payload as { to?: unknown } | null)?.to;
    return to === "rework";
  });
  return backFromRework ? "it came back from rework" : null;
}
