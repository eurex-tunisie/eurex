"""Normalized accounting data model used by the audit engine and (later) the Excel probe.

The engine is pure: it takes an `AuditData` instance and returns findings. It never
reads files or Excel directly - that wiring lives in the add-in / local engine.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class Severity(str, Enum):
    INFO = "info"
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"

    @property
    def rank(self) -> int:
        return {"info": 0, "low": 1, "medium": 2, "high": 3, "critical": 4}[self.value]


@dataclass
class Finding:
    rule_id: str
    title: str
    severity: Severity
    message: str
    evidence: list[dict[str, Any]] = field(default_factory=list)
    recommendation: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "title": self.title,
            "severity": self.severity.value,
            "message": self.message,
            "evidence": self.evidence,
            "recommendation": self.recommendation,
        }


# ---------- Input data structures ----------


@dataclass
class TrialBalanceRow:
    code: str
    name: str
    account_type: str  # asset|liability|equity|income|expense
    opening: float = 0.0
    debit: float = 0.0
    credit: float = 0.0
    closing: float = 0.0
    row: int | None = None  # source row index (for evidence)


@dataclass
class JournalLine:
    account_code: str
    debit: float = 0.0
    credit: float = 0.0
    description: str = ""


@dataclass
class JournalEntry:
    date: str
    reference: str
    description: str = ""
    lines: list[JournalLine] = field(default_factory=list)
    row: int | None = None


@dataclass
class LedgerLine:
    date: str
    account_code: str
    debit: float = 0.0
    credit: float = 0.0
    description: str = ""
    reference: str = ""
    row: int | None = None


@dataclass
class Invoice:
    date: str
    party: str  # supplier or customer name
    number: str
    net: float
    vat: float
    total: float
    row: int | None = None


@dataclass
class VatPeriod:
    period: str
    output_vat_declared: float
    input_vat_declared: float
    row: int | None = None


@dataclass
class Supplier:
    id: str
    name: str
    balance: float = 0.0
    row: int | None = None


@dataclass
class Customer:
    id: str
    name: str
    balance: float = 0.0
    row: int | None = None


@dataclass
class FixedAsset:
    asset_id: str
    description: str
    acquisition_date: str
    cost: float
    accumulated_depreciation: float = 0.0
    annual_depreciation: float = 0.0
    status: str = "active"  # active|disposed
    row: int | None = None


@dataclass
class AuditConfig:
    vat_rate: float = 0.19
    tolerance: float = 0.01
    unusual_sigma: float = 3.0
    round_number_threshold: float = 10000.0


@dataclass
class AuditData:
    trial_balance: list[TrialBalanceRow] = field(default_factory=list)
    journals: list[JournalEntry] = field(default_factory=list)
    ledger: list[LedgerLine] = field(default_factory=list)
    purchases: list[Invoice] = field(default_factory=list)
    sales: list[Invoice] = field(default_factory=list)
    vat_periods: list[VatPeriod] = field(default_factory=list)
    suppliers: list[Supplier] = field(default_factory=list)
    customers: list[Customer] = field(default_factory=list)
    fixed_assets: list[FixedAsset] = field(default_factory=list)
    config: AuditConfig = field(default_factory=AuditConfig)


@dataclass
class AuditResult:
    findings: list[Finding] = field(default_factory=list)
    summary: dict[str, int] = field(default_factory=dict)

    def by_severity(self, sev: Severity) -> list[Finding]:
        return [f for f in self.findings if f.severity == sev]

    def to_dict(self) -> dict:
        return {"findings": [f.to_dict() for f in self.findings], "summary": self.summary}
