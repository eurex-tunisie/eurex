"""Accounting audit rule engine (Phase 3).

Pure, deterministic, read-only: takes an `AuditData` and returns `AuditResult`.
No Excel, no network, no AI. The AI layer (later phases) may only explain findings
produced here; it must never invent anomalies.
"""
from __future__ import annotations

from engine import run_audit
from models import (
    AuditConfig,
    AuditData,
    AuditResult,
    Finding,
    Severity,
)

__all__ = [
    "AuditConfig",
    "AuditData",
    "AuditResult",
    "Finding",
    "Severity",
    "run_audit",
]
__version__ = "0.1.0"
