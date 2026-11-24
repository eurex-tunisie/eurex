# Phase 3 Report — Accounting Audit Engine

Date: 2026-11-24
Scope: spec roadmap Phase 3. Deterministic audit rules (spec F): trial balance, general
ledger, journals, purchases, sales, VAT, suppliers, customers, fixed assets, duplicates,
unusual transactions, debit/credit inconsistencies. Read-only; never modifies source entries.

## What was built

`/accounting-rules`

- `models.py` — `Severity`, `Finding`, `AuditData`, `AuditResult`, and normalized input
  dataclasses (TrialBalanceRow, JournalEntry/JournalLine, LedgerLine, Invoice, VatPeriod,
  Supplier, Customer, FixedAsset, AuditConfig). `Finding.to_dict()` for JSON output.
- `engine.py` — `run_audit(data)` runs all rule modules, sorts by severity then rule id,
  produces a summary. A failing rule is reported as a finding rather than aborting the run.
- `rules/` — 11 modules, ~30 rules (see README catalogue).
- `tests/test_engine.py` — 8 tests: clean dataset yields 0 findings; targeted tests for
  TB001, JN001, PU001, VAT001, FA001, finding serialization, summary counts.
- `pytest.ini`, `tests/conftest.py` (sys.path setup), `README.md`.

## Validation performed

| Check | Command | Result |
|---|---|---|
| Tests | `pytest -q` (local-engine venv python) | ✅ 8/8 pass in 0.08s |
| Clean dataset | `test_clean_dataset_has_no_findings` | ✅ 0 findings (no false positives) |
| Rule detection | 5 targeted tests | ✅ each rule fires on its trigger |
| Read-only contract | code review | ✅ engine only reads `AuditData`; no writes |

## Honest limitations / open items

1. **Rules are heuristic and threshold-based** (VAT rate default 19% for Tunisia; unusual =
   3 sigma). Thresholds are configurable via `AuditConfig` but not yet user-tunable from Excel.
2. **No Excel wiring yet** — Phase 4 maps workbook ranges to `AuditData`. The engine is
   deliberately decoupled from Office.js and from the local service.
3. **Date validation is minimal** (ISO parse for weekend check only). Full period validation
   is a Phase 4 concern.
4. **No AI explanation layer yet** — Phase 5+ will pass findings to the LLM with a prompt that
   forbids inventing anomalies. The engine's `message` fields are factual and cite evidence.
5. **Import path**: package dir is `/accounting-rules` (hyphen, per spec) which is not a valid
   Python identifier; tests and consumers add the dir to `sys.path` and import `engine`/`models`
   directly. Documented in README.

## Phase gate

Phase 3 functional code: ✅
Phase 3 tests: ✅ 8/8
Phase 3 documentation: ✅ this report + README
Phase 3 errors reported honestly: ✅ (items 1-5 above)

**Phase 3 complete.** Next: Phase 4 (Excel results and dashboard — output sheets, highlighting,
PDF/Excel reports).
