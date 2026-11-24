from __future__ import annotations

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    rows = data.trial_balance
    cfg = data.config
    tol = cfg.tolerance

    total_d = sum(r.debit for r in rows)
    total_c = sum(r.credit for r in rows)
    if abs(total_d - total_c) > tol:
        findings.append(
            Finding(
                rule_id="TB001",
                title="Trial balance does not balance",
                severity=Severity.HIGH,
                message=f"Total debits {total_d:.2f} != total credits {total_c:.2f} (difference {abs(total_d - total_c):.2f}).",
                evidence=[{"account": r.code, "debit": r.debit, "credit": r.credit, "row": r.row} for r in rows],
                recommendation="Reconcile the trial balance before any other audit step.",
            )
        )

    for r in rows:
        if r.account_type in ("asset", "expense"):
            expected = r.opening + r.debit - r.credit
        else:
            expected = r.opening + r.credit - r.debit
        if abs(expected - r.closing) > tol:
            findings.append(
                Finding(
                    rule_id="TB002",
                    title="Account closing balance inconsistent",
                    severity=Severity.MEDIUM,
                    message=f"Account {r.code} ({r.name}): closing {r.closing:.2f} != opening+debit-credit {expected:.2f}.",
                    evidence=[{"account": r.code, "row": r.row, "opening": r.opening, "debit": r.debit, "credit": r.credit, "closing": r.closing}],
                    recommendation="Check postings and carry-forward balances for this account.",
                )
            )

    seen: dict[str, int | None] = {}
    for r in rows:
        if r.code in seen:
            findings.append(
                Finding(
                    rule_id="TB003",
                    title="Duplicate account code in trial balance",
                    severity=Severity.MEDIUM,
                    message=f"Account code {r.code} appears more than once.",
                    evidence=[{"account": r.code, "row": seen[r.code]}, {"account": r.code, "row": r.row}],
                    recommendation="Merge or renumber duplicate accounts.",
                )
            )
        else:
            seen[r.code] = r.row

    for r in rows:
        if r.account_type in ("asset", "expense") and r.closing < -tol:
            findings.append(
                Finding(
                    rule_id="TB004",
                    title="Negative balance on asset/expense account",
                    severity=Severity.LOW,
                    message=f"Account {r.code} ({r.name}) has negative closing {r.closing:.2f}.",
                    evidence=[{"account": r.code, "closing": r.closing, "row": r.row}],
                    recommendation="Confirm the negative balance is expected (e.g. accumulated depreciation).",
                )
            )

    return findings
