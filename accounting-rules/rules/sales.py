from __future__ import annotations

from .purchases import _check_invoices

from models import AuditData


def run(data: AuditData) -> list[Finding]:
    return _check_invoices(data.sales, "SL", data)
