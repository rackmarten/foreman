import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  decideAfterCi,
  decideAfterVerify,
  decideHealthcheckFailure,
  decideMergeFailure,
  evaluateCiRun,
  workflowTriggersOnPushOrPr,
  conflictingFiles,
  ciConflictComment,
  fetchHasWorkflows,
  fetchPrMergeable,
  classifyDeployTargets,
  orderLibrariesFirst,
  healthcheckCommand,
  refreshWorkspaceClone,
  deployStepsFor,
  pipelineRepos,
  repoOrgFor,
  isPublicRepo,
  publicGithubOrgs,
  squashMergeArgs,
  githubOrgFromUrl,
  stageElapsedMs,
  isMigrationFile,
  deletesData,
  newMigrations,
  truncateLog,
  withRetry,
  routeHandback,
  decideCiFailure,
  extractFailingSection,
  failedRunMarker,
  fetchCiFailure,
  fetchBranchHeadSha,
  fetchLatestCiRun,
  handleAwaitingCi,
  orgForPr,
  decideAfterMerge,
  advanceWithLegacyFallback,
  isTransitionRefusal,
  legacyPipelineTarget,
  fetchRedMain,
  previousFailedRunId,
  isDockerHubRateLimited,
  rateLimitMarker,
  rateLimitState,
  decideRateLimitRetry,
  runDeploySequence,
  DEPLOY_RATE_LIMIT_BACKOFF_MS,
  ciTimeoutMs,
  type DeploySequenceDeps,
  type CiFailure,
  type Exec,
  type PipelineRepo,
} from "./pipeline.js";
import type { PipelineTask, PullRequest } from "./pinboard.js";

test("ciTimeoutMs defaults to 30 minutes when FOREMAN_CI_TIMEOUT_MINUTES is unset or empty", () => {
  assert.equal(ciTimeoutMs({}), 30 * 60 * 1000);
  assert.equal(ciTimeoutMs({ FOREMAN_CI_TIMEOUT_MINUTES: "" }), 30 * 60 * 1000);
});

test("ciTimeoutMs uses a valid FOREMAN_CI_TIMEOUT_MINUTES", () => {
  assert.equal(ciTimeoutMs({ FOREMAN_CI_TIMEOUT_MINUTES: "45" }), 45 * 60 * 1000);
  assert.equal(ciTimeoutMs({ FOREMAN_CI_TIMEOUT_MINUTES: "2.5" }), 2.5 * 60 * 1000);
});

test("ciTimeoutMs falls back to 30 minutes for zero, negative or garbage values", () => {
  for (const value of ["0", "-5", "abc", "Infinity", " "]) {
    assert.equal(ciTimeoutMs({ FOREMAN_CI_TIMEOUT_MINUTES: value }), 30 * 60 * 1000, value);
  }
});

// I13, now the poller's: evaluateCiRun drives whether the pipeline waits in
// `awaiting_ci`, moves on, or parks - mirrors deploy-service.sh's own bash
// CI-wait loop.
test("evaluateCiRun proceeds when no run is found at all and no grace period is configured", () => {
  assert.equal(evaluateCiRun(null, 0, 60_000).decision, "proceed");
});

test("evaluateCiRun waits for a run to appear within the grace period", () => {
  assert.equal(evaluateCiRun(null, 0, 60_000, 30_000).decision, "wait");
});

test("evaluateCiRun proceeds once no run has appeared after the grace period elapses", () => {
  assert.equal(evaluateCiRun(null, 30_000, 60_000, 30_000).decision, "proceed");
});

// A PR's mergeability and the head commit's workflows decide what "no run
// yet" means. The default context (mergeable unread, no workflows) is the
// old grace-then-proceed path, covered above.
test("evaluateCiRun table: no run, by mergeability and workflows", () => {
  const done = { status: "completed", conclusion: "success", url: "u" };
  const failed = { status: "completed", conclusion: "failure", url: "u" };
  const running = { status: "in_progress", conclusion: null, url: "u" };
  const cases: [string, Parameters<typeof evaluateCiRun>[0], number, { mergeable: string | null; hasWorkflows: boolean | null }, string][] = [
    ["no run + conflicting", null, 0, { mergeable: "CONFLICTING", hasWorkflows: true }, "conflict"],
    ["no run + conflicting, no workflows, after grace", null, 120_000, { mergeable: "CONFLICTING", hasWorkflows: false }, "conflict"],
    ["green run + conflicting", done, 0, { mergeable: "CONFLICTING", hasWorkflows: true }, "conflict"],
    ["no run + UNKNOWN, after grace", null, 120_000, { mergeable: "UNKNOWN", hasWorkflows: false }, "wait"],
    ["no run + UNKNOWN, after timeout", null, 600_000, { mergeable: "UNKNOWN", hasWorkflows: false }, "no_run"],
    ["no run + workflows, after grace", null, 120_000, { mergeable: "MERGEABLE", hasWorkflows: true }, "wait"],
    ["no run + workflows, after timeout", null, 600_000, { mergeable: "MERGEABLE", hasWorkflows: true }, "no_run"],
    ["no run + workflows unreadable, after grace", null, 120_000, { mergeable: "MERGEABLE", hasWorkflows: null }, "wait"],
    ["no run + no workflows, within grace", null, 1_000, { mergeable: "MERGEABLE", hasWorkflows: false }, "wait"],
    ["no run + no workflows, after grace", null, 120_000, { mergeable: "MERGEABLE", hasWorkflows: false }, "proceed"],
    ["no run + no workflows, mergeable unread", null, 120_000, { mergeable: null, hasWorkflows: false }, "proceed"],
    ["green run + mergeable", done, 0, { mergeable: "MERGEABLE", hasWorkflows: true }, "proceed"],
    ["failed run + mergeable", failed, 0, { mergeable: "MERGEABLE", hasWorkflows: true }, "fail"],
    ["running + UNKNOWN", running, 1_000, { mergeable: "UNKNOWN", hasWorkflows: true }, "wait"],
    ["running past timeout", running, 600_000, { mergeable: "MERGEABLE", hasWorkflows: true }, "fail"],
  ];
  for (const [name, run, elapsed, context, expected] of cases) {
    assert.equal(evaluateCiRun(run, elapsed, 600_000, 60_000, context).decision, expected, name);
  }
});

test("evaluateCiRun's no_run reason says it is not a pass and why", () => {
  const result = evaluateCiRun(null, 1_800_000, 1_800_000, 60_000, { mergeable: "MERGEABLE", hasWorkflows: true });
  assert.equal(result.decision, "no_run");
  assert.match(result.decision === "no_run" ? result.reason : "", /no CI run appeared after 30 minutes, and the repo has workflows/);
});

test("workflowTriggersOnPushOrPr reads the on: key in its usual shapes", () => {
  assert.equal(workflowTriggersOnPushOrPr("name: CI\non: push\njobs: {}\n"), true);
  assert.equal(workflowTriggersOnPushOrPr("on: [push, pull_request]\n"), true);
  assert.equal(workflowTriggersOnPushOrPr("on:\n  pull_request:\n    branches: [main]\njobs:\n  a: {}\n"), true);
  assert.equal(workflowTriggersOnPushOrPr("'on':\n  pull_request_target:\n"), true);
  assert.equal(workflowTriggersOnPushOrPr("on:\n  workflow_dispatch:\n  # push:\njobs:\n  push: {}\n"), false);
  assert.equal(workflowTriggersOnPushOrPr("on:\n  schedule:\n    - cron: '0 0 * * *'\n"), false);
  assert.equal(workflowTriggersOnPushOrPr("on: workflow_call\n"), false);
});

test("conflictingFiles and ciConflictComment name the files git reported", () => {
  const output = "Auto-merging CHANGELOG.md\nCONFLICT (content): Merge conflict in CHANGELOG.md\nCONFLICT (modify/delete): app/src/x.ts deleted in HEAD\n";
  assert.deepEqual(conflictingFiles(output), ["CHANGELOG.md", "app/src/x.ts"]);
  const comment = ciConflictComment("https://github.com/o/r/pull/1", output);
  assert.match(comment, /conflicts with its base branch/);
  assert.match(comment, /Conflicting files: CHANGELOG\.md, app\/src\/x\.ts\./);
  assert.doesNotMatch(ciConflictComment("https://github.com/o/r/pull/1", "timed out"), /Conflicting files/);
});

test("fetchHasWorkflows: a missing directory is no CI, an unreadable one is unknown", () => {
  const notFound = () => ({ ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
  assert.equal(fetchHasWorkflows("o", "r", "sha-none", notFound), false);
  const broken = () => ({ ok: false, stdout: "", stderr: "connection reset" });
  assert.equal(fetchHasWorkflows("o", "r", "sha-broken", broken), null);
  const calls: string[] = [];
  const withCi = (_cmd: string, args: string[]) => {
    calls.push(args[1]);
    if (args[1].includes("contents/.github/workflows?")) return { ok: true, stdout: ".github/workflows/README.md\n.github/workflows/ci.yml\n", stderr: "" };
    return { ok: true, stdout: "on:\n  pull_request:\n", stderr: "" };
  };
  assert.equal(fetchHasWorkflows("o", "r", "sha-ci", withCi), true);
  assert.equal(calls.length, 2, "README.md is not a workflow file");
  assert.equal(fetchHasWorkflows("o", "r", "sha-ci", withCi), true);
  assert.equal(calls.length, 2, "cached per sha");
});

test("fetchPrMergeable reads gh's mergeable field, null on failure", () => {
  assert.equal(fetchPrMergeable("u", () => ({ ok: true, stdout: "CONFLICTING\n", stderr: "" })), "CONFLICTING");
  assert.equal(fetchPrMergeable("u", () => ({ ok: false, stdout: "", stderr: "x" })), null);
});

test("evaluateCiRun waits while a run is still in progress and under the timeout", () => {
  const run = { status: "in_progress", conclusion: null, url: "https://example.com/run/1" };
  assert.equal(evaluateCiRun(run, 1_000, 60_000).decision, "wait");
});

test("evaluateCiRun fails once an in-progress run exceeds the timeout", () => {
  const run = { status: "in_progress", conclusion: null, url: "https://example.com/run/1" };
  const result = evaluateCiRun(run, 60_000, 60_000);
  assert.equal(result.decision, "fail");
  assert.match((result as { reason: string }).reason, /still in_progress/);
});

test("evaluateCiRun fails on a completed failure regardless of elapsed time", () => {
  const run = { status: "completed", conclusion: "failure", url: "https://example.com/run/1" };
  const result = evaluateCiRun(run, 0, 60_000);
  assert.equal(result.decision, "fail");
  assert.match((result as { reason: string }).reason, /CI failed/);
});

test("evaluateCiRun proceeds on a completed non-failure conclusion", () => {
  const run = { status: "completed", conclusion: "success", url: "https://example.com/run/1" };
  assert.equal(evaluateCiRun(run, 0, 60_000).decision, "proceed");
});

// the stage's own timestamp is the clock for every timeout, so a
// poller restart does not hand a wedged stage a fresh budget.
test("stageElapsedMs measures from the stage's own timestamp", () => {
  const now = Date.parse("2026-09-17T12:10:00.000Z");
  assert.equal(stageElapsedMs("2026-09-17T12:00:00.000Z", now), 10 * 60 * 1000);
});

test("stageElapsedMs treats a missing or unparseable timestamp as just entered", () => {
  assert.equal(stageElapsedMs(null, Date.now()), 0);
  assert.equal(stageElapsedMs("not a date", Date.now()), 0);
});

test("stageElapsedMs never returns a negative elapsed time for a clock skew", () => {
  const now = Date.parse("2026-09-17T12:00:00.000Z");
  assert.equal(stageElapsedMs("2026-09-17T12:05:00.000Z", now), 0);
});

// Only a drizzle migration that deletes data holds for a human before merge:
// lost rows cannot be brought back by reverting the PR.
test("isMigrationFile recognises a drizzle migration anywhere in the repo", () => {
  for (const path of ["app/drizzle/0007_add_pipeline_columns.sql", "drizzle/0001_init.sql", 'app/drizzle/0002_\\303\\241.sql"']) assert.equal(isMigrationFile(path), true, path);
  for (const path of ["app/drizzle/meta/_journal.json", "app/src/routes.ts", "scripts/seed.sql", ""]) assert.equal(isMigrationFile(path), false, path);
});

test("deletesData passes migrations that only add or relax", () => {
  for (const sql of [
    'ALTER TABLE "post" ADD COLUMN "added_at" timestamp with time zone;--> statement-breakpoint\nCREATE INDEX "i" ON "post" ("added_at");',
    'CREATE TABLE "tag" ("id" serial PRIMARY KEY, "post" integer REFERENCES "post"("id") ON DELETE cascade);',
    'ALTER TABLE "post" DROP CONSTRAINT "post_fk";',
    'ALTER TABLE "post" ALTER COLUMN "x" DROP NOT NULL;\nALTER TABLE "post" ALTER COLUMN "x" DROP DEFAULT;',
    'DROP INDEX "old_idx";',
    "UPDATE post SET safety = 'safe' WHERE safety IS NULL;",
    '-- we do not DROP TABLE here\nALTER TABLE "a" ADD COLUMN "deleted" boolean;',
    "/* TRUNCATE\n nothing */ SELECT 1;",
    "INSERT INTO log VALUES ('drop table a; delete from b');",
    'ALTER TABLE "a" DROP  CONSTRAINT "x";\nALTER TABLE "a" DROP\n  CONSTRAINT "y";',
    'ALTER TABLE "a" ADD COLUMN "truncate" text',
    'ALTER TABLE "a" ADD COLUMN "b" text--> statement-breakpoint\nDROP INDEX "i"',
    // drizzle-kit's enum change
    'ALTER TABLE "a" ALTER COLUMN "s" SET DATA TYPE text;--> statement-breakpoint\nDROP TYPE "public"."s";--> statement-breakpoint\nCREATE TYPE "public"."s" AS ENUM(\'x\');',
    "DO $$ BEGIN ALTER TABLE a ADD CONSTRAINT c CHECK (b <> 'it''s'); EXCEPTION WHEN duplicate_object THEN null; END $$;",
    "CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW EXECUTE FUNCTION f();",
    "GRANT EXECUTE ON FUNCTION f() TO app;",
    "INSERT INTO a VALUES ('x') ON CONFLICT DO NOTHING;",
    "ALTER TABLE a ADD COLUMN b text DEFAULT '' NOT NULL;",
  ])
    assert.equal(deletesData(sql), false, sql);
});

test("deletesData catches every way a migration loses rows or columns", () => {
  for (const sql of [
    'DROP TABLE "post";',
    'drop table if exists post cascade;',
    'ALTER TABLE "post" DROP COLUMN "caption";',
    "ALTER TABLE post DROP caption;",
    'ALTER TABLE "post"\n  ADD COLUMN "a" text,\n  DROP COLUMN "b";',
    "TRUNCATE post;",
    "DELETE FROM post WHERE id < 5;",
    'ALTER TABLE "a" DROP CONSTRAINT "fk", DROP COLUMN "b";',
    "DROP SCHEMA old CASCADE;",
    // comment markers and semicolons inside strings
    "UPDATE post SET c = replace(c, '--', ''); DROP TABLE old;",
    "ALTER TABLE a ALTER COLUMN b SET DEFAULT '--', DROP COLUMN c;",
    "ALTER TABLE a ALTER COLUMN b SET DEFAULT ';', DROP c;",
    "-- only image/* rows matter\nDROP TABLE a;\n/* done */ SELECT 1;",
    "INSERT INTO s VALUES ('image/*');\nDELETE FROM post;\nINSERT INTO j VALUES ('*/5 * * * *');",
    "SELECT E'it\\'s'; DROP TABLE a; SELECT 'x';",
    // columns that go with their type
    'DROP TYPE "public"."status" CASCADE;',
    "DROP EXTENSION vector CASCADE;",
    "MERGE INTO a USING b ON a.id = b.id WHEN MATCHED THEN DELETE;",
    "DO $$ BEGIN DELETE FROM a; END $$;",
    "DO $do$ BEGIN EXECUTE 'DROP TABLE ' || t; END $do$;",
    "DO $$ BEGIN EXECUTE(format('DROP TABLE %I', t)); END $$;",
    "DO $$ BEGIN EXECUTE('DROP TABLE a'); END $$;",
    "DO 'BEGIN DELETE FROM a; END';",
    "DO LANGUAGE plpgsql 'BEGIN DELETE FROM a; END';",
    "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS 'DELETE FROM a'; SELECT f();",
    "-- note\rDROP TABLE a;",
    "-- old --> statement-breakpoint DROP TABLE a;",
    "ALTER TYPE t DROP ATTRIBUTE b CASCADE;",
    // cannot be read: nested comments, or a quote or comment left open
    "/* a /* b */ don't */ DROP TABLE a; -- don't",
    "SELECT 'oops; ADD COLUMN x",
    "/* oops",
  ])
    assert.equal(deletesData(sql), true, sql);
});

const patchFor = (path: string, ...added: string[]) =>
  [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${added.length} @@`, ...added.map((l) => `+${l}`), "\\ No newline at end of file", ""].join("\n");

test("newMigrations reads new migration files only, line by line", () => {
  const patch =
    patchFor("app/src/a.ts", "db.execute('DROP TABLE x')") +
    patchFor("app/drizzle/0002_x.sql", "ALTER TABLE a ADD b text;", "++ b/src/a.ts", "DROP TABLE a;") +
    patchFor("app/drizzle/meta/_journal.json", "{}") +
    patchFor("app/drizzle/0003_y.sql", "SELECT 1;");
  assert.deepEqual([...newMigrations(patch)], [
    ["app/drizzle/0002_x.sql", "ALTER TABLE a ADD b text;\n++ b/src/a.ts\nDROP TABLE a;\n"],
    ["app/drizzle/0003_y.sql", "SELECT 1;\n"],
  ]);
});

// What the diff does not show in full.
const RENAMED = ["diff --git a/scripts/clean.sql b/drizzle/0003.sql", "similarity index 60%", "rename from scripts/clean.sql", "rename to drizzle/0003.sql", "--- a/scripts/clean.sql", "+++ b/drizzle/0003.sql", "@@ -9,0 +10 @@ x", "+SELECT 5;", ""].join("\n");
const RENAMED_ONLY = ["diff --git a/scripts/clean.sql b/drizzle/0003.sql", "similarity index 100%", "rename from scripts/clean.sql", "rename to drizzle/0003.sql", ""].join("\n");
const EDITED = ["diff --git a/drizzle/0003.sql b/drizzle/0003.sql", "index 1..2 100644", "--- a/drizzle/0003.sql", "+++ b/drizzle/0003.sql", "@@ -1,2 +1,2 @@", " ALTER TABLE a", "-  ADD x int;", "+  ADD y int;", ""].join("\n");
const BINARY = ["diff --git a/drizzle/0003.sql b/drizzle/0003.sql", "new file mode 100644", "index 0..1", "Binary files /dev/null and b/drizzle/0003.sql differ", ""].join("\n");

test("newMigrations leaves out renamed, edited and binary migrations", () => {
  for (const patch of [RENAMED, RENAMED_ONLY, EDITED, BINARY]) assert.equal(newMigrations(patch).size, 0, patch);
});

// a healthy deploy closes the task, whoever it belongs to: review happens
// before a change lands, never after.
test("decideAfterVerify closes an agent task after a healthy deploy", () => {
  const decision = decideAfterVerify("agent", ["glance", "keep"]);
  assert.equal(decision.to, "done");
  assert.equal(decision.note, "Deployed and healthy: glance, keep. Closed automatically (executor agent).");
});

test("decideAfterVerify closes human+agent and human tasks too, never review", () => {
  for (const mode of ["human+agent", "human", undefined]) {
    const decision = decideAfterVerify(mode, ["glance"]);
    assert.equal(decision.to, "done", String(mode));
    assert.match(decision.note, /^Deployed and healthy: glance\. Closed automatically/);
  }
  assert.equal(decideAfterVerify(undefined, []).note, "Deployed. Closed automatically.");
});

// The whole post-CI policy in one place: the auto-deploy opt-in, the
// production guard, the migration hold.
test("decideAfterCi leaves a project without auto-deploy for a human to merge", () => {
  const decision = decideAfterCi({ autoDeployAllowed: false, localPath: "my-org/keep", repoSlugs: ["keep"], holdRepos: [] });
  assert.equal(decision.to, "review");
  assert.equal(decision.reviewReason, "no_auto_deploy");
  assert.match(decision.note, /Auto-deploy is not enabled/);
  // no localPath reads the same as no opt-in
  assert.equal(decideAfterCi({ autoDeployAllowed: true, localPath: null, repoSlugs: ["keep"], holdRepos: [] }).reviewReason, "no_auto_deploy");
});

test("decideAfterCi refuses to merge production even with auto-deploy on", () => {
  const decision = decideAfterCi({ autoDeployAllowed: true, localPath: "my-org/production", repoSlugs: ["production"], holdRepos: [] });
  assert.equal(decision.to, "review");
  assert.equal(decision.reviewReason, "production");
  assert.match(decision.note, /production is never eligible/);
});

test("decideAfterCi holds a data-deleting migration for a human before merge", () => {
  const decision = decideAfterCi({ autoDeployAllowed: true, localPath: "my-org/pinboard", repoSlugs: ["pinboard"], holdRepos: ["pinboard"] });
  assert.equal(decision.to, "review");
  assert.equal(decision.reviewReason, "migration");
  assert.match(decision.note, /migration/);
});

test("decideAfterCi merges an ordinary green diff on an auto-deploy project", () => {
  const decision = decideAfterCi({ autoDeployAllowed: true, localPath: "my-org/glance", repoSlugs: ["glance"], holdRepos: [] });
  assert.equal(decision.to, "awaiting_merge");
  assert.equal(decision.reviewReason, undefined);
});

test("decideAfterCi never asks for a status that no longer exists", () => {
  const inputs = [
    { autoDeployAllowed: false, localPath: "o/a", repoSlugs: ["a"], holdRepos: [] },
    { autoDeployAllowed: true, localPath: "o/production", repoSlugs: ["production"], holdRepos: [] },
    { autoDeployAllowed: true, localPath: "o/a", repoSlugs: ["a"], holdRepos: ["a"] },
    { autoDeployAllowed: true, localPath: "o/a", repoSlugs: ["a"], holdRepos: [] },
  ];
  for (const input of inputs) assert.ok(["review", "awaiting_merge"].includes(decideAfterCi(input).to));
});

// One task can land changes across several repos, each with its own PR on the
// same branch - and the pipeline follows a PR through being merged, so the
// set is filtered by branch rather than by state.
test("pipelineRepos collects every repo with a PR on this attempt's branch", () => {
  const prs = [
    { id: 11, url: "https://github.com/my-org/pinboard/pull/1", repoSlug: "pinboard", branchName: "task-160", state: "merged" },
    { id: 12, url: "https://github.com/my-org/foreman/pull/2", repoSlug: "foreman", branchName: "task-160", state: "open" },
    { id: 13, url: "https://github.com/my-org/foreman/pull/0", repoSlug: "foreman", branchName: "task-99", state: "open" },
  ] as PullRequest[];
  assert.deepEqual(pipelineRepos(prs, "task-160"), [
    { repoSlug: "pinboard", prUrl: "https://github.com/my-org/pinboard/pull/1", prId: 11, state: "merged" },
    { repoSlug: "foreman", prUrl: "https://github.com/my-org/foreman/pull/2", prId: 12, state: "open" },
  ]);
});

// listPullRequests returns newest first, so "first" is the PR this attempt
// just opened - which matters after a a past task deploy_failed handback, where
// the repo has an older merged PR on the same branch as well.
test("pipelineRepos keeps only the first PR per repo", () => {
  const prs = [
    { id: 9, url: "https://github.com/my-org/glance/pull/9", repoSlug: "glance", branchName: "task-7", state: "open" },
    { id: 8, url: "https://github.com/my-org/glance/pull/8", repoSlug: "glance", branchName: "task-7", state: "closed" },
  ] as PullRequest[];
  assert.deepEqual(pipelineRepos(prs, "task-7"), [
    { repoSlug: "glance", prUrl: "https://github.com/my-org/glance/pull/9", prId: 9, state: "open" },
  ]);
});

// which failures are worth an agent run and which the poller
// clears (or waits out) itself.
test("decideMergeFailure rebases inside the window and only then hands back", () => {
  assert.equal(decideMergeFailure(0, 300_000), "rebase");
  assert.equal(decideMergeFailure(299_000, 300_000), "rebase");
  assert.equal(decideMergeFailure(300_000, 300_000), "handback");
});

test("decideHealthcheckFailure retries a just-deployed service before calling the deploy failed", () => {
  assert.equal(decideHealthcheckFailure(0, 300_000), "retry");
  assert.equal(decideHealthcheckFailure(120_000, 300_000), "retry");
  assert.equal(decideHealthcheckFailure(300_000, 300_000), "handback");
});

// deploy targets come from a declaration, not a README grep. An
// empty step list (homelab-kit, cue) is "nothing to deploy", not a failure;
// a missing or broken declaration is reported so the pipeline parks.
test("healthcheckCommand passes the app name only for app steps", () => {
  assert.equal(healthcheckCommand({ type: "lxc", host: "glance" }), "cd /app && ./scripts/healthcheck.sh");
  assert.equal(healthcheckCommand({ type: "app", host: "sandbox", app: "my-moments" }), "cd /app && ./scripts/healthcheck.sh my-moments");
});

test("deployStepsFor reads .homelab/deploy.json and homelab/targets", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-deploy-target-"));
  const declare = (path: string, doc: unknown) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), typeof doc === "string" ? doc : JSON.stringify(doc));
  };
  try {
    declare("glance/.homelab/deploy.json", { version: 1, steps: [{ type: "lxc", host: "glance" }] });
    assert.deepEqual(deployStepsFor("glance", dir), { ok: true, steps: [{ type: "lxc", host: "glance" }] });

    declare("homelab-kit/.homelab/deploy.json", { version: 1, note: "npm package", steps: [] });
    assert.deepEqual(deployStepsFor("homelab-kit", dir), { ok: true, steps: [] });

    // uncik-projects repos are declared on the homelab side, and that wins.
    declare("homelab/targets/my-moments.json", { version: 1, steps: [{ type: "app", host: "sandbox", app: "my-moments" }] });
    declare("my-moments/.homelab/deploy.json", { version: 1, steps: [] });
    assert.deepEqual(deployStepsFor("my-moments", dir), { ok: true, steps: [{ type: "app", host: "sandbox", app: "my-moments" }] });
    // a release block is parsed but never becomes a step.
    const release = {
      host: "production",
      app: "my-moments",
      branch: "production",
      workflow: "release.yml",
      versionFiles: ["server/package.json", "pwa/package.json"],
      images: ["ghcr.io/uncik-projects/my-moments-server"],
      composeRepo: "production",
      composeFile: "projects/my-moments/docker-compose.yml",
    };
    declare("homelab/targets/released.json", { version: 1, steps: [{ type: "app", host: "sandbox", app: "released" }], release });
    assert.deepEqual(deployStepsFor("released", dir), { ok: true, steps: [{ type: "app", host: "sandbox", app: "released" }], release });
    declare("homelab/targets/onlyrelease.json", { version: 1, steps: [], release });
    const onlyRelease = deployStepsFor("onlyrelease", dir);
    assert.ok(onlyRelease.ok && onlyRelease.steps.length === 0 && onlyRelease.release?.host === "production");
    for (const bad of [{ ...release, host: "prod; reboot" }, { ...release, composeFile: "../etc/passwd" }, { ...release, versionFiles: [] }, { ...release, images: "x" }, "yes"]) {
      declare("homelab/targets/badrelease.json", { version: 1, steps: [], release: bad });
      assert.equal(deployStepsFor("badrelease", dir).ok, false, JSON.stringify(bad));
    }
    declare("homelab/targets/prodstep.json", { version: 1, steps: [{ type: "app", host: "production", app: "prodstep" }] });
    assert.equal(deployStepsFor("prodstep", dir).ok, false);
    declare("noapp/.homelab/deploy.json", { version: 1, steps: [{ type: "app", host: "sandbox" }] });
    assert.equal(deployStepsFor("noapp", dir).ok, false);
    declare("badapp/.homelab/deploy.json", { version: 1, steps: [{ type: "app", host: "sandbox", app: "x && reboot" }] });
    assert.equal(deployStepsFor("badapp", dir).ok, false);

    assert.equal(deployStepsFor("no-such-repo", dir).ok, false);
    declare("broken/.homelab/deploy.json", "{not json");
    assert.equal(deployStepsFor("broken", dir).ok, false);
    declare("oldver/.homelab/deploy.json", { steps: [] });
    assert.equal(deployStepsFor("oldver", dir).ok, false);
    declare("badtype/.homelab/deploy.json", { version: 1, steps: [{ type: "docker" }] });
    assert.equal(deployStepsFor("badtype", dir).ok, false);
    // an npm step names a package, not a host.
    declare("kit/.homelab/deploy.json", { version: 1, steps: [{ type: "npm", package: "server-kit" }] });
    assert.deepEqual(deployStepsFor("kit", dir), { ok: true, steps: [{ type: "npm", package: "server-kit" }] });
    // a single-package repo.
    declare("kit/.homelab/deploy.json", { version: 1, steps: [{ type: "npm", package: "server-kit", root: true }, { type: "npm", package: "ui-kit", root: false }] });
    assert.deepEqual(deployStepsFor("kit", dir), { ok: true, steps: [{ type: "npm", package: "server-kit", root: true }, { type: "npm", package: "ui-kit" }] });
    for (const bad of [{ type: "npm" }, { type: "npm", package: "../x" }, { type: "npm", host: "server-kit" }, { type: "npm", package: "server-kit", root: "yes" }]) {
      declare("badnpm/.homelab/deploy.json", { version: 1, steps: [bad] });
      assert.equal(deployStepsFor("badnpm", dir).ok, false, JSON.stringify(bad));
    }
    declare("badhost/.homelab/deploy.json", { version: 1, steps: [{ type: "lxc", host: "a; rm -rf /" }] });
    assert.equal(deployStepsFor("badhost", dir).ok, false);

    const { deployable, undeclared } = classifyDeployTargets(
      [{ repoSlug: "glance" }, { repoSlug: "homelab-kit" }, { repoSlug: "onlyrelease" }, { repoSlug: "no-such-repo" }],
      dir,
    );
    // A repo whose only target is a release has nothing the pipeline deploys.
    assert.deepEqual(deployable, [{ repoSlug: "glance" }]);
    assert.equal(undeclared.length, 1);
    assert.match(undeclared[0], /no-such-repo has no deploy declaration/);

    // a library ("kit", npm step) listed last still deploys first.
    const ordered = classifyDeployTargets([{ repoSlug: "glance" }, { repoSlug: "kit" }], dir);
    assert.deepEqual(ordered.deployable, [{ repoSlug: "kit" }, { repoSlug: "glance" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// libraries (npm steps) deploy before their consumers, and the
// relative order of everything else is untouched.
test("orderLibrariesFirst moves npm-step repos first and keeps the rest in order", () => {
  const lxc = (host: string) => [{ type: "lxc" as const, host }];
  const npm = [{ type: "npm" as const, package: "server-kit" }];
  assert.deepEqual(
    orderLibrariesFirst([
      { repo: "pinboard", steps: lxc("pinboard") },
      { repo: "media", steps: lxc("media") },
      { repo: "homelab-kit", steps: npm },
    ]),
    ["homelab-kit", "pinboard", "media"],
  );
  assert.deepEqual(
    orderLibrariesFirst([
      { repo: "media", steps: lxc("media") },
      { repo: "glance", steps: lxc("glance") },
      { repo: "pinboard", steps: lxc("pinboard") },
    ]),
    ["media", "glance", "pinboard"],
  );
  assert.deepEqual(orderLibrariesFirst([]), []);
});

// the shared workspace clone is only fast-forwarded when that is
// safe - on its default branch and clean - never switched or reset.
test("refreshWorkspaceClone fast-forwards a clean default-branch clone and leaves others alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-refresh-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString().trim();
  try {
    const upstream = join(dir, "upstream");
    mkdirSync(upstream);
    git(upstream, "init", "-q", "-b", "main");
    git(upstream, "commit", "-q", "--allow-empty", "-m", "one");
    const ws = join(dir, "ws");
    mkdirSync(ws);
    git(ws, "clone", "-q", upstream, "glance");
    const clone = join(ws, "glance");
    git(upstream, "commit", "-q", "--allow-empty", "-m", "two");

    assert.equal(refreshWorkspaceClone("glance", ws), null);
    assert.equal(git(clone, "log", "-1", "--format=%s"), "two");

    git(upstream, "commit", "-q", "--allow-empty", "-m", "three");
    writeFileSync(join(clone, "local.txt"), "uncommitted");
    assert.match(refreshWorkspaceClone("glance", ws) ?? "", /local changes/);
    assert.equal(git(clone, "log", "-1", "--format=%s"), "two");

    rmSync(join(clone, "local.txt"));
    git(clone, "checkout", "-q", "-b", "task-1");
    assert.match(refreshWorkspaceClone("glance", ws) ?? "", /on task-1, not main/);
    assert.equal(git(clone, "log", "-1", "--format=%s"), "two");

    assert.equal(refreshWorkspaceClone("not-cloned", ws), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `gh --repo` needs the PR's actual org, not always
// my-org - a uncik-projects repo like my-moments 404s otherwise.
test("repoOrgFor reads the org off the project's own localPath when there is no clone", () => {
  const noClones = join(tmpdir(), "foreman-no-clones-here");
  assert.equal(repoOrgFor("uncik-projects/my-moments", noClones), "uncik-projects");
  assert.equal(repoOrgFor("my-org/pinboard", noClones), "my-org");
});

test("repoOrgFor falls back to the workspace's default org when there is no localPath", () => {
  assert.equal(repoOrgFor(null, "/nowhere", "my-org"), "my-org");
});

// a repo transferred to rackmarten keeps its my-org/ clone.
test("repoOrgFor reads a moved repo's org from its workspace clone's origin", () => {
  const ws = mkdtempSync(join(tmpdir(), "foreman-org-"));
  try {
    for (const [name, url] of [
      ["homelab-kit", "git@github.com:rackmarten/homelab-kit.git"],
      ["pinboard", "https://github.com/rackmarten/pinboard"],
      ["glance", "git@github.com:my-org/glance.git"],
      ["local-only", "/srv/git/local-only.git"],
    ]) {
      const dir = join(ws, "my-org", name);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", dir]);
      execFileSync("git", ["-C", dir, "remote", "add", "origin", url]);
    }
    assert.equal(repoOrgFor("my-org/homelab-kit", ws), "rackmarten");
    assert.equal(repoOrgFor("my-org/pinboard", ws), "rackmarten");
    assert.equal(repoOrgFor("my-org/glance", ws), "my-org");
    assert.equal(repoOrgFor("my-org/local-only", ws), "my-org");
    assert.equal(repoOrgFor("my-org/not-cloned", ws), "my-org");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("githubOrgFromUrl reads ssh and https forms, with and without .git", () => {
  assert.equal(githubOrgFromUrl("git@github.com:rackmarten/homelab-kit.git"), "rackmarten");
  assert.equal(githubOrgFromUrl("git@github.com:rackmarten/homelab-kit"), "rackmarten");
  assert.equal(githubOrgFromUrl("https://github.com/rackmarten/homelab-kit"), "rackmarten");
  assert.equal(githubOrgFromUrl("https://github.com/rackmarten/homelab-kit.git"), "rackmarten");
  assert.equal(githubOrgFromUrl("https://gitlab.com/rackmarten/homelab-kit.git"), null);
  assert.equal(githubOrgFromUrl("git@github.com:only-org"), null);
});

test("truncateLog keeps the tail of an oversized log and says so", () => {
  const log = "x".repeat(50);
  assert.equal(truncateLog(log, 100), log);
  const truncated = truncateLog(log, 10);
  assert.match(truncated, /^…\(truncated\)\n/);
  assert.equal(truncated.endsWith("x".repeat(10)), true);
});

// Deploying pinboard restarts the API the poller reports back to - a call
// landing in that window must not strand a task in the stage it just left.
test("withRetry returns the first successful result without retrying", async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls += 1;
    return "ok";
  }, 4, 0);
  assert.equal(result, "ok");
  assert.equal(calls, 1);
});

test("withRetry retries a failing call and returns once it succeeds", async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw new Error("fetch failed");
    return "ok";
  }, 4, 0);
  assert.equal(result, "ok");
  assert.equal(calls, 3);
});

test("withRetry throws the last error once attempts are exhausted", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => {
      calls += 1;
      throw new Error(`fail ${calls}`);
    }, 3, 0),
    /fail 3/,
  );
  assert.equal(calls, 3);
});

test("an autonomous task's failure goes back to an agent", () => {
  const out = routeHandback(
    { moved: "queued", note: "deploy failed for glance", comment: "boom", repair: { reason: "deploy_failed", context: "ctx" } },
    "agent",
  );
  assert.equal(out.moved, "queued");
  assert.deepEqual(out.repair, { reason: "deploy_failed", context: "ctx" });
  assert.match(out.comment ?? "", /^boom\n\nHanded back to an agent/);
});

test("a human+agent task's failure parks in rework with its evidence", () => {
  const out = routeHandback(
    { moved: "queued", note: "CI failed for glance", comment: "red", repair: { reason: "ci_failed", context: "log" } },
    "human+agent",
  );
  assert.equal(out.moved, "rework");
  assert.deepEqual(out.repair, { reason: "ci_failed", context: "log" });
  assert.match(out.comment ?? "", /Parked in `rework`/);
  assert.match(out.comment ?? "", /human\+agent/);
});

test("a pinboard that sends no executorMode parks rather than risk two agents", () => {
  const out = routeHandback({ moved: "queued", note: "x", repair: { reason: "ci_failed", context: "" } }, undefined);
  assert.equal(out.moved, "rework");
});

test("outcomes that are not handbacks pass through untouched", () => {
  const park = { moved: "rework", note: "no PR", comment: "left for a human" };
  assert.equal(routeHandback(park, "human+agent"), park);
  const advance = { moved: "verifying", note: "deployed" };
  assert.equal(routeHandback(advance, "agent"), advance);
});

// ---------------------------------------------------------------------------
// CI failure evidence, repeat handbacks, red main
// ---------------------------------------------------------------------------

// A fake `gh`: each entry is matched against the joined argv, first hit wins.
function fakeGh(routes: Array<[RegExp, string]>): Exec & { calls: string[] } {
  const calls: string[] = [];
  const exec = ((cmd: string, args: string[]) => {
    const line = `${cmd} ${args.join(" ")}`;
    calls.push(line);
    const hit = routes.find(([pattern]) => pattern.test(line));
    return hit ? { ok: true, stdout: hit[1], stderr: "" } : { ok: false, stdout: "", stderr: `unexpected: ${line}` };
  }) as Exec & { calls: string[] };
  exec.calls = calls;
  return exec;
}

const JOBS = JSON.stringify({
  jobs: [
    { databaseId: 11, name: "security / gitleaks", conclusion: "failure", steps: [{ name: "Checkout", conclusion: "success" }, { name: "Run gitleaks", conclusion: "failure" }] },
    { databaseId: 12, name: "security / shellcheck", conclusion: "success", steps: [] },
  ],
});

const JOB_LOG = [
  "2026-09-28T10:00:00Z ##[group]Run actions/checkout@v4",
  "2026-09-28T10:00:01Z checked out",
  "2026-09-28T10:00:02Z ##[endgroup]",
  "2026-09-28T10:00:03Z ##[group]Run gitleaks detect",
  "2026-09-28T10:00:04Z leak found in foo.env",
  "2026-09-28T10:00:05Z ##[error]Process completed with exit code 1.",
  "2026-09-28T10:00:06Z Post job cleanup.",
].join("\n");

test("extractFailingSection keeps the failing step's group through its error", () => {
  const section = extractFailingSection(JOB_LOG);
  assert.match(section, /^.*##\[group\]Run gitleaks detect/);
  assert.match(section, /leak found/);
  assert.match(section, /##\[error\]/);
  assert.doesNotMatch(section, /checked out|Post job cleanup/);
  assert.equal(extractFailingSection("no markers here"), "no markers here");
});

test("an empty --log-failed falls back to the failed job's raw log", () => {
  const gh = fakeGh([
    [/run list .*--branch task-1/, JSON.stringify([{ databaseId: 99, headSha: "abc", url: "https://gh/run/99" }])],
    [/run view 99 .*--json jobs/, JOBS],
    [/run view 99 .*--log-failed/, ""],
    [/api repos\/my-org\/foo\/actions\/jobs\/11\/logs/, JOB_LOG],
  ]);
  const failure = fetchCiFailure("my-org", "foo", "task-1", gh);
  assert.equal(failure.runId, 99);
  assert.equal(failure.headSha, "abc");
  assert.deepEqual(failure.failingSteps, ["Run gitleaks"]);
  assert.match(failure.log, /^Failing steps: security \/ gitleaks \/ Run gitleaks/);
  assert.match(failure.log, /leak found in foo\.env/);
  assert.doesNotMatch(failure.log, /checked out/);
  // only the failed job's log is fetched
  assert.ok(!gh.calls.some((call) => call.includes("/jobs/12/")));
});

test("says so explicitly when no log could be fetched at all", () => {
  const gh = fakeGh([
    [/run list/, JSON.stringify([{ databaseId: 99, headSha: "abc", url: "https://gh/run/99" }])],
    [/--json jobs/, JOBS],
    [/--log-failed/, ""],
    [/actions\/jobs\/11\/logs/, "   "],
  ]);
  assert.match(fetchCiFailure("my-org", "foo", "task-1", gh).log, /no log output could be fetched for run 99, open https:\/\/gh\/run\/99/);
});

function failure(overrides: Partial<CiFailure> = {}): CiFailure {
  return { runId: 99, headSha: "abc", url: "https://gh/run/99", failingStepLabels: ["j / Run gitleaks"], failingSteps: ["Run gitleaks"], log: "the log", ...overrides };
}
const ciInput = { repoSlug: "foo", prUrl: "https://gh/pr/1", branch: "task-1", reason: "CI failed" };

test("a ci_failed handback records the run id, and the same run failing again parks", () => {
  const first = decideCiFailure({ ...ciInput, failure: failure(), previousRunId: null, redMain: null });
  assert.equal(first.moved, "queued");
  assert.equal(first.repair?.reason, "ci_failed");
  assert.match(first.comment ?? "", /Failed CI run: foo 99 \(head abc\)/);
  assert.match(first.repair?.context ?? "", /Failed CI run: foo 99/);

  const comments = [{ authorName: "foreman-pipeline", body: first.comment ?? "" }];
  assert.equal(previousFailedRunId(comments, "foo"), 99);
  assert.equal(previousFailedRunId(comments, "bar"), null);

  const again = decideCiFailure({ ...ciInput, failure: failure(), previousRunId: previousFailedRunId(comments, "foo"), redMain: null });
  assert.equal(again.moved, "rework");
  assert.equal(again.repair, undefined);
  assert.match(again.comment ?? "", /same run that failed.*no new commits were pushed/s);

  const newPush = decideCiFailure({ ...ciInput, failure: failure({ runId: 100 }), previousRunId: 99, redMain: null });
  assert.equal(newPush.moved, "queued");
});

// 8s after a push the branch's newest run was still the previous
// attempt's red one, and the task parked as "no new commits were pushed".
const OLD_RED = { databaseId: 99, headSha: "old", status: "completed", conclusion: "failure", url: "https://gh/run/99" };

test("an older failed run plus a newer head SHA waits instead of parking", () => {
  const gh = fakeGh([
    [/api repos\/my-org\/foo\/commits\/task-1/, "new\n"],
    [/run list .*--branch task-1/, JSON.stringify([OLD_RED])],
  ]);
  const headSha = fetchBranchHeadSha("my-org", "foo", "task-1", gh);
  assert.equal(headSha, "new");
  const ciRun = fetchLatestCiRun("my-org", "foo", "task-1", headSha, gh);
  assert.equal(ciRun, null);
  assert.equal(evaluateCiRun(ciRun, 8_000, 60_000, 30_000).decision, "wait");
});

test("a failure on the current head SHA still hands back", () => {
  const newRed = { ...OLD_RED, databaseId: 100, headSha: "new", url: "https://gh/run/100" };
  const gh = fakeGh([
    [/run list .*--branch task-1/, JSON.stringify([newRed, OLD_RED])],
    [/run view 100 .*--json jobs/, JOBS],
    [/run view 100 .*--log-failed/, "boom"],
  ]);
  const ciRun = fetchLatestCiRun("my-org", "foo", "task-1", "new", gh);
  assert.equal(ciRun?.databaseId, 100);
  assert.equal(evaluateCiRun(ciRun, 8_000, 60_000, 30_000).decision, "fail");
  const failed = fetchCiFailure("my-org", "foo", "task-1", gh, "new");
  assert.equal(failed.runId, 100);
  assert.equal(failed.headSha, "new");
  assert.equal(decideCiFailure({ ...ciInput, failure: failed, previousRunId: 99, redMain: null }).moved, "queued");
});

test("the same head SHA as the last failure still parks", () => {
  const gh = fakeGh([
    [/run list .*--branch task-1/, JSON.stringify([OLD_RED])],
    [/run view 99 .*--json jobs/, JOBS],
    [/run view 99 .*--log-failed/, "boom"],
  ]);
  assert.equal(fetchLatestCiRun("my-org", "foo", "task-1", "old", gh)?.databaseId, 99);
  const failed = fetchCiFailure("my-org", "foo", "task-1", gh, "old");
  const outcome = decideCiFailure({ ...ciInput, failure: failed, previousRunId: 99, redMain: null });
  assert.equal(outcome.moved, "rework");
  assert.match(outcome.comment ?? "", /same run that failed/);
});

test("fetchCiFailure with a head SHA that has no run yet reads nothing older", () => {
  const gh = fakeGh([[/run list/, JSON.stringify([OLD_RED])]]);
  const failed = fetchCiFailure("my-org", "foo", "task-1", gh, "new");
  assert.equal(failed.runId, null);
  assert.match(failed.log, /no CI run found .* for new/);
});

// A task handed back after some of its PRs merged keeps those rows on the
// same branch, and the merge deleted their head branch. Only the open PRs have
// CI left to check.
const CI_ENTRY: PipelineTask = {
  taskId: 1,
  title: "t",
  stage: "awaiting_ci",
  stageEnteredAt: "2026-12-01T10:00:00Z",
  attemptCount: 2,
  projectId: 1,
  projectSlug: "site",
  localPath: "my-org/site",
  autoDeployAllowed: true,
  executorMode: "agent",
  prUrl: "https://github.com/my-org/site/pull/2",
  prBranch: "task-1",
  prRepoSlug: "site",
};
const MERGED_ALMANAC: PipelineRepo = { repoSlug: "almanac", prUrl: "https://github.com/my-org/almanac/pull/1", prId: 1, state: "merged" };
const OPEN_SITE: PipelineRepo = { repoSlug: "site", prUrl: "https://github.com/my-org/site/pull/2", prId: 2, state: "open" };
const GREEN_SITE: Array<[RegExp, string]> = [
  [/api repos\/my-org\/site\/commits\/task-1/, "s1\n"],
  [/run list --repo my-org\/site --branch task-1/, JSON.stringify([{ databaseId: 5, headSha: "s1", status: "completed", conclusion: "success", url: "https://gh/run/5" }])],
  [/pr view \S+\/site\/pull\/2 --json mergeable/, "MERGEABLE\n"],
  [/pr diff \S+\/site\/pull\/2 --name-only/, "src/index.ts\n"],
];
// Well inside the CI timeout, so an unreadable head would only wait.
const CI_NOW = Date.parse("2026-12-01T10:05:00Z");

test("a merged PR with a deleted branch is skipped and the open green PR moves the task on", async () => {
  // No route for almanac at all: any gh call about it fails, like the 422
  // for its deleted branch did.
  const gh = fakeGh(GREEN_SITE);
  const outcome = await handleAwaitingCi(CI_ENTRY, [MERGED_ALMANAC, OPEN_SITE], CI_NOW, gh);
  assert.equal(outcome.moved, "awaiting_merge");
  assert.equal(outcome.note, "CI green");
  assert.ok(!gh.calls.some((call) => call.includes("almanac")), gh.calls.join("\n"));
});

const SITE_WITH_MIGRATION = (patch: string | null): Array<[RegExp, string]> => [
  ...GREEN_SITE.slice(0, -1),
  [/pr diff \S+\/site\/pull\/2 --name-only/, "app/drizzle/0002_x.sql\n"],
  ...(patch === null ? [] : [[/pr diff \S+\/site\/pull\/2$/, patch] as [RegExp, string]]),
];

test("a green PR with an additive migration merges on its own", async () => {
  const gh = fakeGh(SITE_WITH_MIGRATION(patchFor("app/drizzle/0002_x.sql", 'ALTER TABLE "a" ADD COLUMN "b" text;')));
  const outcome = await handleAwaitingCi(CI_ENTRY, [OPEN_SITE], CI_NOW, gh);
  assert.equal(outcome.moved, "awaiting_merge");
});

test("a migration that deletes data, or cannot be read, waits for a human", async () => {
  for (const patch of [patchFor("app/drizzle/0002_x.sql", 'DROP TABLE "a";'), null, ""]) {
    const outcome = await handleAwaitingCi(CI_ENTRY, [OPEN_SITE], CI_NOW, fakeGh(SITE_WITH_MIGRATION(patch)));
    assert.equal(outcome.moved, "review", String(patch));
    assert.equal(outcome.reviewReason, "migration");
  }
});

test("one unreadable migration next to a harmless one still waits for a human", async () => {
  const additive = patchFor("drizzle/0002.sql", 'ALTER TABLE "a" ADD COLUMN "b" text;');
  const both = (patch: string) => fakeGh([...GREEN_SITE.slice(0, -1), [/pr diff \S+\/site\/pull\/2 --name-only/, "drizzle/0002.sql\ndrizzle/0003.sql\n"], [/pr diff \S+\/site\/pull\/2$/, patch]]);
  for (const other of [RENAMED, RENAMED_ONLY, EDITED, BINARY, patchFor("drizzle/0003.sql", "DROP TABLE a;")]) {
    assert.equal((await handleAwaitingCi(CI_ENTRY, [OPEN_SITE], CI_NOW, both(additive + other))).moved, "review", other);
  }
  const fine = additive + patchFor("drizzle/0003.sql", "SELECT 1;");
  assert.equal((await handleAwaitingCi(CI_ENTRY, [OPEN_SITE], CI_NOW, both(fine))).moved, "awaiting_merge");
});

test("a PR pinboard still has as open but GitHub has merged is skipped once its head cannot be read", async () => {
  const gh = fakeGh([...GREEN_SITE, [/pr view \S+\/almanac\/pull\/1 --json state/, "MERGED\n"]]);
  const outcome = await handleAwaitingCi(CI_ENTRY, [{ ...MERGED_ALMANAC, state: "open" }, OPEN_SITE], CI_NOW, gh);
  assert.equal(outcome.moved, "awaiting_merge");
  assert.ok(!gh.calls.some((call) => /pr diff \S+almanac/.test(call)));
});

test("an open PR whose head cannot be read still waits", async () => {
  const gh = fakeGh([...GREEN_SITE, [/pr view \S+\/almanac\/pull\/1 --json state/, "OPEN\n"]]);
  const outcome = await handleAwaitingCi(CI_ENTRY, [{ ...MERGED_ALMANAC, state: "open" }, OPEN_SITE], CI_NOW, gh);
  assert.equal(outcome.moved, null);
  assert.match(outcome.note, /could not read the head of task-1 for almanac/);
});

test("a task whose PRs are all merged parks instead of reading CI", async () => {
  const gh = fakeGh([]);
  const outcome = await handleAwaitingCi(CI_ENTRY, [MERGED_ALMANAC, { ...OPEN_SITE, state: "merged" }], CI_NOW, gh);
  assert.equal(outcome.moved, "rework");
  assert.match(outcome.comment ?? "", /already merged or closed/);
  assert.deepEqual(gh.calls, []);
});

test("previousFailedRunId ignores markers not written by the pipeline", () => {
  assert.equal(previousFailedRunId([{ authorName: "someone", body: failedRunMarker("foo", 5, null) }], "foo"), null);
});

test("red main failing the same step parks without spending an attempt", () => {
  const outcome = decideCiFailure({ ...ciInput, failure: failure(), previousRunId: null, redMain: { url: "https://gh/run/7", failingSteps: ["Run gitleaks"] } });
  // rework, not queued: nothing is dispatched, so attemptCount is untouched
  assert.equal(outcome.moved, "rework");
  assert.equal(outcome.repair, undefined);
  assert.match(outcome.comment ?? "", /main of foo is already failing Run gitleaks \(https:\/\/gh\/run\/7\); not caused by this task/);
  assert.equal(routeHandback(outcome, "agent"), outcome);
});

test("red main on a different step still hands back", () => {
  const outcome = decideCiFailure({ ...ciInput, failure: failure(), previousRunId: null, redMain: { url: "https://gh/run/7", failingSteps: ["Run shellcheck"] } });
  assert.equal(outcome.moved, "queued");
  assert.equal(outcome.repair?.reason, "ci_failed");
});

test("fetchRedMain reads the default branch's latest completed run", () => {
  const gh = fakeGh([
    [/repo view/, "trunk\n"],
    [/run list .*--branch trunk --status completed/, JSON.stringify([{ databaseId: 7, conclusion: "failure", url: "https://gh/run/7" }])],
    [/run view 7 .*--json jobs/, JOBS],
  ]);
  assert.deepEqual(fetchRedMain("my-org", "foo", gh), { url: "https://gh/run/7", failingSteps: ["Run gitleaks"] });
  const green = fakeGh([
    [/repo view/, "main"],
    [/run list/, JSON.stringify([{ databaseId: 8, conclusion: "success", url: "u" }])],
  ]);
  assert.equal(fetchRedMain("my-org", "foo", green), null);
});

test("orgForPr reads the org from the PR's own URL, not the task's project", () => {
  assert.equal(orgForPr("https://github.com/my-org/sandbox/pull/12", "uncik-projects/my-moments"), "my-org");
  assert.equal(orgForPr("https://github.com/uncik-projects/my-moments/pull/3", "my-org/sandbox"), "uncik-projects");
  assert.equal(orgForPr("not a url", "uncik-projects/my-moments"), "uncik-projects");
  assert.equal(orgForPr(null, null), repoOrgFor(null));
});

test("decideAfterMerge deploys regardless of how the task reached awaiting_merge", () => {
  const out = decideAfterMerge(["https://github.com/my-org/cue/pull/5"], ["cue"], { deployable: [{ repoSlug: "cue" }], undeclared: [] });
  assert.equal(out.moved, "deploying");
  // merged with nothing to deploy is done: there is no post-merge sign-off.
  assert.equal(decideAfterMerge([], ["cue"], { deployable: [], undeclared: [] }).moved, "done");
  assert.equal(decideAfterMerge([], ["cue"], { deployable: [], undeclared: ["cue: no declaration"] }).moved, "rework");
});

// pinboard and foreman deploy separately: a pinboard from before the status
// model change refuses awaiting_merge -> done, so that one move falls back to
// the review it expected.
test("advanceWithLegacyFallback retries a refused no-deploy close as review, and nothing else", async () => {
  const refusal = new Error(
    "http://pinboard/tasks/7/pipeline -> 409 Conflict: {\"error\":\"cannot move a task from 'awaiting_merge' to 'done' (allowed: deploying, review, queued, rework, rejected)\"}",
  );
  assert.equal(isTransitionRefusal(refusal), true);
  assert.equal(isTransitionRefusal(new Error("-> 500 Internal Server Error")), false);
  assert.equal(legacyPipelineTarget("awaiting_merge", "done"), "review");
  assert.equal(legacyPipelineTarget("verifying", "done"), null);

  const noRetry = <T>(fn: () => Promise<T>) => fn();
  const sent: { to: string; reviewReason?: string }[] = [];
  const oldPinboard = async (_id: number, _actor: unknown, to: string, _repair?: unknown, reviewReason?: string) => {
    sent.push({ to, reviewReason });
    if (to === "done") throw refusal;
    return {} as never;
  };
  const landed = await advanceWithLegacyFallback({ taskId: 7, stage: "awaiting_merge" }, { moved: "done", note: "" }, oldPinboard, noRetry);
  assert.equal(landed, "review");
  assert.deepEqual(sent.map((s) => s.to), ["done", "review"]);

  // a new pinboard takes done at once
  sent.length = 0;
  const newPinboard = async (_id: number, _actor: unknown, to: string) => {
    sent.push({ to });
    return {} as never;
  };
  assert.equal(await advanceWithLegacyFallback({ taskId: 7, stage: "awaiting_merge" }, { moved: "done", note: "" }, newPinboard, noRetry), "done");
  assert.deepEqual(sent.map((s) => s.to), ["done"]);

  // the review reason rides along on a move to review
  sent.length = 0;
  await advanceWithLegacyFallback({ taskId: 7, stage: "awaiting_ci" }, { moved: "review", note: "", reviewReason: "migration" }, oldPinboard, noRetry);
  assert.deepEqual(sent, [{ to: "review", reviewReason: "migration" }]);

  // any other refusal is not papered over
  await assert.rejects(
    advanceWithLegacyFallback({ taskId: 7, stage: "verifying" }, { moved: "done", note: "" }, oldPinboard, noRetry),
    /409/,
  );
});

test("fetchCiFailure never returns an empty log: run URL plus job conclusions", () => {
  const exec = (_cmd: string, args: string[]) => {
    if (args[0] === "run" && args[1] === "list") return { ok: true, stdout: '[{"databaseId":36471847069,"url":"https://github.com/my-org/cue/actions/runs/36471847069"}]', stderr: "" };
    if (args.includes("--json")) return { ok: true, stdout: '{"jobs":[{"databaseId":9,"name":"security / gitleaks","conclusion":"failure","steps":[]},{"databaseId":10,"name":"lint","conclusion":"success"}]}', stderr: "" };
    // --log-failed and the jobs-logs API both come back blank.
    if (args[0] === "api") return { ok: true, stdout: "\n", stderr: "" };
    return { ok: true, stdout: "  \n", stderr: "" };
  };
  const failure = fetchCiFailure("my-org", "cue", "task-1", exec);
  assert.match(failure.log, /actions\/runs\/36471847069/);
  assert.match(failure.log, /security \/ gitleaks: failure/);
  assert.doesNotMatch(failure.log, /lint/);
});

test("decideCiFailure never posts an empty evidence block", () => {
  const out = decideCiFailure({
    repoSlug: "lxc-configurator",
    prUrl: "https://github.com/my-org/lxc-configurator/pull/2",
    branch: "task-1",
    reason: "CI failed",
    failure: { runId: 36436238048, headSha: null, url: null, failingStepLabels: [], failingSteps: [], log: "   " },
    previousRunId: null,
    redMain: null,
  });
  assert.match(out.comment ?? "", /output:\n\n\(no log output was captured, open https:\/\/github.com\/my-org\/lxc-configurator\/actions\)/);
});

// A past task
test("isPublicRepo: a rackmarten origin is public, my-org and no clone are not", () => {
  const ws = mkdtempSync(join(tmpdir(), "foreman-public-"));
  try {
    for (const [name, url] of [
      ["pinboard", "git@github.com:rackmarten/pinboard.git"],
      ["glance", "git@github.com:my-org/glance.git"],
    ]) {
      const dir = join(ws, "my-org", name);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", dir]);
      execFileSync("git", ["-C", dir, "remote", "add", "origin", url]);
    }
    const env = {};
    assert.equal(isPublicRepo("my-org/pinboard", ws, env), true);
    assert.equal(isPublicRepo("my-org/glance", ws, env), false);
    assert.equal(isPublicRepo("my-org/not-cloned", ws, env), false);
    assert.equal(isPublicRepo(null, ws, env), false);
    assert.equal(isPublicRepo("my-org/glance", ws, { PUBLIC_GITHUB_ORGS: "rackmarten, my-org" }), true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("publicGithubOrgs defaults to rackmarten and an empty value means none", () => {
  assert.deepEqual(publicGithubOrgs({}), ["rackmarten"]);
  assert.deepEqual(publicGithubOrgs({ PUBLIC_GITHUB_ORGS: "" }), []);
});

test("squashMergeArgs: a public repo's subject drops the pinboard suffix, a private one keeps gh's default", () => {
  const url = "https://github.com/rackmarten/pinboard/pull/41";
  const pub = squashMergeArgs(url, "Fix the board (pinboard #594)");
  assert.deepEqual(pub, ["pr", "merge", url, "--squash", "--delete-branch", "--subject", "Fix the board (#41)"]);
  assert.doesNotMatch(pub.join(" "), /pinboard #|task [#0-9]|#594/);
  assert.deepEqual(squashMergeArgs(url, null), ["pr", "merge", url, "--squash", "--delete-branch"]);
});

// Docker Hub rate limit: retried in `deploying` instead of handed back.

test("isDockerHubRateLimited matches Docker Hub's rate-limit answers", () => {
  const samples = [
    "Error response from daemon: toomanyrequests: You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit",
    " postgres Error toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading: https://www.docker.com/increase-rate-limit",
    "failed to solve: node:22-alpine: failed to resolve source metadata for docker.io/library/node:22-alpine: unexpected status from HEAD request to https://registry-1.docker.io/v2/library/node/manifests/22-alpine: 429 Too Many Requests",
  ];
  for (const sample of samples) assert.equal(isDockerHubRateLimited(sample), true, sample);
});

test("isDockerHubRateLimited ignores other deploy failures", () => {
  const samples = [
    "Error response from daemon: manifest for postgres:99 not found: manifest unknown",
    "ssh: connect to host app-host port 22: Connection timed out",
    "healthcheck failed after 60s",
    "npm ERR! 404 Not Found - GET https://registry.npmjs.org/nope",
    "",
  ];
  for (const sample of samples) assert.equal(isDockerHubRateLimited(sample), false, sample);
});

test("decideRateLimitRetry walks the backoff schedule, then gives up", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.deepEqual(decideRateLimitRetry(0, now), { retry: 1, nextAt: now + 30 * 60_000 });
  assert.deepEqual(decideRateLimitRetry(1, now), { retry: 2, nextAt: now + 60 * 60_000 });
  assert.deepEqual(decideRateLimitRetry(DEPLOY_RATE_LIMIT_BACKOFF_MS.length - 1, now)?.retry, DEPLOY_RATE_LIMIT_BACKOFF_MS.length);
  assert.equal(decideRateLimitRetry(DEPLOY_RATE_LIMIT_BACKOFF_MS.length, now), null);
});

test("rateLimitState reads the latest retry marker posted since the stage began", () => {
  const entered = "2026-01-01T10:00:00.000Z";
  const at = (iso: string, body: string, authorName = "foreman-pipeline") => ({ authorName, body, createdAt: iso });
  const first = Date.parse("2026-01-01T10:30:00.000Z");
  const second = Date.parse("2026-01-01T11:31:00.000Z");
  const comments = [
    at("2026-01-01T09:00:00.000Z", `old stage\n\n${rateLimitMarker(3, Date.parse("2026-01-01T09:30:00.000Z"))}`),
    at("2026-01-01T10:00:05.000Z", `x\n\n${rateLimitMarker(1, first)}\n\nlog`),
    at("2026-01-01T10:31:00.000Z", rateLimitMarker(2, second)),
    at("2026-01-01T10:40:00.000Z", rateLimitMarker(3, second + 1), "someone-else"),
  ];
  assert.deepEqual(rateLimitState(comments, entered), { retries: 2, nextAt: second });
  assert.deepEqual(rateLimitState([], entered), { retries: 0, nextAt: null });
});

function failingDeploy(stderr: string): DeploySequenceDeps {
  return {
    deploy: async () => ({ ran: true, value: { ok: false, stdout: "", stderr } }),
    isSecretStore: () => false,
    keyringHosts: () => [],
    syncHosts: () => ({ ok: true, detail: "" }),
  };
}

test("a rate-limited deploy stays in deploying with a retry comment, until the schedule runs out", async () => {
  const repo = [{ repoSlug: "app", prUrl: "https://github.com/x/app/pull/1", prId: 1 }];
  const deps = failingDeploy("toomanyrequests: You have reached your unauthenticated pull rate limit.");
  const now = Date.parse("2026-01-01T10:00:00.000Z");

  const waiting = await runDeploySequence(repo, 0, deps, { retries: 0, now });
  assert.equal(waiting.moved, null);
  assert.equal(waiting.repair, undefined);
  assert.match(waiting.comment ?? "", /rate limit/);
  assert.deepEqual(rateLimitState([{ authorName: "foreman-pipeline", body: waiting.comment ?? "", createdAt: "2026-01-01T10:00:01.000Z" }], null), {
    retries: 1,
    nextAt: now + DEPLOY_RATE_LIMIT_BACKOFF_MS[0],
  });

  const exhausted = await runDeploySequence(repo, 0, deps, { retries: DEPLOY_RATE_LIMIT_BACKOFF_MS.length, now });
  assert.equal(exhausted.moved, "queued");
  assert.equal(exhausted.repair?.reason, "deploy_failed");
  assert.match(exhausted.comment ?? "", /still rate-limited/);
});

test("a deploy failing for any other reason is still handed back at once", async () => {
  const repo = [{ repoSlug: "app", prUrl: "https://github.com/x/app/pull/1", prId: 1 }];
  const outcome = await runDeploySequence(repo, 0, failingDeploy("manifest unknown"), { retries: 0, now: 0 });
  assert.equal(outcome.moved, "queued");
  assert.doesNotMatch(outcome.comment ?? "", /rate-limited/);
});
