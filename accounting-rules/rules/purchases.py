from __future__ import annotations

from models import AuditData, Finding, Severity


def _check_invoices(invoices, prefix, data):
    findings: list[Finding] = []
    cfg = data.config
    tol = cfg.tolerance

    seen: dict[tuple, int | None] = {}
    for inv in invoices:
        key1 = (inv.party.strip().lower(), inv.number.strip().lower())
        key2 = (inv.party.strip().lower(), inv.date, round(inv.total, 2))
        if key1 in seen or key2 in seen:
            findings.append(
                Finding(
                    rule_id=f"{prefix}001",
                    title="Duplicate invoice",
                    severity=Severity.HIGH,
                    message=f"Duplicate {prefix.lower()}-side invoice: {inv.party} {inv.number} ({inv.date}, {inv.total:.2f}).",
                    evidence=[{"row": seen.get(key1) or seen.get(key2)}, {"row": inv.row}],
                    recommendation="Remove the duplicate invoice.",
                )
            )
        else:
            seen[key1] = inv.row
            seen[key2] = inv.row

    for inv in invoices:
        expected_vat = round(inv.net * cfg.vat_rate, 2)
        if abs(expected_vat - inv.vat) > tol:
            findings.append(
                Finding(
                    rule_id=f"{prefix}002",
                    title="Invoice VAT does not match rate",
                    severity=Severity.MEDIUM,
                    message=f"Invoice {inv.party} {inv.number}: VAT {inv.vat:.2f} != net {inv.net:.2f} x {cfg.vat_rate:.2%} ({expected_vat:.2f}).",
                    evidence=[{"row": inv.row, "party": inv.party, "number": inv.number, "net": inv.net, "vat": inv.vat, "expected_vat": expected_vat}],
                    recommendation="Recompute VAT at the configured rate or correct the rate.",
                )
            )

    for inv in invoices:
        if abs(inv.net + inv.vat - inv.total) > tol:
            findings.append(
                Finding(
                    rule_id=f"{prefix}003",
                    title="Invoice total != net + VAT",
                    severity=Severity.LOW,
                    message=f"Invoice {inv.party} {inv.number}: total {inv.total:.2f} != net {inv.net:.2f} + VAT {inv.vat:.2f}.",
                    evidence=[{"row": inv.row, "net": inv.net, "vat": inv.vat, "total": inv.total}],
                    recommendation="Correct the invoice totals.",
                )
            )

    for inv in invoices:
        if inv.net < 0 or inv.vat < 0 or inv.total < 0:
            findings.append(
                Finding(
                    rule_id=f"{prefix}004",
                    title="Negative amount on invoice",
                    severity=Severity.HIGH,
                    message=f"Invoice {inv.party} {inv.number} has a negative amount.",
                    evidence=[{"row": inv.row, "net": inv.net, "vat": inv.vat, "total": inv.total}],
                    recommendation="Correct the sign of the invoice amounts.",
                )
            )

    return findings


def run(data: AuditData) -> list[Finding]:
    return _check_invoices(data.purchases, "PU", data)
