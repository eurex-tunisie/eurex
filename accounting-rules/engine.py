from __future__ import annotations

from models import AuditConfig, AuditData, AuditResult, Finding, Severity
from rules import (
    customers,
    duplicates,
    fixed_assets,
    general_ledger,
    journals,
    purchases,
    sales,
    suppliers,
    trial_balance,
    unusual,
    vat,
)

_MODULES = [
    trial_balance,
    general_ledger,
    journals,
    purchases,
    sales,
    vat,
    suppliers,
    customers,
    fixed_assets,
    duplicates,
    unusual,
]


def run_audit(data: AuditData) -> AuditResult:
    findings = []
    for module in _MODULES:
        try:
            findings.extend(module.run(data))
        except Exception as exc:  # noqa: BLE001
            # A failing rule must not hide other findings; report as a finding.
            from models import Finding, Severity

            findings.append(
                Finding(
                    rule_id=f"{module.__name__.rsplit('.', 1)[-1].upper()[:2]}999",
                    title="Rule execution error",
                    severity=Severity.MEDIUM,
                    message=f"Rule module {module.__name__} raised: {exc}",
                )
            )
    findings.sort(key=lambda f: (-f.severity.rank, f.rule_id))
    summary: dict[str, int] = {}
    for f in findings:
        summary[f.severity.value] = summary.get(f.severity.value, 0) + 1
    summary["total"] = len(findings)
    return AuditResult(findings=findings, summary=summary)
