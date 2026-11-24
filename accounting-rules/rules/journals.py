from __future__ import annotations

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    cfg = data.config
    tol = cfg.tolerance
    known = {r.code for r in data.trial_balance}

    for entry in data.journals:
        d = sum(l.debit for l in entry.lines)
        c = sum(l.credit for l in entry.lines)
        if abs(d - c) > tol:
            findings.append(
                Finding(
                    rule_id="JN001",
                    title="Journal entry does not balance",
                    severity=Severity.HIGH,
                    message=f"Journal {entry.reference} ({entry.date}): debits {d:.2f} != credits {c:.2f}.",
                    evidence=[{"row": entry.row, "reference": entry.reference, "date": entry.date, "debit": d, "credit": c}],
                    recommendation="Correct the journal entry so debits equal credits.",
                )
            )

    seen: dict[tuple, int | None] = {}
    for entry in data.journals:
        total = sum(l.debit for l in entry.lines)
        key = (entry.date, entry.reference, round(total, 2))
        if key in seen:
            findings.append(
                Finding(
                    rule_id="JN002",
                    title="Duplicate journal entry",
                    severity=Severity.MEDIUM,
                    message=f"Duplicate journal: {entry.date} {entry.reference} total {total:.2f}.",
                    evidence=[{"row": seen[key]}, {"row": entry.row}],
                    recommendation="Remove the duplicate journal entry.",
                )
            )
        else:
            seen[key] = entry.row

    if known:
        for entry in data.journals:
            for line in entry.lines:
                if line.account_code not in known:
                    findings.append(
                        Finding(
                            rule_id="JN003",
                            title="Journal line references unknown account",
                            severity=Severity.MEDIUM,
                            message=f"Journal {entry.reference}: account {line.account_code} is not in the chart of accounts.",
                            evidence=[{"row": entry.row, "reference": entry.reference, "account": line.account_code}],
                            recommendation="Correct the account code.",
                        )
                    )

    return findings
