import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateRepair, sshHosts } from "./permission-gate.js";
import type { CreateTaskInput } from "./pinboard.js";
import { repairLicense, saveLastKnownLicenses } from "./last-known-config.js";
import {
  REPAIR_ACTOR,
  buildRepairPrompt,
  interpretSession,
  repairArgs,
  repairScope,
  reportRecovery,
  runRepair,
  type RecoveryClient,
  type RepairConfig,
  type RepairFacts,
  type SessionOutcome,
  type SessionRunner,
} from "./pinboard-repair.js";
import { PinboardWatchdog } from "./pinboard-watchdog.js";

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...GIT_ID, ...args], { cwd, stdio: "pipe" }).toString().trim();
}

function facts(overrides: Partial<RepairFacts> = {}): RepairFacts {
  return {
    pinboardUrl: "http://pinboard:8095",
    repoPath: "/ws/org/pinboard",
    worktree: "/tasks/pinboard-repair-20261013T121000Z",
    service: "pinboard",
    homelabDir: "/ws/org/homelab",
    declaration: { ok: true, steps: [{ type: "lxc", host: "pinboard" }] },
    hosts: ["pinboard"],
    mainBranch: "main",
    lastCommit: { sha: "abc1234", date: "2026-10-13T11:50:00+00:00", subject: "Edit: a change that broke it" },
    recentCommits: ["abc1234 2026-10-13T11:50:00+00:00 Edit: a change that broke it"],
    outageStartedAt: "2026-10-13T12:00:00.000Z",
    lastError: "/health answered 502; /api/plan answered 502",
    ...overrides,
  };
}

describe("buildRepairPrompt", () => {
  it("carries the repo, the deploy declaration, the last deploy commit and the health output", () => {
    const prompt = buildRepairPrompt(facts());
    assert.match(prompt, /your working directory, \/tasks\/pinboard-repair-20261013T121000Z, a detached worktree of \/ws\/org\/pinboard at origin\/main/);
    assert.match(prompt, /"host": "pinboard"/);
    assert.match(prompt, /Host\(s\) it runs on: pinboard/);
    assert.match(prompt, /Last commit on main, normally what the last deploy shipped: `abc1234` from 2026-10-13T11:50:00\+00:00: Edit: a change that broke it/);
    assert.match(prompt, /Last health-check output: \/health answered 502; \/api\/plan answered 502/);
    assert.match(prompt, /since 2026-10-13T12:00:00.000Z/);
    assert.match(prompt, /\/ws\/org\/homelab\/scripts\/deploy-service\.sh pinboard/);
    assert.match(prompt, /git push origin HEAD:main` \(never force\)/);
    assert.match(prompt, /touch the postgres data directory or any docker volume/);
    assert.match(prompt, /force-push or rewrite main/);
  });

  it("says what is unknown instead of leaving it out", () => {
    const prompt = buildRepairPrompt(facts({ lastCommit: null, recentCommits: [], lastError: null, hosts: [], declaration: { ok: false, error: "pinboard has no deploy declaration" } }));
    assert.match(prompt, /Last commit on main, normally what the last deploy shipped: unknown/);
    assert.match(prompt, /Last health-check output: none recorded/);
    assert.match(prompt, /Host\(s\) it runs on: unknown/);
    assert.match(prompt, /None usable: pinboard has no deploy declaration/);
  });
});

describe("the repair run's permissions", () => {
  const scope = repairScope(facts());

  it("passes the deny list, the budget and the deny hook to claude", () => {
    const args = repairArgs("prompt", facts());
    const value = (flag: string): string => args[args.indexOf(flag) + 1];
    const denied = value("--disallowedTools").split(",");
    for (const tool of ["Write", "Edit", "NotebookEdit", "Bash(git push --force:*)", "Bash(git push -f:*)", "Bash(docker volume:*)", "Bash(rm:*)", "Bash(gh pr:*)"]) {
      assert.ok(denied.includes(tool), tool);
    }
    // a revert has to reach main, so the blanket push deny is the one dropped
    assert.ok(!denied.includes("Bash(git push:*)"));
    assert.equal(value("--max-budget-usd"), "5");
    assert.equal(value("--permission-mode"), "bypassPermissions");
    const settings = JSON.parse(value("--settings"));
    const hook = settings.hooks.PreToolUse[0];
    assert.equal(hook.matcher, "Bash|Write|Edit|NotebookEdit");
    assert.match(hook.hooks[0].command, /^PINBOARD_REPAIR_GATE_RUN=1 PINBOARD_REPAIR_HOSTS=pinboard PINBOARD_REPAIR_SERVICE=pinboard /);
    assert.match(hook.hooks[0].command, /PINBOARD_REPAIR_WORKTREE='\/tasks\/pinboard-repair-20261013T121000Z' PINBOARD_REPAIR_MAIN=main /);
    // a gate that fails to run blocks the call instead of letting it through
    assert.match(hook.hooks[0].command, /\|\| \{ .* exit 2; \}$/);
    assert.equal(settings.env.CLAUDE_CODE_ENABLE_TELEMETRY, "0");
  });

  it("denies the never list, including inside a remote ssh command", () => {
    for (const command of [
      "docker volume rm pinboard_pgdata",
      "ssh pinboard 'docker volume rm pinboard_db'",
      "ssh pinboard \"cd /app && docker compose down -v\"",
      "rm -rf /var/tmp/x",
      "ssh pinboard rm -rf /srv/pinboard",
      "find . -name '*.log' -delete",
      "git push --force origin main",
      "git push -f origin HEAD:main",
      "git push --force-with-lease origin HEAD:main",
      "git push origin +HEAD:main",
      "git push origin :old-branch",
      "git push origin --delete main",
      "git reset --hard HEAD~1",
      "ssh pinboard 'cd /app && docker compose exec app npm run db:migrate:down'",
      "ssh pinboard \"docker compose exec db psql -U pinboard -c 'DROP TABLE tasks'\"",
      "ssh pinboard 'ls /var/lib/postgresql/data'",
      "ssh pinboard 'sudo chown -R 1000 ./pgdata'",
      "ssh otherservice 'docker compose restart'",
      "ssh -p 22 root@other-host uptime",
      "ssh pinboard 'ssh other-host uptime'",
      "curl -s http://other-service:8080/api/things",
      "scp pinboard:/app/.env .",
      "deploy-service.sh otherservice",
      "../homelab/scripts/deploy-service.sh --release pinboard",
      "bash -c 'git push --force'",
      "eval \"$CMD\"",
      "DOCKER_HOST=ssh://other docker ps",
      "curl --unix-socket /var/run/docker.sock http://localhost/containers/json",
      "cd /ws/org/other && git push origin HEAD:main",
      "git -C /ws/org/other push origin HEAD:main",
      "git push origin HEAD:feature",
      "echo ZG9ja2VyIHZvbHVtZQ== | base64 -d | ssh root@pinboard bash",
      "ssh pinboard bash -s < script.sh",
      "ssh root@pinboard python3 -c 'import shutil'",
      "ssh pinboard 'truncate -s 0 /app/db.log'",
      "sed -i s/a/b/ /app/dist/permission-gate.js",
      "echo x > app/src/index.ts",
      "ssh pinboard 'cd /app && docker compose up -d -V'",
      "cp /tmp/x .",
    ]) {
      assert.equal(evaluateRepair("Bash", { command }, scope).deny, true, command);
    }
    assert.equal(evaluateRepair("Write", { file_path: "x", content: "" }, scope).deny, true);
    assert.equal(evaluateRepair("Edit", { file_path: "x" }, scope).deny, true);
    // a push from anywhere but the worktree
    assert.equal(evaluateRepair("Bash", { command: "git push origin HEAD:main" }, scope, "/ws/org/other").deny, true);
  });

  it("allows the allowed actions", () => {
    for (const command of [
      "git log -5 --format='%h %cI %s' origin/main",
      "git revert --no-edit abc1234",
      "git push origin HEAD:main",
      "ssh pinboard 'cd /app && docker compose ps'",
      "ssh -o BatchMode=yes deploy@pinboard 'cd /app && docker compose logs --tail=200 app'",
      "ssh pinboard 'cd /app && docker compose restart'",
      "ssh pinboard df -h",
      "/ws/org/homelab/scripts/deploy-service.sh pinboard",
      "curl -s -o /dev/null -w '%{http_code}' http://pinboard:8095/health",
      "cat AGENTS.md",
      "/ws/org/homelab/scripts/deploy-service.sh 'pinboard' 2>&1 | tail -50",
      "/ws/org/homelab/scripts/deploy-service.sh pinboard > /tmp/deploy.log 2>&1",
      "ssh root@pinboard 'docker compose logs 2>&1 | grep -i shutdown'",
      "ssh pinboard 'docker compose logs app' | awk '{print $1}' | grep -E 'error|fatal'",
      "ssh pinboard 'cat /app/docker-compose.yml' | grep pgdata",
      "ssh pinboard 'df -h' 2>/dev/null",
    ]) {
      assert.deepEqual(evaluateRepair("Bash", { command }, scope, scope.worktree), { deny: false }, command);
    }
    assert.equal(evaluateRepair("Read", { file_path: "AGENTS.md" }, scope).deny, false);
  });

  it("finds each ssh destination", () => {
    assert.deepEqual(sshHosts("ssh -i key -p 2222 user@pinboard:22 'ssh other uptime'"), ["pinboard", "other"]);
  });

  it("denies through the hook process the run actually spawns", () => {
    const gate = fileURLToPath(new URL("./permission-gate.ts", import.meta.url));
    const run = (command: string): string =>
      spawnSync(process.execPath, ["--import", "tsx", gate], {
        env: { ...process.env, PINBOARD_REPAIR_GATE_RUN: "1", PINBOARD_REPAIR_HOSTS: "pinboard", PINBOARD_REPAIR_SERVICE: "pinboard" },
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
      }).stdout.toString();
    const denied = JSON.parse(run("docker volume rm pinboard_db"));
    assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /^pinboard repair run deny list: /);
    assert.equal(run("ssh pinboard 'docker compose ps'"), "");
  });
});

describe("last known config", () => {
  it("keeps the license list and picks the first enabled license", () => {
    const dir = mkdtempSync(join(tmpdir(), "lkc-"));
    const path = join(dir, "config.json");
    try {
      assert.equal(repairLicense(path), null);
      saveLastKnownLicenses(
        [
          { id: 1, name: "off", tokenEnvVar: "TOKEN_A", enabled: false },
          { id: 2, name: "main", tokenEnvVar: "TOKEN_B", enabled: true },
          { id: 3, name: "second", tokenEnvVar: "TOKEN_C", enabled: true },
        ],
        path,
      );
      assert.deepEqual(repairLicense(path), { id: 2, name: "main", tokenEnvVar: "TOKEN_B", enabled: true });
      const written = statSync(path).mtimeMs;
      saveLastKnownLicenses(JSON.parse(readFileSync(path, "utf8")).licenses, path);
      assert.equal(statSync(path).mtimeMs, written);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("interpretSession", () => {
  const session = (result: SessionOutcome["result"], timedOut = false): SessionOutcome => ({ result, commands: [], timedOut, stderr: "" });

  it("reads the structured output", () => {
    const out = interpretSession(session({ is_error: false, result: JSON.stringify({ outcome: "fixed", summary: "s", actions: ["a"] }), total_cost_usd: 1.5 }));
    assert.deepEqual(out, { outcome: "fixed", costUsd: 1.5, summary: "s", actions: ["a"], note: null });
  });

  it("reports a timeout and a budget stop", () => {
    assert.equal(interpretSession(session(null, true)).outcome, "timed_out");
    assert.equal(interpretSession(session({ is_error: true, result: "", total_cost_usd: 5.02 })).outcome, "failed");
  });
});

// A watchdog wired to the real repair run, against a git fixture standing in
// for pinboard's workspace clone, a stubbed claude session and a stubbed
// pinboard API.
describe("repair run from the watchdog", () => {
  const INTERVAL = 30_000;
  const OUTAGE = 10 * 60_000;
  let dir: string;
  let config: RepairConfig;
  let up: boolean;
  let alerts: string[];
  let sessions: { cwd: string; args: string[]; env: NodeJS.ProcessEnv }[];
  let session: SessionRunner;
  let calls: string[];
  let created: CreateTaskInput[];
  let failReports: number;

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-13T12:00:00Z") });
    dir = mkdtempSync(join(tmpdir(), "repair-"));
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", join(dir, "origin.git")]);
    const repo = join(dir, "org", "pinboard");
    mkdirSync(join(dir, "org"));
    execFileSync("git", ["clone", "--quiet", join(dir, "origin.git"), repo], { stdio: "pipe" });
    mkdirSync(join(repo, ".homelab"));
    writeFileSync(join(repo, ".homelab", "deploy.json"), JSON.stringify({ version: 1, steps: [{ type: "lxc", host: "pinboard" }] }));
    writeFileSync(join(repo, "app.txt"), "ok\n");
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "Init");
    writeFileSync(join(repo, "app.txt"), "broken\n");
    git(repo, "commit", "--quiet", "-am", "Edit: the change that broke it");
    git(repo, "push", "--quiet", "origin", "main");
    const lkc = join(dir, "last-known.json");
    saveLastKnownLicenses([{ id: 7, name: "seat", tokenEnvVar: "CLAUDE_OAUTH_TOKEN_TEST", enabled: true }], lkc);
    config = {
      enabled: true,
      repoPath: repo,
      service: "pinboard",
      projectSlug: "pinboard",
      homelabRoot: join(dir, "no-homelab"),
      worktreeRoot: join(dir, "tasks"),
      lastKnownConfigPath: lkc,
      pinboardUrl: "http://pinboard:8095",
    };
    up = true;
    alerts = [];
    sessions = [];
    calls = [];
    created = [];
    failReports = 0;
    // What a good run does: reverts the last commit and pushes it to main.
    session = async (args, cwd, env) => {
      sessions.push({ cwd, args, env });
      git(cwd, "revert", "--no-edit", "HEAD");
      git(cwd, "push", "--quiet", "origin", "HEAD:main");
      return {
        result: {
          is_error: false,
          result: JSON.stringify({ outcome: "fixed", summary: "The last deploy broke startup.", actions: ["read the logs", "reverted and redeployed"] }),
          total_cost_usd: 1.25,
        },
        commands: ["ssh pinboard 'docker compose logs --tail=200'", "git revert --no-edit HEAD"],
        timedOut: false,
        stderr: "",
      };
    };
  });

  afterEach(() => {
    mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
  });

  const client: RecoveryClient = {
    listProjects: async () => [
      { id: 3, slug: "foreman" },
      { id: 4, slug: "pinboard" },
    ],
    createTask: async (input) => {
      if (failReports > 0) {
        failReports--;
        throw new Error("pinboard answered 503");
      }
      created.push(input);
      calls.push(`create ${input.status} ${input.executorMode}`);
      return { id: 900 + created.length };
    },
    claimTask: async (id, actor) => {
      calls.push(`claim ${id} ${actor.actorType}:${actor.actorName}`);
    },
    advancePipeline: async (id, _actor, to) => {
      calls.push(`pipeline ${id} ${to}`);
    },
  };

  function watchdog(): PinboardWatchdog {
    const notify = async (title: string, message: string): Promise<void> => {
      alerts.push(`${title}: ${message}`);
    };
    return new PinboardWatchdog(
      { intervalMs: INTERVAL, outageMs: OUTAGE, maxRunsPerDay: 2, statePath: join(dir, "state.json") },
      {
        probe: async () => (up ? null : "/health answered 502"),
        notify,
        repair: (ctx) =>
          runRepair(ctx, {
            config,
            notify,
            log: () => {},
            now: Date.now,
            runSession: (...args) => session(...args),
            trust: () => {},
            env: { PATH: process.env.PATH, CLAUDE_OAUTH_TOKEN_TEST: "tok" },
          }),
        report: (record, run) => reportRecovery(record, run, { client, notify, projectSlug: "pinboard" }),
        now: Date.now,
        log: () => {},
      },
    );
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }

  async function runFor(w: PinboardWatchdog, ms: number): Promise<void> {
    for (let t = 0; t < ms; t += INTERVAL) {
      await w.tick();
      await settle();
      mock.timers.tick(INTERVAL);
    }
  }

  it("starts one run per outage, in a worktree of pinboard's clone with the last known seat", async () => {
    const w = watchdog();
    up = false;
    await runFor(w, OUTAGE + 20 * 60_000);
    assert.equal(sessions.length, 1);
    assert.match(sessions[0].cwd, /tasks\/pinboard-repair-20261013T121000$/);
    assert.equal(sessions[0].env.CLAUDE_CODE_OAUTH_TOKEN, "tok");
    assert.equal(sessions[0].env.CLAUDE_OAUTH_TOKEN_TEST, undefined);
    assert.equal(sessions[0].env.DOCKER_HOST, "unix:///nonexistent/docker.sock");
    const prompt = sessions[0].args[sessions[0].args.indexOf("-p") + 1];
    assert.match(prompt, /Edit: the change that broke it/);
    assert.match(prompt, /Last health-check output: \/health answered 502/);
    assert.match(prompt, /"host": "pinboard"/);
    assert.deepEqual(
      alerts.map((a) => a.split(":")[0]),
      ["pinboard is down", "pinboard repair run started", "pinboard repair run"],
    );
    assert.match(alerts[2], /^pinboard repair run: fixed: The last deploy broke startup\. \(0 min, \$1\.25\)\. Pushed: \w+ Revert "Edit: the change that broke it"/);
  });

  it("does not start a second run while the first is still going", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const good = session;
    session = async (...args) => {
      await held;
      return good(...args);
    };
    const w = watchdog();
    up = false;
    await runFor(w, OUTAGE + INTERVAL);
    up = true;
    await runFor(w, INTERVAL);
    up = false;
    await runFor(w, OUTAGE + INTERVAL);
    assert.equal(sessions.length, 0);
    assert.match(alerts.at(-1)!, /No repair run: the previous one is still going/);
    release();
    await settle();
    assert.equal(sessions.length, 1);
  });

  it("files the run in pinboard once pinboard answers and the run has ended", async () => {
    const w = watchdog();
    up = false;
    await runFor(w, 15 * 60_000);
    up = true;
    await runFor(w, INTERVAL);
    assert.deepEqual(calls, ["create defined human", "claim 901 foreman:pinboard-repair", "pipeline 901 review"]);
    assert.equal(created[0].projectId, 4);
    assert.equal(created[0].title, "Repair run: fixed");
    const body = created[0].description ?? "";
    assert.match(body, /from 2026-10-13T12:00:00.000Z until 2026-10-13T12:15:00.000Z \(15 min\)/);
    assert.match(body, /cost \$1\.25/);
    assert.match(body, /Commits pushed to main: \w+ Revert "Edit: the change that broke it"/);
    assert.match(body, /The last deploy broke startup\./);
    assert.match(body, /1\. read the logs\n2\. reverted and redeployed/);
    assert.match(body, /- `ssh pinboard 'docker compose logs --tail=200'`/);
    assert.equal(/filed as task #(\d+) for review/.exec(alerts.at(-1)!)?.[1], "901");
    assert.deepEqual(w.snapshot.pending, []);
    assert.equal(REPAIR_ACTOR.actorType, "foreman");
  });

  it("waits for a run still going at recovery, and retries a failed report without a second task", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const good = session;
    session = async (...args) => {
      await held;
      return good(...args);
    };
    const w = watchdog();
    up = false;
    await runFor(w, OUTAGE + INTERVAL);
    up = true;
    await runFor(w, 2 * INTERVAL);
    assert.deepEqual(calls, []);
    assert.equal(w.snapshot.pending.length, 1);

    release();
    await settle();
    failReports = 1;
    await runFor(w, INTERVAL);
    assert.deepEqual(calls, []);
    await runFor(w, INTERVAL);
    assert.equal(created.length, 1);
    assert.equal(created[0].title, "Repair run: fixed");
    assert.deepEqual(w.snapshot.pending, []);
  });

  it("files a run cut short by a foreman restart as interrupted", async () => {
    session = () => new Promise<SessionOutcome>(() => {});
    up = false;
    await runFor(watchdog(), OUTAGE + INTERVAL);
    // a fresh process: the run went down with the old one
    const w = watchdog();
    up = true;
    await runFor(w, INTERVAL);
    assert.equal(created[0].title, "Repair run: interrupted");
  });

  it("reports a run that could not start", async () => {
    config.lastKnownConfigPath = join(dir, "missing.json");
    const w = watchdog();
    up = false;
    await runFor(w, OUTAGE + INTERVAL);
    assert.equal(sessions.length, 0);
    assert.match(alerts.at(-1)!, /^pinboard repair run: could not start: No credential for the run/);
    up = true;
    await runFor(w, INTERVAL);
    assert.equal(created[0].title, "Repair run: could not start");
  });

  it("starts nothing when repair runs are off", async () => {
    const w = new PinboardWatchdog(
      { intervalMs: INTERVAL, outageMs: OUTAGE, maxRunsPerDay: 2, statePath: join(dir, "state.json"), repairEnabled: false },
      {
        probe: async () => "down",
        notify: async (title, message) => {
          alerts.push(`${title}: ${message}`);
        },
        repair: () => assert.fail("no run expected"),
        now: Date.now,
        log: () => {},
      },
    );
    await runFor(w, OUTAGE + INTERVAL);
    assert.match(alerts[0], /Repair runs are off \(PINBOARD_REPAIR=off\)/);
  });
});
