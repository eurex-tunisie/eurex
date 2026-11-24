"""Tests for the accounting audit engine (Phase 3)."""
from __future__ import annotations

import pytest

import sys, os
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from engine import run_audit
from models import AuditConfig, AuditData, Finding, Severity
from models import (
    Customer,
    FixedAsset,
    Invoice,
    JournalEntry,
    JournalLine,
    LedgerLine,
    Supplier,
    TrialBalanceRow,
    VatPeriod,
)


def make_clean_data() -> AuditData:
    data = AuditData(config=AuditConfig(vat_rate=0.19))
    data.trial_balance = [
        TrialBalanceRow(code="1000", name="Cash", account_type="asset", opening=1000, debit=500, credit=200, closing=1300, row=2),
        TrialBalanceRow(code="4000", name="Sales", account_type="income", opening=0, debit=0, credit=500, closing=500, row=4),
        TrialBalanceRow(code="5000", name="Expenses", account_type="expense", opening=0, debit=200, credit=0, closing=200, row=5),
    ]
    # movements tie: cash debit 500 = 200 expenses? Let's build ledger consistent with TB movements.
    data.ledger = [
        LedgerLine(date="2025-01-10", account_code="1000", debit=500, credit=0, reference="J1", row=2),
        LedgerLine(date="2025-01-10", account_code="4000", debit=0, credit=500, reference="J1", row=2),
        LedgerLine(date="2025-01-13", account_code="5000", debit=200, credit=0, reference="J2", row=3),
        LedgerLine(date="2025-01-13", account_code="1000", debit=0, credit=200, reference="J2", row=3),
    ]
    data.journals = [
        JournalEntry(date="2025-01-10", reference="J1", lines=[
            JournalLine(account_code="1000", debit=500, credit=0),
            JournalLine(account_code="4000", debit=0, credit=500),
        ], row=2),
        JournalEntry(date="2025-01-13", reference="J2", lines=[
            JournalLine(account_code="5000", debit=200, credit=0),
            JournalLine(account_code="1000", debit=0, credit=200),
        ], row=3),
    ]
    # purchases/sales consistent with VAT rate 19%
    data.purchases = [Invoice(date="2025-01-05", party="Supplier A", number="P1", net=1000, vat=190, total=1190, row=2)]
    data.sales = [Invoice(date="2025-01-20", party="Customer A", number="S1", net=2000, vat=380, total=2380, row=2)]
    data.vat_periods = [VatPeriod(period="2025-01", output_vat_declared=380, input_vat_declared=190, row=2)]
    data.suppliers = [Supplier(id="S1", name="Supplier A", balance=1000, row=2)]
    data.customers = [Customer(id="C1", name="Customer A", balance=2380, row=2)]
    data.fixed_assets = [FixedAsset(asset_id="FA1", description="Machine", acquisition_date="2025-01-01", cost=10000, accumulated_depreciation=2000, annual_depreciation=2000, status="active", row=2)]
    return data


def test_clean_dataset_has_no_findings():
    data = make_clean_data()
    result = run_audit(data)
    assert result.findings == [], [f.rule_id + ": " + f.message for f in result.findings]
    assert result.summary.get("total", 0) == 0


def test_trial_balance_mismatch_detected():
    data = make_clean_data()
    data.trial_balance[0].debit = 999  # break balance
    result = run_audit(data)
    ids = {f.rule_id for f in result.findings}
    assert "TB001" in ids


def test_journal_unbalanced_detected():
    data = make_clean_data()
    data.journals[0].lines[1].credit = 400  # unbalanced
    result = run_audit(data)
    ids = {f.rule_id for f in result.findings}
    assert "JN001" in ids


def test_duplicate_purchase_detected():
    data = make_clean_data()
    data.purchases.append(data.purchases[0])  # duplicate
    result = run_audit(data)
    ids = {f.rule_id for f in result.findings}
    assert "PU001" in ids


def test_vat_mismatch_detected():
    data = make_clean_data()
    data.vat_periods[0].output_vat_declared = 999
    result = run_audit(data)
    ids = {f.rule_id for f in result.findings}
    assert "VAT001" in ids


def test_fixed_asset_depreciation_exceeds_cost():
    data = make_clean_data()
    data.fixed_assets[0].accumulated_depreciation = 99999
    result = run_audit(data)
    ids = {f.rule_id for f in result.findings}
    assert "FA001" in ids


def test_finding_serialization():
    f = Finding(rule_id="X", title="t", severity=Severity.HIGH, message="m", evidence=[{"a": 1}], recommendation="r")
    d = f.to_dict()
    assert d["severity"] == "high"
    assert d["evidence"] == [{"a": 1}]


def test_summary_counts():
    data = make_clean_data()
    data.trial_balance[0].debit = 999
    result = run_audit(data)
    assert result.summary["total"] == len(result.findings)
    assert result.summary.get("high", 0) >= 1
