// Ribbon action registry - pure module (unit tested, no Office.js import).
// The manifest's task pane URLs (?action=<id>) and the task pane's buttons both
// reference this single source of truth, so the two can never drift apart.

export const ACTION_IDS = [
  "assistant",
  "audit-sheet",
  "audit-workbook",
  "analyze-selection",
  "report",
  "settings",
] as const;

export type ActionId = (typeof ACTION_IDS)[number];

export interface RibbonAction {
  readonly id: ActionId;
  readonly label: string;
  /** What data the action targets in the open workbook. */
  readonly scope: "workbook" | "sheet" | "selection" | "meta";
  readonly description: string;
}

export const RIBBON_ACTIONS: readonly RibbonAction[] = [
  {
    id: "assistant",
    label: "AI Assistant",
    scope: "meta",
    description: "Open the AI Assistant sidebar for the current workbook.",
  },
  {
    id: "audit-sheet",
    label: "Audit Current Sheet",
    scope: "sheet",
    description: "Run the deterministic audit rules on the active worksheet.",
  },
  {
    id: "audit-workbook",
    label: "Audit Entire Workbook",
    scope: "workbook",
    description: "Run the deterministic audit rules on every worksheet.",
  },
  {
    id: "analyze-selection",
    label: "Analyze Selected Cells",
    scope: "selection",
    description: "Analyze only the current selection.",
  },
  {
    id: "report",
    label: "Generate Audit Report",
    scope: "meta",
    description: "Generate Excel and PDF audit reports from the last run.",
  },
  {
    id: "settings",
    label: "AI Provider Settings",
    scope: "meta",
    description: "Choose LOCAL / CLOUD / HYBRID routing and cloud consent options.",
  },
];

export function isActionId(value: string): value is ActionId {
  return (ACTION_IDS as readonly string[]).includes(value);
}

export function actionById(id: ActionId): RibbonAction {
  const found = RIBBON_ACTIONS.find((a) => a.id === id);
  if (!found) throw new Error(`unknown action id: ${id}`);
  return found;
}

/**
 * Extract the action from a task pane query string (e.g. "?action=audit-sheet").
 * Unknown or missing values fall back to "assistant" (the sidebar itself) so a
 * stale/bookmarked URL can never trigger an unintended audit run.
 */
export function actionFromSearch(search: string): ActionId {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const raw = params.get("action") ?? "";
  return isActionId(raw) ? raw : "assistant";
}
