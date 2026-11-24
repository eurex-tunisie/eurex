from __future__ import annotations

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    cfg = data.config
    tol = cfg.tolerance

    # Cross-book duplicate: same party + number + amount appearing in both purchases and sales.
    purchase_keys = {(p.party.strip().lower(), p.number.strip().lower(), round(p.total, 2)) for p in data.purchases}
    for s in data.sales:
        key = (s.party.strip().lower(), s.number.strip().lower(), round(s.total, 2))
        if key in purchase_keys:
            findings.append(
                Finding(
                    rule_id="DU001",
                    title="Invoice appears in both purchases and sales",
                    severity=Severity.MEDIUM,
                    message=f"Invoice {s.party} {s.number} ({s.total:.2f}) is recorded in both books.",
                    evidence=[{"party": s.party, "number": s.number, "total": s.total, "row": s.row}],
                    recommendation="Remove the duplicate from one of the books.",
                )
            )

    return findings
