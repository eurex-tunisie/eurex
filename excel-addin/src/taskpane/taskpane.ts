// AI Assistant sidebar (Phase 1).
// Responsibilities: show which ribbon action opened the pane, probe the OPEN
// workbook read-only through Office.js, and log what happened. Rule execution
// (Phase 3), local engine calls (Phase 2) and output sheets (Phase 4) hook in here.
import { RIBBON_ACTIONS, actionById, actionFromSearch, type ActionId } from "../shared/actions";
import { probeSupports, probeWorkbook, type WorkbookProbe } from "../shared/workbookProbe";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

function log(message: string, isError = false): void {
  const list = el<HTMLUListElement>("log");
  const li = document.createElement("li");
  if (isError) li.classList.add("err");
  const time = new Date().toLocaleTimeString();
  li.innerHTML = `<span class="t">${time}</span>${escapeHtml(message)}`;
  list.prepend(li);
  while (list.children.length > 60) list.removeChild(list.lastChild as Node);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c] as string);
}

function renderAction(action: ActionId): void {
  const meta = actionById(action);
  el("action-label").textContent = meta.label;
  el("action-desc").textContent = meta.description;
  for (const button of document.querySelectorAll<HTMLButtonElement>("#action-buttons button")) {
    button.classList.toggle("active", button.dataset.action === action);
  }
}

function setStatus(text: string, kind: "ok" | "error" | "pending" = "pending"): void {
  const dd = el<HTMLElement>("workbook-status");
  dd.textContent = text;
  dd.className = kind === "pending" ? "" : kind;
}

function renderProbe(probe: WorkbookProbe, action: ActionId): void {
  const dl = el<HTMLDListElement>("workbook-facts");
  const rows: Array<[string, string]> = [
    ["Workbook", probe.workbookName],
    ["Worksheets", String(probe.sheetCount)],
    ["Active sheet", probe.activeSheetName],
    ["Selection", `${probe.selectionAddress} (${probe.selectionRows} × ${probe.selectionColumns})`],
    ["Captured", new Date(probe.capturedAt).toLocaleString()],
  ];
  // Rebuild every fact except the status entry (first pair) so re-probes don't duplicate.
  while (dl.children.length > 2) dl.removeChild(dl.lastChild as Node);
  for (const [term, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = term;
    const dd = document.createElement("dd");
    dd.textContent = value;
    dl.append(dt, dd);
  }
  setStatus("read successfully (no data modified)", "ok");

  const preview = el<HTMLElement>("selection-preview");
  const table = el<HTMLTableElement>("preview-table");
  table.innerHTML = "";
  if (probe.selectionPreview.length > 0) {
    preview.hidden = false;
    for (const row of probe.selectionPreview) {
      const tr = document.createElement("tr");
      for (const cell of row) {
        const td = document.createElement("td");
        td.textContent = cell === null || cell === undefined ? "" : String(cell);
        tr.appendChild(td);
      }
      table.appendChild(tr);
    }
  } else {
    preview.hidden = true;
  }

  const listWrap = el<HTMLElement>("sheet-list");
  const list = el<HTMLUListElement>("sheets");
  if (action === "audit-workbook" || action === "assistant") {
    listWrap.hidden = false;
    list.innerHTML = "";
    for (const sheet of probe.sheets) {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = sheet.name;
      const addr = document.createElement("span");
      addr.className = "addr";
      addr.textContent = sheet.usedAddress
        ? `${sheet.usedAddress} · ${sheet.rows}×${sheet.columns}`
        : "(empty)";
      li.append(name, addr);
      list.appendChild(li);
    }
  } else {
    listWrap.hidden = true;
  }
}

async function runAction(action: ActionId): Promise<void> {
  renderAction(action);
  const meta = actionById(action);

  if (!probeSupports(action)) {
    setStatus(
      action === "report"
        ? "Report generation is not implemented yet (Phase 4)."
        : "Provider settings are not implemented yet (Phase 7).",
      "pending",
    );
    log(`${meta.label}: acknowledged, module ships in a later phase (no-op by design).`);
    return;
  }

  setStatus("probing workbook (read-only)…", "pending");
  log(`${meta.label}: started (scope=${meta.scope})`);
  try {
    const probe = await probeWorkbook(action);
    renderProbe(probe, action);
    log(
      `Read ${probe.sheetCount} sheet(s); selection ${probe.selectionAddress}. ` +
        `Deterministic rules are not wired yet (Phase 3) - no findings are claimed.`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(message, "error");
    log(`${meta.label} failed: ${message}`, true);
  }
}

function renderActionButtons(): void {
  const wrap = el<HTMLElement>("action-buttons");
  wrap.innerHTML = "";
  for (const meta of RIBBON_ACTIONS) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.action = meta.id;
    button.textContent = meta.label;
    button.addEventListener("click", () => void runAction(meta.id));
    wrap.appendChild(button);
  }
}

Office.onReady((info) => {
  const badge = el<HTMLElement>("host-badge");
  if (info.host !== Office.HostType.Excel) {
    badge.textContent = "Excel required";
    setStatus(`Unsupported host: ${info.host}`, "error");
    log("Add-in must run inside Excel desktop.", true);
    return;
  }
  badge.textContent = "Excel · ready";
  renderActionButtons();
  log("Sidebar ready (Phase 1, read-only).");
  void runAction(actionFromSearch(window.location.search));
});
