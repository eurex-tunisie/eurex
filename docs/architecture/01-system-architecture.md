# 01 — System Architecture (spec sections A → J)

## 1. Topology (spec A)

```
 Per Windows PC (accounting firm)                Shared Cloud (no accounting data server)
 ┌──────────────────────────────────┐            ┌───────────────────────────────────────┐
 │ Microsoft Excel (desktop)        │            │ Cloudflare Pages                      │
 │  └─ AI Accounting Auditor Add-in │  HTTPS     │   hosts the add-in frontend (static)  │
 │      (Office.js + TypeScript)    │◄──────────►│   manifest.xml + dist/*               │
 │                                  │  (cloud    ├───────────────────────────────────────┤
 │ 127.0.0.1:8765  Local FastAPI    │   mode     │ Cloudflare Worker (backend)           │
 │  ├─ secure local auth (token)    │   only,    │  ├─ Workers AI inference              │
 │  ├─ strict CORS + validation     │   explicit │  ├─ request validation + rate limit   │
 │  ├─ audit engine (SQLite)        │   consent) │  ├─ server-side secrets               │
 │  └─ Ollama client ──► Ollama     │            │  └─ usage monitoring                  │
 │       (127.0.0.1:11434, local)   │            ├───────────────────────────────────────┤
 └──────────────────────────────────┘            │ Cloudflare AI Gateway                │
                                                 │   routing / logging / rate limiting  │
                                                 └───────────────────────────────────────┘
```

Two independent trust zones:

- **Local zone** (default): Excel ⇄ FastAPI ⇄ Ollama. Workbook data never leaves the PC.
- **Cloud zone** (opt-in): Excel ⇄ Cloudflare Worker ⇄ Workers AI, always behind AI Gateway,
  only after explicit user consent (spec E/H).

## 2. Frontend: Excel Add-in (spec B) — `/excel-addin`

- Office.js + TypeScript, built with esbuild, tested with Vitest.
- Custom Ribbon tab `AI Accounting Auditor` with: AI Assistant (sidebar), Audit Current Sheet,
  Audit Entire Workbook, Analyze Selected Cells, Generate Audit Report, AI Provider Settings.
- Reads the **currently open workbook in place** via `Excel.run` — never an upload/import flow.
- Talks to:
  - `https://127.0.0.1:8765/...` (local FastAPI, Phase 2+)
  - `https://<worker>/...` (Cloudflare, Phase 5+, only with consent)

## 3. Local AI service (spec C) — `/local-engine`

FastAPI bound to `127.0.0.1` only (never `0.0.0.0`):

- Token auth (random token minted at install, stored with user-only ACL), CORS allow-list
  (`https://localhost:<port>` dev origins only), Pydantic request validation.
- Ollama connectivity check + model selection, **streaming** responses (SSE), health endpoints,
  structured error handling.
- SQLite audit log + audit history (spec H: local logs, configurable retention).

## 4. Cloudflare backend (spec D) — `/cloudflare-worker`

- Worker with `wrangler.jsonc`, secrets via `wrangler secret put` (never in frontend code).
- Endpoints: `/ai/complete`, `/health`, `/usage`.
- Workers AI `env.AI.run(...)`, rate limiting (per-IP token bucket), request validation,
  usage counters. Frontend only ever sees the Worker's public URL.

## 5. Hybrid AI router (spec E) — `/ai-router`

Modes: `LOCAL` (default) | `CLOUD` | `HYBRID` (configurable policy).

Routing policy invariants (hard rules, enforced in code + tests):

1. Sensitive/accounting payloads → **local only**; no automatic cloud fallback.
2. Cloud send requires explicit, per-request consent + a preview of the exact payload.
3. Optional anonymization pass runs **before** transmission (names/IDs replaced, amounts kept).
4. Consent decisions are logged locally (who/what/when/how much).

## 6. Accounting audit engine (spec F) — `/accounting-rules`

- Deterministic rules over: trial balance, general ledger, journals, purchases, sales, VAT,
  suppliers, customers, fixed assets, duplicates, unusual transactions, debit/credit imbalance.
- Output = `Finding{rule_id, severity, evidence[], cells[]}` — every finding cites real cells.
- AI layer only **explains** findings produced by the engine; prompt forbids inventing anomalies.
- The engine is **read-only**: it never writes to source accounting ranges.

## 7. Excel output (spec G)

- Sheets created by the add-in: `AI_DASHBOARD`, `AI_AUDIT_RESULTS`, `AI_ANOMALIES`,
  `AI_AUDIT_HISTORY` (add-in-owned; source sheets untouched).
- Suspicious cells are *highlighted* (fill format only) — values never overwritten.
- Reports: `.xlsx` (SheetJS-style export) and `.pdf` (Phase 4).

## 8. Security (spec H)

- Local-first; explicit cloud consent; data minimization (only previewed fields transmitted).
- Secrets: Worker secrets server-side; local service token ACL'd to the user; **no** Cloudflare
  token in Office.js. Retention configurable for logs/history. Ollama bound to localhost.

## 9. Project layout (spec I) and phases (spec J)

```
/excel-addin        Office.js + TS add-in (Ribbon, sidebar, output sheets)
/local-engine       FastAPI service on 127.0.0.1 (auth, validation, streaming, SQLite)
/accounting-rules   Deterministic audit rule library + fixtures
/ai-router          LOCAL / CLOUD / HYBRID routing policy + consent/anonymization
/cloudflare-worker  Worker + Workers AI + AI Gateway + rate limiting
/tests              Cross-component integration tests (contract + consent tests)
/installer          Per-PC installer scripts (sideload add-in, venv, services, Ollama check)
/docs               Architecture, phase reports (honest pass/fail), operator guide
```

Phase gate rule: a phase is only "done" when its code, its automated tests, and its
documentation all exist and the tests actually pass on this machine. Failures are reported
as failures (spec J).
