from __future__ import annotations

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    cfg = data.config
    tol = cfg.tolerance

    output_vat = sum(inv.vat for inv in data.sales)
    input_vat = sum(inv.vat for inv in data.purchases)

    for vp in data.vat_periods:
        if abs(vp.output_vat_declared - output_vat) > tol:
            findings.append(
                Finding(
                    rule_id="VAT001",
                    title="Declared output VAT differs from sales",
                    severity=Severity.MEDIUM,
                    message=f"Period {vp.period}: declared output VAT {vp.output_vat_declared:.2f} != computed from sales {output_vat:.2f}.",
                    evidence=[{"row": vp.row, "period": vp.period, "declared": vp.output_vat_declared, "computed": output_vat}],
                    recommendation="Reconcile declared output VAT to the sales ledger.",
                )
            )
        if abs(vp.input_vat_declared - input_vat) > tol:
            findings.append(
                Finding(
                    rule_id="VAT002",
                    title="Declared input VAT differs from purchases",
                    severity=Severity.MEDIUM,
                    message=f"Period {vp.period}: declared input VAT {vp.input_vat_declared:.2f} != computed from purchases {input_vat:.2f}.",
                    evidence=[{"row": vp.row, "period": vp.period, "declared": vp.input_vat_declared, "computed": input_vat}],
                    recommendation="Reconcile declared input VAT to the purchase ledger.",
                )
            )

    return findings
