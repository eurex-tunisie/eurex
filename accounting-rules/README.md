# AI Accounting Auditor - Accounting Rules Engine (Phase 3)

Deterministic, read-only audit rules. Pure Python (stdlib only). Takes an `AuditData`
instance and returns an `AuditResult` with findings. The AI layer may only explain findings
produced here; it must never invent anomalies (spec F).

## Run tests

```bash
cd accounting-rules
python -m pytest -q
```

pytest is not bundled; use the local-engine venv's python or install pytest.

## Rule catalogue

| Prefix | Domain | Rules |
|---|---|---|
| TB | Trial balance | TB001 balance, TB002 closing consistency, TB003 duplicate account, TB004 negative asset/expense |
| GL | General ledger | GL001 unknown account, GL002 negative amount, GL003 both debit+credit, GL004 duplicate, GL005 tie to TB |
| JN | Journals | JN001 unbalanced, JN002 duplicate, JN003 unknown account |
| PU | Purchases | PU001 duplicate invoice, PU002 VAT rate, PU003 total, PU004 negative |
| SL | Sales | SL001-004 (same as PU) |
| VAT | VAT | VAT001 output VAT, VAT002 input VAT |
| SU | Suppliers | SU001 duplicate, SU002 negative balance |
| CU | Customers | CU001 duplicate, CU002 negative balance |
| FA | Fixed assets | FA001 accum. dep. > cost, FA002 annual dep. > cost, FA003 no depreciation, FA004 duplicate id |
| DU | Duplicates | DU001 invoice in both books |
| UN | Unusual | UN001 amount > 3 sigma, UN002 large round number, UN003 weekend date |

## Usage

```python
import sys, os
sys.path.insert(0, "accounting-rules")
from engine import run_audit
from models import AuditData, AuditConfig

data = AuditData(config=AuditConfig(vat_rate=0.19))
# ... populate data.trial_balance, data.journals, ...
result = run_audit(data)
for f in result.findings:
    print(f.rule_id, f.severity, f.message)
```

The engine never writes to source data.
