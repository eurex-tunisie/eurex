from __future__ import annotations

from collections import defaultdict

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    cfg = data.config
    tol = cfg.tolerance
    known = {r.code for r in data.trial_balance}

    for line in data.ledger:
        if known and line.account_code not in known:
            findings.append(
                Finding(
                    rule_id="GL001",
                    title="Ledger line references unknown account",
                    severity=Severity.MEDIUM,
                    message=f"Ledger entry on {line.date} references account {line.account_code} which is not in the trial balance.",
                    evidence=[{"row": line.row, "date": line.date, "account": line.account_code, "reference": line.reference}],
                    recommendation="Correct the account code or add the missing account to the chart of accounts.",
                )
            )

    for line in data.ledger:
        if line.debit < -tol or line.credit < -tol:
            findings.append(
                Finding(
                    rule_id="GL002",
                    title="Negative amount in general ledger",
                    severity=Severity.HIGH,
                    message=f"Ledger entry on {line.date} (account {line.account_code}) has a negative debit/credit.",
                    evidence=[{"row": line.row, "date": line.date, "account": line.account_code, "debit": line.debit, "credit": line.credit}],
                    recommendation="Amounts must be non-negative; use the opposite column for contra entries.",
                )
            )

    for line in data.ledger:
        if line.debit > tol and line.credit > tol:
            findings.append(
                Finding(
                    rule_id="GL003",
                    title="Ledger line has both debit and credit",
                    severity=Severity.MEDIUM,
                    message=f"Ledger entry on {line.date} (account {line.account_code}) has both debit {line.debit:.2f} and credit {line.credit:.2f}.",
                    evidence=[{"row": line.row, "date": line.date, "account": line.account_code, "debit": line.debit, "credit": line.credit}],
                    recommendation="Split into two separate lines or clear the contra column.",
                )
            )

    seen: dict[tuple, int | None] = {}
    for line in data.ledger:
        key = (line.date, line.account_code, round(line.debit, 2), round(line.credit, 2), line.reference, line.description)
        if key in seen:
            findings.append(
                Finding(
                    rule_id="GL004",
                    title="Duplicate ledger entry",
                    severity=Severity.MEDIUM,
                    message=f"Duplicate ledger line: {line.date} account {line.account_code} debit {line.debit:.2f} credit {line.credit:.2f}.",
                    evidence=[{"row": seen[key]}, {"row": line.row}],
                    recommendation="Remove the duplicate entry.",
                )
            )
        else:
            seen[key] = line.row

    if known:
        mov_d: defaultdict[str, float] = defaultdict(float)
        mov_c: defaultdict[str, float] = defaultdict(float)
        for line in data.ledger:
            mov_d[line.account_code] += line.debit
            mov_c[line.account_code] += line.credit
        for r in data.trial_balance:
            if abs(mov_d[r.code] - r.debit) > tol or abs(mov_c[r.code] - r.credit) > tol:
                findings.append(
                    Finding(
                        rule_id="GL005",
                        title="Ledger movements do not tie to trial balance",
                        severity=Severity.HIGH,
                        message=f"Account {r.code}: ledger movements D {mov_d[r.code]:.2f}/C {mov_c[r.code]:.2f} vs trial balance D {r.debit:.2f}/C {r.credit:.2f}.",
                        evidence=[{"account": r.code, "ledger_debit": mov_d[r.code], "ledger_credit": mov_c[r.code], "tb_debit": r.debit, "tb_credit": r.credit}],
                        recommendation="Reconcile the general ledger to the trial balance.",
                    )
                )

    return findings
