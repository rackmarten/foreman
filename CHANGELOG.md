# Changelog

All notable changes to `foreman` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Each `v*` tag
publishes the container image `ghcr.io/rackmarten/foreman` at that version.

## [Unreleased]

### Added
- `work budget today [--session=] [--cwd=] [--json] [--hook]` prints
  pinboard's budget line for a session, and `work budget ack <project
  slug|id>` acknowledges a project's spent daily share for the day.
  `--hook` prints the Claude Code `SessionStart`/`UserPromptSubmit` hook
  JSON, nothing when pinboard is unreachable or slow, and always exits 0
  within 3s.

### Changed
- The compose file has the pipeline wait 120 minutes for a PR's CI instead of
  30, so a run queued behind others on one runner is not handed back as
  failed. `FOREMAN_CI_TIMEOUT_MINUTES` in `.env` still overrides it.
- A green PR with a drizzle migration only waits for a human when the
  migration deletes data (drops a table, column or schema, `TRUNCATE`,
  `DELETE FROM`) or cannot be read in full, such as an edited or renamed one.
  Migrations that only add or relax something merge and deploy on their own.
- A plan refusal's `waitUntil` is reported as "waiting until" in `work
  task run`, `work plan status` and the dispatch log, since pinboard now
  also hands one back for its daily budget and agent pace, not only for a
  spent session window.
- Every call to pinboard sends `x-pinboard-actor`, so pinboard's usage
  tracking can tell callers apart: the agent a `work` command runs for
  (`WORK_ACTOR_TYPE`/`WORK_ACTOR_NAME`), an agent inside a Claude Code
  session, or the person running it, and `foreman:<service>` for the
  dispatcher, chat, pipeline and releases services. A write without an
  actor of its own is now attributed to that caller in pinboard's journal
  instead of `system/api`.
- Agent runs and chat turns opt out of Claude Code telemetry
  (`CLAUDE_CODE_ENABLE_TELEMETRY=0`, in both the spawn env and the
  `--settings`/SDK settings, which outrank the run user's `settings.json`).
  Their spend is reported through handoffs and chat usage, so an
  OpenTelemetry env in a mirrored `settings.json` no longer counts it a
  second time as interactive use.
- A run that ends with a result and no PR (a no-commit session accepted for
  review, an LLM gateway answer) moves to `review` through
  `POST /tasks/:id/pipeline` instead of a status PATCH, since pinboard no
  longer lets a PATCH set a system status. Against a pinboard that predates
  that move it falls back to the PATCH. `work task update` help says which
  statuses `--status` takes.
- Runs on pinboard's new task statuses: a claimed task is `in_progress`
  (was `executing`), a green PR held for a human goes to `review` with a
  `reviewReason` (`migration`, `no_auto_deploy` or `production`) instead of
  `awaiting_review`, and a healthy deploy or a merge with nothing to deploy
  closes the task as `done` for every executor mode instead of going to
  `review`. Once a session has ended, a task that is still `in_progress`
  (a step threw, or nothing moved it) is parked in `rework` with a comment,
  since a handoff no longer changes the status. Works against a pinboard from
  before the change too: the old status names are still read, and a refused
  no-deploy `done` falls back to `review`. `work task handoff` says the
  status is unchanged, and `work task list` help lists the statuses.
- Task runs and chat default to `high` reasoning effort instead of `medium`
  when neither the task, its project nor `CLAUDE_EFFORT` sets one.
- `scripts/sync-claude-rules.sh` writes the containers' `CLAUDE.md` as a stub
  importing `global.md` and `machines/foreman-runner.md` from the
  workspace's `<org>/claude-config` clone by its container path (found under
  `FOREMAN_WORKSPACE_DIR` on the host, fast-forwarded non-interactively on
  each run), so runs get the unattended rules instead of a copy of the
  operator's interactive `CLAUDE.md`. Without the clone it falls back to the
  old mirror and warns.

### Added
- Small tasks run on Sonnet: with no routing rule matching, a task with
  `estimatedEffort` at or below `SONNET_MAX_EFFORT` (default 3) and none of
  the labels `architecture`, `security`, `design` or `opus` runs on its
  license's Sonnet agent when one is enabled. A retry after a failed
  attempt, a pipeline handback and a task back from rework run on the
  usual (Opus) runner instead. The attempt-start comment says why.
- Handoffs record the model the run used, and `work usage models
  [--since=]` prints runs, cost and the share of tasks sent back to rework
  per model (needs a pinboard with `GET /usage/models`).
- When pinboard has been down for 10 minutes, the watchdog starts one
  bounded Claude Code repair run: a worktree of pinboard's workspace clone,
  the first enabled license from the last license list the dispatcher saw,
  and a fixed prompt with the deploy declaration, the last commit on main
  and the last health-check output. It may read logs, restart, redeploy or
  revert the last commit and push; a deny hook refuses volume and data
  directory access, down-migrations, deletes, force pushes and any other
  host or service. One run per outage, at most 2 a day, $5 and 30 minutes
  each. ntfy reports its start and end, and once pinboard answers again the
  run is filed as a `Repair run: <outcome>` task in review.
  `PINBOARD_REPAIR=off` turns repair runs off.
- `work now [--json]` lists every active story by project, waiting-on-a-human
  first: progress, interactive cost, running children, what waits on a human
  (review, open ask, human task), the next child and the latest interactive
  sessions, then the sessions that can be archived (every story done or
  rejected), in a compact listing that fits a phone-width terminal. `--json`
  prints pinboard's response as-is. Needs a pinboard with `GET /api/now`.
- `work journal reworks [--since=<Nd|ISO date>] [--until=] [--project=]`
  lists every move into rework in the window (default the past 7 days) with
  who moved it, the journal reason or the comment posted with it, the
  handoff's problems before it and the task's latest handoff. Agent runs may
  call it (read-only). Needs a pinboard whose `GET /events` takes
  `since`/`until`/`to`.
- Task runs use the task's reasoning effort: pinboard's
  `effectiveReasoningEffort` (the task's own, else its project's default),
  else `CLAUDE_EFFORT`, else `medium`. An unknown value logs a warning and
  falls back instead of failing the run. The attempt's start comment now
  records the model and effort.
- `work task create|update --reasoning=medium|high|none` sets or clears a
  task's reasoning effort, and the task listing shows `reasoning:<value>`.
- Task clones of a Git LFS repo install the LFS hooks and pull the LFS files
  from GitHub, so the checkout has real files and pushing a branch uploads
  new LFS objects.
- `work playtest --project=<slug> [--push] [--dry-run]`: run inside a clone
  of a project's repo, it creates `playtest/<yyyymmdd>-<n>` from
  `origin/<default>` and merges the open PR of every task in review
  (`--no-ff`, stack leaves only, a conflicting merge is aborted and
  skipped), then prints each task with its PR and latest handoff checklist.
  Refuses a dirty worktree; the branch stays local unless `--push`.
- Handoffs carry an optional `checklist`: one short, testable line per thing
  a human has to check by hand, with nothing the automated tests already
  prove. Agent runs fill it in through the handoff schema and it is sent to
  pinboard with the handoff; `work task handoff --checklist=<item>`
  (repeatable) sets it from an interactive session.
- README documents foreman's own SSH key (`state/home/.ssh/foreman_ed25519`)
  and its fingerprint, installed next to the operator's key on every service
  container so its access can be revoked separately.
- Pinboard watchdog in the dispatch process: probes pinboard's `/health` and
  `/api/plan` every 30s, pushes an ntfy alert after 10 minutes of continuous
  failure and again on recovery, and tracks repair-run bounds (one per
  outage, two per rolling 24h) in a state file that survives restarts. The
  repair hook is a no-op for now and only logs `repair would start`.
- The pipeline retries a post-merge deploy that failed on Docker Hub's pull
  rate limit instead of handing the task back to an agent: it stays in
  `deploying` and is retried after 30, 60 and 120 minutes, with a comment per
  retry saying when the next attempt is. The retry state is read back from
  those comments, so it survives a restart. A fourth rate-limited failure
  falls back to the usual `deploy_failed` handback.
- `FOREMAN_CI_TIMEOUT_MINUTES` sets how long the pipeline waits for a PR's
  CI run.
- Stacked branches: a task whose pinboard payload has `stackOn` cuts its
  branch from the parent task's open PR branch, rebases onto that branch
  before pushing, and opens its PR against it with a "Stacked on" note. The
  PR row sent to pinboard records `baseBranch`, `stackedOnTaskId` and
  `stackedOnSha`. See "Stacked branches" in the README.
- Stacked PRs are restacked as their parents change: after the pipeline
  merges a parent, its children are retargeted to the default branch and
  rebased onto it with only their own commits; when a parent's branch gets a
  new head, the next PR sync rebases its children onto it, chains in order.
  A conflicting restack leaves the remote branch alone and moves the child to
  `rework` with a comment naming the parent commit.
- The pipeline never merges a PR whose base is not the default branch.

### Changed
- `CLAUDE_EFFORT` is validated: only `medium` and `high` are accepted, any
  other value warns and falls back to `medium`.
- Task branches no longer carry the task id when a task touches a public
  repo: they are named after the task title (`add-player-launcher`, with
  `-2`, `-3`, ... if origin already has that name), and `<id>-<slug>` for
  private-only tasks, instead of `task-<id>`. The name is decided on the first
  attempt and read back from the task's PRs or clone afterwards, so later
  attempts and repair handbacks keep it. Branches already pushed keep their
  old names.
- The pre-push leak gate also scans the branch name when a push creates the
  branch on a public repo; a hit blocks the push like any other.
- The pipeline's CI wait defaults to 30 minutes (was 10), so a cold build on
  a slow runner is no longer read as a CI failure.

### Fixed
- The CI stage checks only a task's PRs that are still open. A task sent
  back for a fix after some of its PRs merged no longer parks in `rework`
  with "could not read the head of <branch>" for a merged PR whose branch
  was deleted on merge; once every open PR is green it moves on as usual.
  The merge stage likewise skips a PR that was closed without merging.
- `work` exits quietly (exit code 0) when the reader of its stdout closes
  early, as in `work task show <id> | head -1`, instead of crashing with an
  unhandled `write EPIPE` stack trace.
- A session-limit reset time printed without minutes (`resets 7pm (UTC)`,
  also `7 pm`) is read as that time instead of falling back to a 5h wait.
  A reset in a zone other than UTC still takes the 5h fallback.
- `work task complete` no longer needs a forced close right after a PR was
  merged outside foreman (`gh pr merge`) while pinboard still lists it open.
  It asks GitHub about each PR row still open, records a merge or close
  GitHub already has (printing a note per synced PR), then completes. A PR
  GitHub still has open keeps pinboard's refusal; when `gh` is missing or
  fails, the refusal says why.
- A retained workdir that could not be rebased onto main was deleted with
  any commits never pushed in it. Before the runner drops a workdir (rebase
  failure, a crashed attempt's leftover clone, a timeout or forced stop), it
  now pushes those commits to a `<task branch>-backup-<timestamp>` branch, or
  keeps a bundle under `<WORK_TASK_ROOT>/.backups/` if the push fails, and
  the task comment, which the next attempt reads, says where they are.
- The image installs `git-lfs` and registers its filters system-wide, so
  task clones of a repo that uses Git LFS check out the real files and can
  push (its pre-push hook needs `git-lfs`).
- The CI wait no longer reads "no run found" as green when the repo has CI.
  A PR that conflicts with its base (which gets no `pull_request` run) is
  rebased onto its base automatically and otherwise handed back as a merge
  conflict naming the conflicting files; an `UNKNOWN` mergeable state waits;
  a head commit with push or pull_request workflows waits for its run and
  parks after the CI timeout instead of proceeding. Only a repo without
  workflow files keeps the 60-second grace-then-proceed path.
- Dispatch skipped a queued task silently when no enabled seat had an
  eligible agent for it (for example, the only agent's executor was not
  `cli`), leaving it in `queued` forever. It now logs
  `dispatch: task <id> has no eligible agent (...)` once per task per process,
  naming what the task needs. Tasks owned by another seat are still skipped
  quietly.

## [0.1.0] - 2026-10-13

### Added
- First public release. foreman is the agent runner behind pinboard: a
  TypeScript `work` CLI whose `dispatch`, `chat` and `pipeline` loops run as
  Docker Compose services. It picks up queued pinboard tasks, runs Claude Code
  in a fresh per-task clone (plus any related repos) under a permission gate
  and per-seat credentials, pushes a branch and opens a pull request, then
  waits for CI, merges, deploys and health-checks when the project allows it,
  handing failures back to an agent with the evidence. Planning chats,
  agent questions to the operator, budget gating, a leak gate for repos in
  public orgs and an optional LLM gateway executor for non-code tasks round it
  out. `.env` with a Claude credential and a GitHub token is enough to start;
  every other integration logs whether it is on.

[Unreleased]: https://github.com/rackmarten/foreman/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/rackmarten/foreman/releases/tag/v0.1.0
