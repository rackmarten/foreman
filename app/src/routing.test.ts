import assert from "node:assert/strict";
import { test } from "node:test";
import { escalationReason, isSonnetModel, resolveAgentForTask, resolveSonnetMaxEffort, routeTask, sonnetEligible } from "./routing.js";
import type { Agent, RoutingRule } from "./pinboard.js";

function agent(overrides: Partial<Agent> & { id: number; name: string }): Agent {
  return {
    role: null,
    provider: "anthropic",
    model: null,
    executor: "cli",
    autonomyLevel: 3,
    credentialRef: null,
    routingWeight: 1,
    enabled: true,
    licenseId: 1,
    isHost: false,
    ...overrides,
  };
}

function rule(overrides: Partial<RoutingRule> & { id: number; agentId: number }): RoutingRule {
  return { taskType: null, labelName: null, priority: 0, enabled: true, ...overrides };
}

test("resolveAgentForTask falls back to the default agent when no rules exist", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const resolved = resolveAgentForTask({ taskType: "implementation", labels: [], autonomyLevel: null }, [], [fallback], "foreman-runner");
  assert.equal(resolved?.name, "foreman-runner");
});

test("resolveAgentForTask falls back when no rule matches the task", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const other = agent({ id: 2, name: "research-bot" });
  const rules = [rule({ id: 1, agentId: 2, taskType: "research" })];
  const resolved = resolveAgentForTask(
    { taskType: "implementation", labels: [], autonomyLevel: null },
    rules,
    [fallback, other],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "foreman-runner");
});

test("resolveAgentForTask matches by taskType", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const researchBot = agent({ id: 2, name: "research-bot", model: "haiku" });
  const rules = [rule({ id: 1, agentId: 2, taskType: "research" })];
  const resolved = resolveAgentForTask(
    { taskType: "research", labels: [], autonomyLevel: null },
    rules,
    [fallback, researchBot],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "research-bot");
  assert.equal(resolved?.model, "haiku");
});

test("resolveAgentForTask matches by label", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const summarizer = agent({ id: 2, name: "summarizer" });
  const rules = [rule({ id: 1, agentId: 2, labelName: "digest" })];
  const resolved = resolveAgentForTask(
    { taskType: "implementation", labels: [{ name: "digest" }], autonomyLevel: null },
    rules,
    [fallback, summarizer],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "summarizer");
});

test("resolveAgentForTask picks the highest-priority match among several", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const low = agent({ id: 2, name: "low-priority-agent" });
  const high = agent({ id: 3, name: "high-priority-agent" });
  const rules = [
    rule({ id: 1, agentId: 2, taskType: "research", priority: 1 }),
    rule({ id: 2, agentId: 3, taskType: "research", priority: 5 }),
  ];
  const resolved = resolveAgentForTask(
    { taskType: "research", labels: [], autonomyLevel: null },
    rules,
    [fallback, low, high],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "high-priority-agent");
});

test("resolveAgentForTask ties break on the matched agent's routingWeight", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const lightweight = agent({ id: 2, name: "lightweight-agent", routingWeight: 1 });
  const heavyweight = agent({ id: 3, name: "heavyweight-agent", routingWeight: 10 });
  const rules = [
    rule({ id: 1, agentId: 2, taskType: "research", priority: 0 }),
    rule({ id: 2, agentId: 3, taskType: "research", priority: 0 }),
  ];
  const resolved = resolveAgentForTask(
    { taskType: "research", labels: [], autonomyLevel: null },
    rules,
    [fallback, lightweight, heavyweight],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "heavyweight-agent");
});

test("resolveAgentForTask ignores a matching rule that targets a disabled agent", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const disabled = agent({ id: 2, name: "disabled-agent", enabled: false });
  const rules = [rule({ id: 1, agentId: 2, taskType: "research" })];
  const resolved = resolveAgentForTask(
    { taskType: "research", labels: [], autonomyLevel: null },
    rules,
    [fallback, disabled],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "foreman-runner");
});

test("resolveAgentForTask ignores a disabled rule", () => {
  const fallback = agent({ id: 1, name: "foreman-runner" });
  const researchBot = agent({ id: 2, name: "research-bot" });
  const rules = [rule({ id: 1, agentId: 2, taskType: "research", enabled: false })];
  const resolved = resolveAgentForTask(
    { taskType: "research", labels: [], autonomyLevel: null },
    rules,
    [fallback, researchBot],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "foreman-runner");
});

// A past task coverage below: the autonomy floor and the null-instead-of-
// degenerate-fallback behavior.

test("resolveAgentForTask filters a rule-matched agent below the task's autonomy floor, falling back", () => {
  const fallback = agent({ id: 1, name: "foreman-runner", autonomyLevel: 3 });
  const tooLow = agent({ id: 2, name: "low-autonomy-agent", autonomyLevel: 1 });
  const rules = [rule({ id: 1, agentId: 2, taskType: "research" })];
  const resolved = resolveAgentForTask(
    { taskType: "research", labels: [], autonomyLevel: 2 },
    rules,
    [fallback, tooLow],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "foreman-runner");
});

test("resolveAgentForTask returns null when no agent, routed or fallback, clears the autonomy floor", () => {
  const fallback = agent({ id: 1, name: "foreman-runner", autonomyLevel: 1 });
  const tooLow = agent({ id: 2, name: "low-autonomy-agent", autonomyLevel: 1 });
  const rules = [rule({ id: 1, agentId: 2, taskType: "research" })];
  const resolved = resolveAgentForTask(
    { taskType: "research", labels: [], autonomyLevel: 2 },
    rules,
    [fallback, tooLow],
    "foreman-runner",
  );
  assert.equal(resolved, null);
});

test("resolveAgentForTask returns null rather than a degenerate fallback when the fallback agent doesn't exist", () => {
  const resolved = resolveAgentForTask({ taskType: "implementation", labels: [], autonomyLevel: null }, [], [], "foreman-runner");
  assert.equal(resolved, null);
});

test("resolveAgentForTask lets an agent exactly at the floor through", () => {
  const fallback = agent({ id: 1, name: "foreman-runner", autonomyLevel: 2 });
  const resolved = resolveAgentForTask(
    { taskType: "implementation", labels: [], autonomyLevel: 2 },
    [],
    [fallback],
    "foreman-runner",
  );
  assert.equal(resolved?.name, "foreman-runner");
});

// the dispatch loop asks per license, so an unrouted task has to
// fall back to that seat's own runner rather than always to the global one.
test("resolveAgentForTask falls back to the asking license's own cli runner", () => {
  const mine = agent({ id: 1, name: "foreman-runner", licenseId: 1 });
  const theirs = agent({ id: 2, name: "peter-runner", licenseId: 2 });
  const task = { taskType: "implementation", labels: [], autonomyLevel: null };

  assert.equal(resolveAgentForTask(task, [], [mine, theirs], "foreman-runner", 2)?.name, "peter-runner");
  assert.equal(resolveAgentForTask(task, [], [mine, theirs], "foreman-runner", 1)?.name, "foreman-runner");
});

test("a license-scoped fallback ignores non-cli executors on that license", () => {
  const eightBall = agent({ id: 1, name: "8ball-text", licenseId: 2, executor: "8ball", autonomyLevel: 5 });
  const host = agent({ id: 2, name: "foreman-host", licenseId: 2, executor: "cli-host", autonomyLevel: 5 });
  const task = { taskType: "implementation", labels: [], autonomyLevel: null };

  assert.equal(resolveAgentForTask(task, [], [eightBall, host], "foreman-runner", 2), null);
});

test("a license with no eligible runner starts nothing rather than borrowing another's", () => {
  const mine = agent({ id: 1, name: "foreman-runner", licenseId: 1 });
  const task = { taskType: "implementation", labels: [], autonomyLevel: null };

  assert.equal(resolveAgentForTask(task, [], [mine], "foreman-runner", 2), null);
});

test("a routing rule still wins over the asking license's fallback", () => {
  const mine = agent({ id: 1, name: "foreman-runner", licenseId: 1 });
  const theirs = agent({ id: 2, name: "peter-runner", licenseId: 2 });
  const rules = [rule({ id: 1, agentId: 1, taskType: "implementation" })];
  const resolved = resolveAgentForTask(
    { taskType: "implementation", labels: [], autonomyLevel: null },
    rules,
    [mine, theirs],
    "foreman-runner",
    2,
  );
  // Resolves to the other seat's agent - dispatchOnce then leaves the task for
  // that seat's own pass instead of starting it here.
  assert.equal(resolved?.name, "foreman-runner");
  assert.equal(resolved?.licenseId, 1);
});

test("the autonomy floor still applies to a license-scoped fallback", () => {
  const theirs = agent({ id: 2, name: "peter-runner", licenseId: 2, autonomyLevel: 2 });
  const task = { taskType: "implementation", labels: [], autonomyLevel: 4 };
  assert.equal(resolveAgentForTask(task, [], [theirs], "foreman-runner", 2), null);
});

// --- the Sonnet route ---------------------------------------------------------

const opusRunner = agent({ id: 1, name: "foreman-runner" });
const sonnetRunner = agent({ id: 7, name: "foreman-runner-sonnet", model: "claude-sonnet-5-5" });
const small = (overrides: { labels?: string[]; estimatedEffort?: number | null; taskType?: string } = {}) => ({
  taskType: overrides.taskType ?? "implementation",
  labels: (overrides.labels ?? []).map((name) => ({ name })),
  autonomyLevel: null,
  estimatedEffort: overrides.estimatedEffort === undefined ? 2 : overrides.estimatedEffort,
});
const route = (task: ReturnType<typeof small>, opts: { rules?: RoutingRule[]; agents?: Agent[]; escalation?: string | null; max?: number; license?: number } = {}) =>
  routeTask(task, opts.rules ?? [], opts.agents ?? [opusRunner, sonnetRunner], "foreman-runner", opts.license, {
    sonnetMaxEffort: opts.max ?? 3,
    escalation: opts.escalation ?? null,
  });

test("routeTask sends an effort 1-3 task to the license's Sonnet runner, with the usual runner to escalate to", () => {
  for (const estimatedEffort of [1, 2, 3]) {
    const r = route(small({ estimatedEffort }));
    assert.equal(r?.agent.name, "foreman-runner-sonnet");
    assert.equal(r?.escalateTo?.name, "foreman-runner");
    assert.match(r?.reason ?? "", /routed to foreman-runner-sonnet/);
  }
});

test("routeTask keeps a bigger or unestimated task on the usual runner", () => {
  for (const estimatedEffort of [4, 8, null]) {
    const r = route(small({ estimatedEffort }));
    assert.deepEqual(r, { agent: { name: "foreman-runner", model: null, autonomyLevel: 3, executor: "cli", licenseId: 1 }, escalateTo: null, reason: null });
  }
});

test("routeTask honours the configured ceiling, 0 switching the route off", () => {
  assert.equal(route(small({ estimatedEffort: 5 }), { max: 5 })?.agent.name, "foreman-runner-sonnet");
  assert.equal(route(small({ estimatedEffort: 1 }), { max: 0 })?.agent.name, "foreman-runner");
});

test("routeTask keeps architecture, security, design and opus labelled tasks on the usual runner", () => {
  for (const label of ["architecture", "security", "design", "opus"]) {
    assert.equal(route(small({ labels: [label] }))?.agent.name, "foreman-runner", label);
  }
  assert.equal(route(small({ labels: ["docs"] }))?.agent.name, "foreman-runner-sonnet");
});

test("routeTask lets a matching routing rule win over the Sonnet route", () => {
  const research = agent({ id: 3, name: "research-bot" });
  const rules = [rule({ id: 1, agentId: 3, taskType: "research" })];
  const r = route(small({ taskType: "research" }), { rules, agents: [opusRunner, sonnetRunner, research] });
  assert.equal(r?.agent.name, "research-bot");
  assert.equal(r?.escalateTo, null);
  // a rule naming the usual runner itself pins it too, and only for the tasks it matches
  const pinRule = [rule({ id: 2, agentId: 1, labelName: "pinned" })];
  assert.equal(route(small({ labels: ["pinned"] }), { rules: pinRule })?.agent.name, "foreman-runner");
  assert.equal(route(small(), { rules: pinRule })?.agent.name, "foreman-runner-sonnet");
});

test("routeTask starts an escalated run on the usual runner and says why", () => {
  const r = route(small(), { escalation: "it came back from rework" });
  assert.equal(r?.agent.name, "foreman-runner");
  assert.equal(r?.escalateTo, null);
  assert.match(r?.reason ?? "", /came back from rework, so it runs on foreman-runner instead of foreman-runner-sonnet/);
});

test("routeTask only uses an enabled Sonnet cli agent on the same license that clears the floor", () => {
  const other = agent({ id: 8, name: "peter-sonnet", model: "claude-sonnet-5-5", licenseId: 2 });
  assert.equal(route(small(), { agents: [opusRunner, other] })?.agent.name, "foreman-runner");
  assert.equal(route(small(), { agents: [opusRunner, { ...sonnetRunner, enabled: false }] })?.agent.name, "foreman-runner");
  assert.equal(route(small(), { agents: [opusRunner, { ...sonnetRunner, executor: "8ball" }] })?.agent.name, "foreman-runner");
  const floored = { ...small(), autonomyLevel: 4 };
  const r = routeTask(floored, [], [{ ...opusRunner, autonomyLevel: 4 }, sonnetRunner], "foreman-runner", undefined, { sonnetMaxEffort: 3, escalation: null });
  assert.equal(r?.agent.name, "foreman-runner");
  // the second seat's own pair
  const peterOpus = agent({ id: 9, name: "peter-runner", licenseId: 2 });
  assert.equal(route(small(), { agents: [opusRunner, sonnetRunner, peterOpus, other], license: 2 })?.agent.name, "peter-sonnet");
  assert.equal(route(small(), { agents: [opusRunner, sonnetRunner, peterOpus, other], license: 2 })?.escalateTo?.name, "peter-runner");
});

test("routeTask leaves a task whose usual agent is not a cli runner alone", () => {
  const gateway = agent({ id: 1, name: "foreman-runner", executor: "8ball" });
  assert.equal(route(small(), { agents: [gateway, sonnetRunner] })?.agent.name, "foreman-runner");
});

test("routeTask returns null when no agent is eligible at all", () => {
  assert.equal(route(small(), { agents: [] }), null);
});

test("escalationReason: a retry, a pipeline handback and a past move into rework escalate", () => {
  const fresh = { attemptCount: 0, repairReason: null };
  assert.equal(escalationReason(fresh, []), null);
  assert.equal(escalationReason(fresh, [{ eventType: "status", payload: { from: "queued", to: "in_progress" } }]), null);
  assert.match(escalationReason({ ...fresh, attemptCount: 1 }, []) ?? "", /attempt 2 retries/);
  assert.match(escalationReason({ ...fresh, repairReason: "ci_failed" }, []) ?? "", /handed it back \(ci_failed\)/);
  assert.match(escalationReason(fresh, [{ eventType: "status", payload: { from: "review", to: "rework" } }]) ?? "", /back from rework/);
  assert.match(escalationReason(fresh, [{ eventType: "pipeline", payload: { from: "awaiting_ci", to: "rework" } }]) ?? "", /back from rework/);
  assert.match(escalationReason(fresh, [{ eventType: "reject", payload: null }]) ?? "", /back from rework/);
});

test("resolveSonnetMaxEffort defaults to 3 and ignores a bad value", () => {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  assert.equal(resolveSonnetMaxEffort({}, warn), 3);
  assert.equal(resolveSonnetMaxEffort({ SONNET_MAX_EFFORT: "5" }, warn), 5);
  assert.equal(resolveSonnetMaxEffort({ SONNET_MAX_EFFORT: "0" }, warn), 0);
  assert.equal(resolveSonnetMaxEffort({ SONNET_MAX_EFFORT: "two" }, warn), 3);
  assert.equal(warnings.length, 1);
});

test("isSonnetModel and sonnetEligible", () => {
  assert.equal(isSonnetModel("claude-sonnet-5-5"), true);
  assert.equal(isSonnetModel("claude-opus-5-5"), false);
  assert.equal(isSonnetModel(null), false);
  assert.equal(sonnetEligible(small({ estimatedEffort: 3 }), 3), true);
  assert.equal(sonnetEligible(small({ estimatedEffort: 3, labels: ["opus"] }), 3), false);
});

test("a license's fallback prefers its non-Sonnet runner, so the Sonnet one is only the effort route's", () => {
  const sonnetFirst = agent({ id: 2, name: "peter-sonnet", model: "claude-sonnet-5-5", licenseId: 2, routingWeight: 5 });
  const opus = agent({ id: 3, name: "peter-runner", licenseId: 2 });
  const task = { taskType: "implementation", labels: [], autonomyLevel: null };
  assert.equal(resolveAgentForTask(task, [], [sonnetFirst, opus], "foreman-runner", 2)?.name, "peter-runner");
  // a seat with only a Sonnet runner still runs its tasks
  assert.equal(resolveAgentForTask(task, [], [sonnetFirst], "foreman-runner", 2)?.name, "peter-sonnet");
});
