// Read-only workbook access (Excel.run). Phase 1 contract: this module NEVER
// writes to the workbook - no values, no formats, no sheets. Highlighting and
// output sheets arrive in Phase 4, and the engine remains read-only on source data.
import type { ActionId } from "./actions";

export interface SheetSummary {
  name: string;
  usedAddress: string | null;
  rows: number;
  columns: number;
}

export interface WorkbookProbe {
  workbookName: string;
  sheetCount: number;
  activeSheetName: string;
  sheets: SheetSummary[];
  selectionAddress: string;
  selectionRows: number;
  selectionColumns: number;
  /** Bounded preview of the selection (values), for display only. */
  selectionPreview: unknown[][];
  capturedAt: string;
}

/** Hard caps so a huge workbook can never freeze the task pane. */
export const LIMITS = {
  maxSheets: 100,
  previewRows: 25,
  previewColumns: 10,
} as const;

export function probeSupports(action: ActionId): boolean {
  return action !== "report" && action !== "settings";
}

export async function probeWorkbook(action: ActionId): Promise<WorkbookProbe> {
  if (!probeSupports(action)) {
    throw new Error(`probe not applicable to action "${action}"`);
  }
  if (typeof Excel === "undefined") {
    throw new Error("Excel API unavailable (add-in not running inside Excel)");
  }

  return Excel.run(async (context) => {
    const workbook = context.workbook;
    workbook.load("name");

    const collection = workbook.worksheets;
    collection.load("items");
    await context.sync();

    const allSheets = collection.items.slice(0, LIMITS.maxSheets);
    const usedRanges = allSheets.map((s) => s.getUsedRangeOrNullObject());
    for (const ur of usedRanges) {
      ur.load(["address", "rowCount", "columnCount"]);
    }

    const active = workbook.worksheets.getActiveWorksheet();
    active.load("name");

    const selection = workbook.getSelectedRange();
    selection.load(["address", "rowCount", "columnCount"]);

    await context.sync();

    const sheets: SheetSummary[] = allSheets.map((sheet, i) => {
      const ur = usedRanges[i];
      return {
        name: sheet.name,
        usedAddress: ur.isNullObject ? null : ur.address,
        rows: ur.isNullObject ? 0 : ur.rowCount,
        columns: ur.isNullObject ? 0 : ur.columnCount,
      };
    });

    const totalSelected = selection.rowCount * selection.columnCount;
    let selectionPreview: unknown[][] = [];
    if (totalSelected > 0) {
      const preview = selection.getResizedRange(
        Math.min(selection.rowCount, LIMITS.previewRows),
        Math.min(selection.columnCount, LIMITS.previewColumns),
      );
      preview.load("values");
      await context.sync();
      selectionPreview = preview.values;
    }

    return {
      workbookName: workbook.name,
      sheetCount: collection.items.length,
      activeSheetName: active.name,
      sheets,
      selectionAddress: selection.address,
      selectionRows: selection.rowCount,
      selectionColumns: selection.columnCount,
      selectionPreview,
      capturedAt: new Date().toISOString(),
    };
  });
}
