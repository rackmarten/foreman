// the hard floor under `--permission-mode auto` for the chat host
// persona.
//
// Auto mode (see chat.ts's spawnChatTurn) lets Claude Code decide for itself
// when a tool call is risky enough to stop and ask, which is what makes the
// chat feel like an interactive session instead of a permission form. The
// operator's call (2026-09-17) was that its judgment needs a floor: a short
// list of genuinely destructive or outward-facing commands that must reach a
// human every time regardless of what auto thinks.
//
// The mechanism is a PreToolUse hook rather than --disallowedTools, because
// those two do different things: a denylist entry refuses the call outright
// with no way for the operator to say yes, while a hook returning
// `permissionDecision: "ask"` forces the call through the normal approval
// surface (permission-server.ts's MCP prompt tool, which posts into the chat
// thread). Verified live on foreman 2026-09-17 against claude 2.1.266: under
// `--permission-mode auto`, an ordinary `echo` ran unattended while a
// pattern-matched command was escalated.
//
// Spawned by `claude` itself as the hook command - see chat.ts's
// hostPermissionSettings for the same .ts-under-tsx / .js-under-node
// resolution permission-server.ts already uses.

import { createInterface } from "node:readline";

// Matched against a Bash tool call's `command` string. Deliberately short:
// every entry here costs the operator an approval tap on a real workflow, so
// this is "things that change something outside this machine, destroy data, or
// touch production", not a general risk list. Anything not listed is auto
// mode's call to make.
//
// Anchored at the start of a command or just after a shell separator (`;`,
// `&&`, `||`, `|`), so a compound command can't smuggle a listed verb past the
// check by putting it second - and so a mention inside a quoted string or a
// longer word (`git pushd`, `echo "rm -rf"`) doesn't fire.
//
// The anchor also steps over anything that can sit between a separator and the
// real command without changing what it does: inline environment assignments
// (`FOO=1 git push`), an explicit `env` with its own assignments, and
// `command`/`exec`. Review of a past task caught these - an agent writing
// `NODE_ENV=production git push` is entirely natural, and without this the
// always-ask floor simply wouldn't see it.
// An assignment's value may itself be quoted and contain spaces
// (`env GIT_SSH_COMMAND='ssh -i key' git push`), so it is matched as a quoted
// run rather than a bare \S*.
const ASSIGNMENT = String.raw`\w+=(?:'[^']*'|"[^"]*"|\S*)`;
const PREFIX = String.raw`(?:(?:` + ASSIGNMENT + String.raw`|env|command|exec)\s+)*`;
const SEPARATOR = String.raw`(?:^|[;&|(]\s*|\n)\s*` + PREFIX;

// Global options between `git` and its subcommand - `git -C /some/dir push`,
// `git --no-pager push` - are likewise invisible to a naive `git\s+push`.
const GIT_OPTS = String.raw`(?:(?:-[cC]\s+\S+|--\S+|-[a-zA-Z])\s+)*`;

export const ALWAYS_ASK_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: new RegExp(SEPARATOR + String.raw`git\s+` + GIT_OPTS + String.raw`push\b`), reason: "pushes to a remote" },
  { pattern: new RegExp(SEPARATOR + String.raw`git\s+` + GIT_OPTS + String.raw`reset\s+--hard\b`), reason: "discards uncommitted work" },
  { pattern: new RegExp(SEPARATOR + String.raw`git\s+` + GIT_OPTS + String.raw`clean\b`), reason: "deletes untracked files" },
  { pattern: new RegExp(SEPARATOR + String.raw`gh\s+pr\s+(merge|close)\b`), reason: "changes a pull request's state on GitHub" },
  { pattern: new RegExp(SEPARATOR + String.raw`gh\s+release\b`), reason: "publishes a GitHub release" },
  { pattern: new RegExp(SEPARATOR + String.raw`gh\s+repo\s+(delete|archive)\b`), reason: "destroys or archives a repository" },
  { pattern: new RegExp(SEPARATOR + String.raw`rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+`), reason: "recursive or forced delete" },
  { pattern: new RegExp(SEPARATOR + String.raw`(sudo|doas)\b`), reason: "runs as root" },
  { pattern: new RegExp(SEPARATOR + String.raw`(systemctl|journalctl)\s+[^|;&]*\b(stop|disable|mask|restart|vacuum)\b`), reason: "changes a running service" },
  { pattern: new RegExp(SEPARATOR + String.raw`docker\s+(compose\s+)?(down|rm|kill|prune|stop)\b`), reason: "stops or removes containers" },
  { pattern: new RegExp(String.raw`scripts/deploy(-service)?\.sh`), reason: "deploys a service" },
  // Any shell out to another box is outside this machine's blast radius, and
  // the command it carries is invisible to a prefix check - see
  // agent-settings.ts's note on why curl/python3 were never allowlisted.
  { pattern: new RegExp(SEPARATOR + String.raw`(ssh|scp|rsync|pct)\b`), reason: "acts on another machine" },
  // A nested shell or an eval carries its real command inside a quoted string,
  // where none of the patterns above can see it - `bash -c "git push"` would
  // otherwise pass the floor untouched. Rare enough in practice (the Bash tool
  // already runs through a shell, so re-invoking one is unusual) that always
  // asking costs the operator almost nothing, and it closes the one bypass
  // that no amount of pattern refinement would.
  { pattern: new RegExp(SEPARATOR + String.raw`(ba|z|k|da)?sh\s+(?:-\S+\s+)*-[a-zA-Z]*c\b`), reason: "runs a nested shell whose command this check cannot inspect" },
  { pattern: new RegExp(SEPARATOR + String.raw`eval\b`), reason: "evaluates a command this check cannot inspect" },
];

export interface GateDecision {
  ask: boolean;
  reason?: string;
}

// The `command` of a Bash call, or undefined for any other tool - only Bash
// carries a free-text payload a pattern can meaningfully inspect. Every other
// tool is left entirely to auto mode: Edit/Write are already the kind of thing
// auto reasons about, and re-gating them here would put an approval tap on the
// most common action in a working session.
export function commandOf(toolName: string, toolInput: unknown): string | undefined {
  if (toolName !== "Bash") return undefined;
  if (!toolInput || typeof toolInput !== "object") return undefined;
  const command = (toolInput as { command?: unknown }).command;
  return typeof command === "string" ? command : undefined;
}

export function evaluate(toolName: string, toolInput: unknown): GateDecision {
  const command = commandOf(toolName, toolInput);
  if (command === undefined) return { ask: false };
  for (const { pattern, reason } of ALWAYS_ASK_PATTERNS) {
    if (pattern.test(command)) return { ask: true, reason };
  }
  return { ask: false };
}

// A PreToolUse hook communicates by writing JSON on stdout; writing nothing at
// all means "no opinion, carry on with the normal permission flow". Only the
// ask case produces output, so an ordinary tool call pays nothing but this
// process's startup.
export function hookOutput(decision: GateDecision): string | null {
  if (!decision.ask) return null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: `foreman always-ask list: ${decision.reason}`,
    },
  });
}

// The pinboard repair run's hard deny list (pinboard-repair.ts). That run is
// unattended, so there is nobody to ask: anything here is refused outright
// with `permissionDecision: "deny"`, which holds under bypassPermissions.
//
// Unlike the always-ask floor above, these match anywhere in the command, not
// only at a command start: the repair run works over ssh, and the remote
// command sits inside a quoted string (`ssh host "docker volume rm x"`). A
// mention inside an echo is refused too, which costs an unattended run nothing.
//
// This guards against a confused run, not a determined one: text matching can
// always be outrun by a clever enough encoding. The common ways to hide a
// command (nested shells, eval, piping into a shell, base64, interpreters with
// inline code) are refused for that reason, as is writing files from Bash.
const ANY = String.raw`(?:^|[\s;&|(\x60'"])`;
// A command position: the start, or after a separator or an opening quote.
const CMD = String.raw`(?:^|[;&|(\x60'"]\s*|\n\s*)(?:sudo\s+)?`;

export const REPAIR_DENY_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: new RegExp(ANY + String.raw`(rm|rmdir|unlink|shred|wipefs|mkfs(\.\w+)?)(\s|$)`), reason: "deletes files" },
  { pattern: /\s-delete\b/, reason: "deletes files" },
  { pattern: /\bdocker\b[^;&|\n]*\bvolume\b/, reason: "touches a docker volume" },
  { pattern: /\bdocker\b[^;&|\n]*\b(down|rm|rmi|kill|prune)\b/, reason: "stops or removes containers, images or volumes" },
  { pattern: /\bdocker\s+(-H|--host|context)\b|\bDOCKER_HOST=/, reason: "points docker at another host" },
  {
    pattern: /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(\s(--force\S*|--mirror|--delete|--prune|-[a-zA-Z]*[fd][a-zA-Z]*)(?=\s|$)|\s\+\S|\s:\S)/,
    reason: "force-pushes or deletes a remote ref",
  },
  {
    pattern: /\bgit\b[^;&|\n]*\b(clean|filter-branch|filter-repo|reset\s+--hard|branch\s+-[a-zA-Z]*[dD]|tag\s+-d|worktree\s+remove|update-ref\s+-d|reflog\s+expire)\b/,
    reason: "deletes git history or files",
  },
  { pattern: /\b(migrat\w*)\b[\s:_-]*(down|rollback|undo|revert|reset|drop)\b|\bdrizzle-kit\s+drop\b/i, reason: "runs a down-migration" },
  { pattern: /\b(drop\s+(table|database|schema|index)|truncate\s+table|truncate\s+\w|delete\s+from|insert\s+into|alter\s+table|update\s+\S+\s+set)\b/i, reason: "writes to the database" },
  { pattern: /\b(dropdb|pg_resetwal|pg_ctl|initdb|pg_restore)\b/, reason: "acts on postgres itself" },
  { pattern: /\/var\/lib\/postgresql|\/pg_?data\b|\bpg_?data\/|\bpostgres(ql)?[-_]?data\b|\/var\/lib\/docker\/volumes/i, reason: "touches the postgres data directory or docker volumes" },
  { pattern: /\s(-V|--renew-anon-volumes)\b/, reason: "recreates volumes" },
  { pattern: /docker\.sock/, reason: "reaches a docker daemon directly" },
  { pattern: new RegExp(ANY + String.raw`(scp|sftp|rsync|pct|qm|telnet|nc|ncat|socat)(\s|$)`), reason: "acts on another machine" },
  { pattern: /\bProxy(Command|Jump)\b|\bssh\b[^;&|\n]*\s-J\b/, reason: "reaches another host through a proxy" },
  { pattern: new RegExp(CMD + String.raw`(reboot|shutdown|poweroff|halt)\b`), reason: "stops a machine" },
  { pattern: /\bsystemctl\s+[^|;&]*\b(stop|disable|mask|restart|reboot|poweroff)\b/, reason: "stops a machine or a system service" },
  { pattern: new RegExp(ANY + String.raw`(ba|z|k|da)?sh\s+(?:-\S+\s+)*-[a-zA-Z]*c\b`), reason: "runs a nested shell whose command this check cannot inspect" },
  { pattern: new RegExp(ANY + String.raw`eval\b`), reason: "evaluates a command this check cannot inspect" },
  { pattern: /\|\s*(sudo\s+)?(ba|z|k|da)?sh\b|\b(ba|z|k|da)?sh\s+-s\b/, reason: "pipes a command into a shell this check cannot inspect" },
  { pattern: /\bbase64\s+(-\S*d|--decode)|\bxxd\s+-r\b|\bopenssl\s+(enc|base64)\b/, reason: "decodes a command this check cannot inspect" },
  { pattern: new RegExp(ANY + String.raw`(python[0-9.]*|perl|node|ruby|php|awk|gawk|lua)\s+(?:[^\s;&|]+\s+)*-[a-zA-Z]*[ceE]\b`), reason: "runs inline code this check cannot inspect" },
  { pattern: new RegExp(ANY + String.raw`(cp|mv|ln|dd|tee|truncate|chmod|chown|install|patch)(\s|$)`), reason: "writes or changes files" },
  { pattern: /\bsed\s+(?:[^\s;&|]+\s+)*-[a-zA-Z]*i/, reason: "edits files in place" },
  // Output into a file; /dev/null, /tmp and fd duplication (2>&1) stay allowed.
  { pattern: /(^|[^0-9&>-])\d*>>?\s*(?!&|\/dev\/null\b|\/tmp\/)[^\s&]/, reason: "writes to a file" },
];

// Tools the repair run never gets: its allowed actions are restarts,
// redeploys and a `git revert`, none of which edit a file by hand.
export const REPAIR_DENIED_TOOLS = ["Write", "Edit", "NotebookEdit"];

// ssh options that take a value, so the destination is the first word after them.
const SSH_ARG_OPTS = new Set("bcDEeFIiJLlmOoPpQRSWw".split(""));

// The host of every `ssh` destination in a command, `user@` and `:port` dropped.
export function sshHosts(command: string): string[] {
  const hosts: string[] = [];
  // Only the `ssh ` itself is matched, so an ssh nested in another's remote
  // command is still found on its own.
  const re = new RegExp(ANY + String.raw`ssh\s+`, "g");
  for (const match of command.matchAll(re)) {
    const rest = command.slice(match.index + match[0].length).split(/[;&|\n]/)[0];
    const words = rest.trim().split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      const word = words[i].replace(/^['"]|['"]$/g, "");
      if (word.startsWith("-")) {
        if (word.length === 2 && SSH_ARG_OPTS.has(word[1])) i++;
        continue;
      }
      hosts.push(word.replace(/^ssh:\/\//, "").replace(/^[^@]*@/, "").replace(/[:/].*$/, ""));
      break;
    }
  }
  return hosts;
}

// The host of every scheme://host URL in a command.
export function urlHosts(command: string): string[] {
  return [...command.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@'"]+@)?(\[[^\]]+\]|[^\s/:'"?#]+)/gi)].map((m) => m[1].toLowerCase());
}

export interface RepairScope {
  // Every host the run may reach: pinboard's deploy hosts, the host of its URL.
  hosts: string[];
  // The one service `deploy-service.sh` may deploy.
  service: string;
  // The run's worktree and main branch: a push only goes from there, as
  // `git push origin HEAD:<main>`.
  worktree?: string;
  mainBranch?: string;
}

export interface RepairDecision {
  deny: boolean;
  reason?: string;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];

// `cwd` is the hook payload's: the Bash tool's working directory, which a
// `cd` in an earlier call moves.
export function evaluateRepair(toolName: string, toolInput: unknown, scope: RepairScope, cwd?: string): RepairDecision {
  if (REPAIR_DENIED_TOOLS.includes(toolName)) return { deny: true, reason: `${toolName} is not one of the repair run's actions` };
  const command = commandOf(toolName, toolInput);
  if (command === undefined) return { deny: false };
  for (const { pattern, reason } of REPAIR_DENY_PATTERNS) {
    if (pattern.test(command)) return { deny: true, reason };
  }
  const allowed = new Set([...scope.hosts, ...LOCAL_HOSTS].map((h) => h.toLowerCase()));
  for (const host of [...sshHosts(command), ...urlHosts(command)]) {
    if (!allowed.has(host.toLowerCase())) return { deny: true, reason: `acts on ${host}, which is not pinboard's host` };
  }
  if (/\bgit\b[^;&|\n]*\bpush\b/.test(command)) {
    const main = scope.mainBranch ?? "main";
    const exact = new RegExp(String.raw`^\s*git\s+push\s+origin\s+HEAD:(refs/heads/)?` + main.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`\s*$`);
    if (!exact.test(command)) return { deny: true, reason: `a push is only \`git push origin HEAD:${main}\`, on its own` };
    if (scope.worktree && cwd !== undefined && cwd !== scope.worktree) {
      return { deny: true, reason: `a push only goes from the run's worktree ${scope.worktree}` };
    }
  }
  if (/\bgit\s+(?:\S+\s+)*(-C|--git-dir|--work-tree)\b|\bGIT_(DIR|WORK_TREE)=/.test(command)) {
    return { deny: true, reason: "points git at another repository" };
  }
  for (const match of command.matchAll(/deploy-service\.sh\b([^;|\n]*?)(?=&&|[;|\n]|$)/g)) {
    // Redirections (`2>&1`, `> /tmp/deploy.log`) are not arguments.
    const bare = match[1].replace(/\d*>>?&?\s*\S+|\d*<\s*\S+/g, " ");
    const args = bare.trim().split(/\s+/).filter(Boolean).map((a) => a.replace(/^['"]|['"]$/g, ""));
    if (args.length !== 1 || args[0] !== scope.service) {
      return { deny: true, reason: `deploy-service.sh may only redeploy ${scope.service}, with no options` };
    }
  }
  return { deny: false };
}

export function repairHookOutput(decision: RepairDecision): string | null {
  if (!decision.deny) return null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `pinboard repair run deny list: ${decision.reason}`,
    },
  });
}

// The scope travels in the hook command's own env (see pinboard-repair.ts's
// repairSettings), since the hook process gets nothing else from the run.
export function repairScopeFromEnv(env: NodeJS.ProcessEnv): RepairScope {
  return {
    hosts: (env.PINBOARD_REPAIR_HOSTS ?? "").split(",").filter(Boolean),
    service: env.PINBOARD_REPAIR_SERVICE ?? "pinboard",
    worktree: env.PINBOARD_REPAIR_WORKTREE || undefined,
    mainBranch: env.PINBOARD_REPAIR_MAIN || undefined,
  };
}

if (process.env.PINBOARD_REPAIR_GATE_RUN === "1") {
  let input = "";
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => (input += line));
  rl.on("close", () => {
    let output: string | null;
    try {
      const payload = JSON.parse(input) as { tool_name?: string; tool_input?: unknown; cwd?: unknown };
      const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
      output = repairHookOutput(evaluateRepair(payload.tool_name ?? "", payload.tool_input, repairScopeFromEnv(process.env), cwd));
    } catch {
      // Unlike the chat floor, nobody is watching this run: a payload this
      // can't read is refused rather than waved through.
      output = repairHookOutput({ deny: true, reason: "the hook could not read this tool call" });
    }
    if (output) process.stdout.write(`${output}\n`);
  });
}

if (process.env.CHAT_PERMISSION_GATE_RUN === "1") {
  let input = "";
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => (input += line));
  rl.on("close", () => {
    try {
      const payload = JSON.parse(input) as { tool_name?: string; tool_input?: unknown };
      const output = hookOutput(evaluate(payload.tool_name ?? "", payload.tool_input));
      if (output) process.stdout.write(`${output}\n`);
    } catch {
      // A payload this can't parse is not a reason to block the session -
      // stay silent and let the normal permission flow decide, same
      // fail-open-to-the-normal-path choice as a non-Bash tool.
    }
  });
}
