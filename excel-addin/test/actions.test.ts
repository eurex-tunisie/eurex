import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTION_IDS, RIBBON_ACTIONS, actionById, actionFromSearch, isActionId } from "../src/shared/actions";

describe("ribbon action registry", () => {
  it("exposes exactly the six actions required by the specification", () => {
    expect([...ACTION_IDS].sort()).toEqual(
      ["assistant", "audit-sheet", "audit-workbook", "analyze-selection", "report", "settings"].sort(),
    );
  });

  it("has a metadata entry for every action id and no extras", () => {
    expect(RIBBON_ACTIONS.map((a) => a.id).sort()).toEqual([...ACTION_IDS].sort());
  });

  it("gives every action a label and description", () => {
    for (const action of RIBBON_ACTIONS) {
      expect(action.label.length).toBeGreaterThan(0);
      expect(action.description.length).toBeGreaterThan(0);
    }
  });

  it("resolves actions by id", () => {
    expect(actionById("audit-sheet").scope).toBe("sheet");
    expect(actionById("audit-workbook").scope).toBe("workbook");
    expect(actionById("analyze-selection").scope).toBe("selection");
  });
});

describe("actionFromSearch", () => {
  it("parses the task pane query string", () => {
    expect(actionFromSearch("?action=audit-sheet")).toBe("audit-sheet");
    expect(actionFromSearch("action=audit-workbook")).toBe("audit-workbook");
    expect(actionFromSearch("?foo=1&action=report")).toBe("report");
  });

  it("falls back to the sidebar for unknown or missing actions (no unintended audit run)", () => {
    expect(actionFromSearch("?action=drop-tables")).toBe("assistant");
    expect(actionFromSearch("")).toBe("assistant");
    expect(actionFromSearch("?action=")).toBe("assistant");
    expect(actionFromSearch("?action=AUDIT-SHEET")).toBe("assistant");
  });

  it("narrows strings with isActionId", () => {
    expect(isActionId("settings")).toBe(true);
    expect(isActionId("nope")).toBe(false);
  });
});

describe("manifest ↔ action registry contract", () => {
  const manifest = readFileSync(join(__dirname, "..", "manifest.xml"), "utf8");

  it("declares one ShowTaskpane action URL per registry action", () => {
    for (const id of ACTION_IDS) {
      expect(manifest, `manifest must contain taskpane URL for "${id}"`).toContain(
        `taskpane.html?action=${id}`,
      );
    }
  });

  it("does not reference any action id missing from the registry", () => {
    const found = [...manifest.matchAll(/taskpane\.html\?action=([a-z-]+)/g)].map((m) => m[1]);
    expect(found.length).toBe(ACTION_IDS.length);
    for (const id of found) expect(isActionId(id), `unexpected action in manifest: ${id}`).toBe(true);
  });
});
