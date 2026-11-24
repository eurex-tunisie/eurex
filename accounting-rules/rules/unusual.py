from __future__ import annotations

import datetime
import statistics
from collections import defaultdict

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    cfg = data.config
    tol = cfg.tolerance

    by_account: defaultdict[str, list[tuple]] = defaultdict(list)
    for line in data.ledger:
        amount = line.debit if line.debit > 0 else line.credit
        by_account[line.account_code].append((line, amount))

    for account, items in by_account.items():
        amounts = [a for (_, a) in items if a > 0]
        if len(amounts) < 5:
            continue
        mean = statistics.fmean(amounts)
        try:
            sd = statistics.stdev(amounts)
        except statistics.StatisticsError:
            continue
        if sd <= 0:
            continue
        for line, amount in items:
            if amount > 0 and abs(amount - mean) > cfg.unusual_sigma * sd:
                findings.append(
                    Finding(
                        rule_id="UN001",
                        title="Unusual transaction amount",
                        severity=Severity.LOW,
                        message=f"Account {account}: entry on {line.date} amount {amount:.2f} is more than {cfg.unusual_sigma} sigma from the mean ({mean:.2f}, sd {sd:.2f}).",
                        evidence=[{"row": line.row, "date": line.date, "account": account, "amount": amount, "mean": mean, "sd": sd}],
                        recommendation="Review the entry for errors or fraud indicators.",
                    )
                )

    for line in data.ledger:
        amount = line.debit if line.debit > 0 else line.credit
        if amount >= cfg.round_number_threshold and amount % 1000 == 0:
            findings.append(
                Finding(
                    rule_id="UN002",
                    title="Large round-number transaction",
                    severity=Severity.LOW,
                    message=f"Ledger entry on {line.date} (account {line.account_code}) is a large round number {amount:.2f}.",
                    evidence=[{"row": line.row, "date": line.date, "account": line.account_code, "amount": amount}],
                    recommendation="Verify the business justification for the round amount.",
                )
            )

    for line in data.ledger:
        try:
            d = datetime.date.fromisoformat(line.date)
        except ValueError:
            continue
        if d.weekday() >= 5:
            findings.append(
                Finding(
                    rule_id="UN003",
                    title="Transaction dated on a weekend",
                    severity=Severity.LOW,
                    message=f"Ledger entry on {line.date} (account {line.account_code}) is dated on a weekend.",
                    evidence=[{"row": line.row, "date": line.date, "account": line.account_code}],
                    recommendation="Confirm the entry date is correct.",
                )
            )

    return findings
