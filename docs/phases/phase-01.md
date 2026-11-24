# Phase 1 Report — Excel Add-in Prototype

Date: 2026-11-24
Scope: spec roadmap Phase 1 ("Excel Add-in prototype") — custom ribbon + AI Assistant
sidebar that reads the open workbook in place. No data is uploaded, modified, or sent
anywhere.

## What was built

`/excel-addin`

- `manifest.xml` — Office Add-in manifest v1.1, validated against Microsoft's acceptance
  service (see "Validation").
- `package.json` — build, dev, serve, typecheck, test, manifest:validate, sideload scripts.
- `tsconfig.json` — strict TypeScript against `@types/office-js` + `@types/node`.
- `esbuild.config.mjs` — bundles `src/taskpane/taskpane.ts` → `dist/taskpane.js` (IIFE).
- `serve.mjs` — HTTPS static server on `127.0.0.1:3000` using office-addin-dev-certs.
- `scripts/generate-icons.ps1` — generates `assets/icon-{16,32,80}.png` (no image tooling dependency).
- `src/shared/actions.ts` — single source of truth for the six ribbon actions (unit tested).
- `src/shared/workbookProbe.ts` — read-only `Excel.run` probe: workbook name, sheet list, used
  ranges, selection address/size, bounded selection preview. Never writes.
- `src/taskpane/taskpane.html` / `taskpane.css` / `taskpane.ts` — sidebar UI: current action,
  workbook facts, selection preview, worksheet list, action buttons, session log, local-first
  banner, disabled chat input (Phase 2).
- `test/actions.test.ts` (10 tests) — registry shape + `actionFromSearch` parsing/fallback.
- `test/manifest.test.ts` (12 tests) — manifest identity, 6 buttons, resid integrity,
  icon sizes, HTTPS-localhost-only security constraints, no credential material.

## Validation performed (all on this machine)

| Check | Command | Result |
|---|---|---|
| TypeScript strict typecheck | `npm run typecheck` | ✅ pass |
| esbuild bundle | `npm run build` | ✅ pass (dist/taskpane.js 9.1 kb) |
| Unit/contract tests | `npm test` | ✅ 22/22 pass |
| Official manifest schema | `npm run manifest:validate` | ✅ "The manifest is valid." |
| HTTPS dev server | `node serve.mjs` + curl | ✅ 200 for taskpane.html and icon-80.png |
| Sideload into Excel | `office-addin-debugging start manifest.xml desktop` | ✅ "Sideloading the Office Add-in... Started." Excel launched with the add-in workbook |
| Ribbon visual | screenshot `excel-sideload.png` | ⚠️ not machine-verifiable: this model cannot read images. User confirmation requested. |

Screenshot evidence path: `C:\Users\safa.dhaoui\AppData\Local\Temp\opencode\excel-sideload.png`
Excel process: `Excel add-in 1685172C-3491-4E17-B426-879B8780D7DA - Excel` (PID 11440).

## Honest limitations / open items

1. **Ribbon visual not verified by me.** The sideload command succeeded and Excel opened, but I cannot
   view the screenshot (image input unsupported by this model). The user must confirm the tab
   "AI Accounting Auditor" is visible. If it is absent, the most likely cause is the dev cert not
   trusted by Excel's WebView2 — re-run `office-addin-dev-certs` install and retry.
2. **Repeat-click behaviour.** Ribbon buttons are `ShowTaskpane` actions with distinct `TaskpaneId`
   values; clicking a *different* button swaps the pane and re-runs the action. Clicking the
   *same* button while its pane is already open may not re-fire. Mitigation: every action is also
   available as a button inside the sidebar, which always re-runs it. Documented, not a blocker.
3. **No Excel-side automated test.** Office.js runs only inside Excel; Phase 1 verification is
   schema + build + unit contracts + sideload success. End-to-end click behaviour is verified by
   the user.
4. **No output sheets yet** (AI_DASHBOARD / AI_AUDIT_RESULTS / AI_ANOMALIES / AI_AUDIT_HISTORY) —
   those land in Phase 4. Phase 1 is strictly read-only, which is also the security requirement.
5. **No local engine yet** — Phase 2. The chat input is disabled and audit actions log
   "deterministic rules not wired yet (Phase 3)" honestly; no findings are claimed.

## Phase gate

Phase 1 functional code: ✅
Phase 1 tests: ✅ 22/22
Phase 1 documentation: ✅ this report + architecture docs
Phase 1 errors reported honestly: ✅ (items 1–5 above)

**Phase 1 is complete pending one user confirmation (ribbon tab visible).**
Next phase (Phase 2: local FastAPI + Ollama) only starts after that confirmation AND after the
pending Cloudflare MCP OAuth completes (see below).

## Pending external action (Cloudflare)

Cloudflare MCP OAuth is in progress in a background shell (callback port 59078). It has expired
twice because the browser approval did not reach the local callback in time. Please open this URL
in any browser and click "Allow" promptly:

https://mcp.cloudflare.com/authorize?response_type=code&client_id=https%3A%2F%2Fopencode.ai%2Foauth%2Fopencode%2Fclient.json&code_challenge=WYa9LnbxuKtx04VFB-eUsBpZK2YqXyGdMxnvy1_vAbM&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A59078%2Fcallback&state=I2I0t98Feb7RK7YUIEwv4vjkX-kUjoH7zOnmyyCq060&scope=user%3Aread+account%3Aread+offline_access&resource=https%3A%2F%2Fmcp.cloudflare.com%2Fmcp

The CLI will finish on its own once the callback is received. If it expires again, re-run
`opencode mcp auth cloudflare` (or the opencode-cli.exe equivalent).
