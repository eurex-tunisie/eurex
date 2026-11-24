from __future__ import annotations

from typing import Any

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    tol = data.config.tolerance

    seen: dict[str, Any] = {}

    for s in data.suppliers:
        key = s.name.strip().lower()
        if key in seen:
            findings.append(
                Finding(
                    rule_id="SU001",
                    title="Duplicate supplier",
                    severity=Severity.LOW,
                    message=f"Supplier '{s.name}' appears more than once.",
                    evidence=[{"id": seen[key].id if hasattr(seen[key], "id") else None, "row": seen[key].row}, {"id": s.id, "row": s.row}],
                    recommendation="Merge duplicate supplier records.",
                )
            )
        else:
            seen[key] = s

    for s in data.suppliers:
        if s.balance < -tol:
            findings.append(
                Finding(
                    rule_id="SU002",
                    title="Negative supplier balance",
                    severity=Severity.LOW,
                    message=f"Supplier {s.name} has negative balance {s.balance:.2f}.",
                    evidence=[{"id": s.id, "name": s.name, "balance": s.balance, "row": s.row}],
                    recommendation="Confirm the negative balance is expected.",
                )
            )

    return findings
