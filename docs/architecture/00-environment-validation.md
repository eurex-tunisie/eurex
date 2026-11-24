# 00 — Environment Validation (Phase 0)

Validation date: 2026-11-24
Machine: Windows 11 (win32), user profile `C:\Users\safa.dhaoui`
Method: every row below was produced by an actual command executed on this PC. No row is assumed.

## Result summary

| # | Requirement | Evidence command | Result |
|---|-------------|------------------|--------|
| 1 | Microsoft Excel (desktop) | `Test-Path ...\root\Office16\EXCEL.EXE` | ✅ `C:\Program Files\Microsoft Office\root\Office16\EXCEL.EXE` |
| 2 | Office Web Add-in runtime | `%LOCALAPPDATA%\Microsoft\Office\16.0\Wef` contains `webview2\` + `Resources\` | ✅ Present, add-in runtime previously executed (WebView2 profile on disk) |
| 3 | Node.js (add-in build) | `node --version` | ✅ `v24.21.0` |
| 4 | npm | `npm.cmd --version` | ✅ `11.19.0` |
| 5 | Ollama local runtime | `ollama --version` + `GET 127.0.0.1:11434/api/version` | ✅ `0.40.17`, listening on localhost |
| 6 | Ollama model | `ollama list` | ✅ `qwen2.5:7b` (4.7 GB) |
| 7 | Cloudflare Wrangler | `npx wrangler whoami` | ✅ `4.167.0`, authenticated (OAuth), scopes include `workers`, `pages`, `ai` |
| 8 | Python runtime | `python --version` | ❌→✅ was **missing** (Microsoft Store stub only); **installed via winget**: Python 3.13.17 (`Python.Python.3.13`, hash-verified by winget) |
| 9 | winget (installer phase) | `winget --version` | ✅ `v1.30.310` |
| 10 | Screenshot/GUI verification | `System.Drawing.CopyFromScreen` | ✅ Desktop capturable (3840x1083) — Excel UI can be verified visually |

## Constraints discovered (must be respected by the build)

1. **PowerShell execution policy** blocks `npm.ps1` / `npx.ps1`.
   → All npm invocations must use `npm.cmd` / `npx.cmd`. Scripts in `package.json` are unaffected (they are run through `cmd` by npm itself).
2. **No Python was pre-installed.** Phase 2 (FastAPI) now unblocked by Python 3.13.17.
3. **Ollama is bound to localhost** and running with `qwen2.5:7b` — usable today for LOCAL mode, no download needed.
4. **Wrangler is authenticated but to an account that will be replaced.**
   Account at validation time: `ezzinesalim21@gmail.com` / ID `7923ab56e04f76467ba94aa508a8f018`.
   ⚠️ The client confirmed the Cloudflare account will be swapped later. Therefore:
   - No account ID, zone, or hostname may be hardcoded before Phase 5.
   - Re-run `wrangler login` (and re-run the MCP OAuth) after the swap; re-run Phase 5 deploy steps afterwards.
5. **Web search API unavailable** in this session (HTTP 402) — design decisions must be verified by building/testing, not by documentation lookup.
6. **Existing repo content**: an unrelated `eurex/` project, root `.env`, `.wrangler/`.
   These are user work: never modified, never committed, never deleted.
   Root `.gitignore` added (node_modules, .env, .wrangler, dist, venv).

## Excel add-in development feasibility

- Sideloading target: `%LOCALAPPDATA%\Microsoft\Office\16.0\Wef\` (correct for Office 16 desktop).
- HTTPS: `office-addin-dev-certs` will install a trusted localhost certificate (Excel requires HTTPS for add-in URLs).
- Ribbon verification: screenshot capability confirmed → ribbon tab presence can be proven visually.

## Environment validation verdict

**PASS** — all Phase 1 prerequisites present; Phase 2 prerequisites now present after the winget install.
Open item tracked for Phase 5: Cloudflare account swap (see constraint 4).

## Post-Phase-1 update (Cloudflare account swap)

- Cloudflare MCP (OAuth) is now on **Salim.ezzine@eurextunisie.com** / account
  55d1321d8e45ed7bac839ba15d417fdd (verified via MCP ccounts_list, success=true).
- Wrangler CLI is still on the **old** account (ezzinesalim21@gmail.com / ID
  7923ab56e04f76467ba94aa508a8f018). Run wrangler login to align it before Phase 5.
- No account ID, zone or hostname is hardcoded anywhere in the Phase 1 code; this remains
  a Phase 5 concern.
