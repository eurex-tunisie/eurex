from __future__ import annotations

from typing import Any

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    tol = data.config.tolerance

    seen: dict[str, Any] = {}

    for c in data.customers:
        key = c.name.strip().lower()
        if key in seen:
            findings.append(
                Finding(
                    rule_id="CU001",
                    title="Duplicate customer",
                    severity=Severity.LOW,
                    message=f"Customer '{c.name}' appears more than once.",
                    evidence=[{"id": seen[key].id, "row": seen[key].row}, {"id": c.id, "row": c.row}],
                    recommendation="Merge duplicate customer records.",
                )
            )
        else:
            seen[key] = c

    for c in data.customers:
        if c.balance < -tol:
            findings.append(
                Finding(
                    rule_id="CU002",
                    title="Negative customer balance",
                    severity=Severity.LOW,
                    message=f"Customer {c.name} has negative balance {c.balance:.2f}.",
                    evidence=[{"id": c.id, "name": c.name, "balance": c.balance, "row": c.row}],
                    recommendation="Confirm the negative balance is expected.",
                )
            )

    return findings
