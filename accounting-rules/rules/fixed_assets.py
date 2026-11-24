from __future__ import annotations

from models import AuditData, Finding, Severity


def run(data: AuditData) -> list[Finding]:
    findings: list[Finding] = []
    cfg = data.config
    tol = cfg.tolerance

    seen_ids: dict[str, int | None] = {}
    for a in data.fixed_assets:
        if a.asset_id in seen_ids:
            findings.append(
                Finding(
                    rule_id="FA004",
                    title="Duplicate fixed asset id",
                    severity=Severity.MEDIUM,
                    message=f"Fixed asset id {a.asset_id} appears more than once.",
                    evidence=[{"row": seen_ids[a.asset_id]}, {"row": a.row}],
                    recommendation="Use unique asset ids.",
                )
            )
        else:
            seen_ids[a.asset_id] = a.row

        if a.accumulated_depreciation > a.cost + tol:
            findings.append(
                Finding(
                    rule_id="FA001",
                    title="Accumulated depreciation exceeds cost",
                    severity=Severity.HIGH,
                    message=f"Asset {a.asset_id} ({a.description}): accumulated depreciation {a.accumulated_depreciation:.2f} > cost {a.cost:.2f}.",
                    evidence=[{"asset_id": a.asset_id, "cost": a.cost, "accumulated": a.accumulated_depreciation, "row": a.row}],
                    recommendation="Correct depreciation; accumulated depreciation cannot exceed cost.",
                )
            )

        if a.annual_depreciation > a.cost + tol:
            findings.append(
                Finding(
                    rule_id="FA002",
                    title="Annual depreciation exceeds cost",
                    severity=Severity.HIGH,
                    message=f"Asset {a.asset_id}: annual depreciation {a.annual_depreciation:.2f} > cost {a.cost:.2f}.",
                    evidence=[{"asset_id": a.asset_id, "cost": a.cost, "annual": a.annual_depreciation, "row": a.row}],
                    recommendation="Correct the depreciation rate.",
                )
            )

        if a.status == "active" and a.cost > tol and a.annual_depreciation <= tol:
            findings.append(
                Finding(
                    rule_id="FA003",
                    title="Active asset with no depreciation",
                    severity=Severity.MEDIUM,
                    message=f"Asset {a.asset_id} ({a.description}) is active with cost {a.cost:.2f} but no annual depreciation.",
                    evidence=[{"asset_id": a.asset_id, "cost": a.cost, "row": a.row}],
                    recommendation="Record depreciation or mark the asset as non-depreciable with justification.",
                )
            )

    return findings
