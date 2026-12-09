// `work budget today --hook`: the JSON a Claude Code SessionStart or
// UserPromptSubmit hook prints. Pure, so it is unit-tested without pinboard.

import type { BudgetToday } from "./pinboard.js";

// A hook must never hold a session up: pinboard gets this long, counted from
// the process start (the hook has 3s, and starting node is part of it).
export const HOOK_TIMEOUT_MS = 2_500;

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export function isHookEvent(value: unknown): value is HookEvent {
  return (HOOK_EVENTS as readonly unknown[]).includes(value);
}

// `systemMessage` is shown to the operator, `additionalContext` goes to the model.
export function hookOutput(budget: BudgetToday, event: HookEvent = "SessionStart"): string {
  return JSON.stringify({
    systemMessage: budget.line,
    hookSpecificOutput: { hookEventName: event, additionalContext: budget.line },
  });
}
