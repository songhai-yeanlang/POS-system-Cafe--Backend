# Implementation Plan: Audit Logs Hardening (C2) & PDF Export

Source spec: `spec/SPEC-audit-logs-hardening-and-pdf-export.md`

## Overview

Harden the `audit-logs` module by removing all `DELETE` endpoints and delete handlers (C2), then add an OWNER-only `GET /api/audit-logs/export/pdf` endpoint powered by `pdfkit` that supports 8 period options (`this_month`, `1_month`, `2_months`, `6_months`, `1_year`, `2_years`, `3_years`, `custom`), optional filters, a `5,000`-row export cap, security response headers, and `EXPORT_AUDIT_LOGS_PDF` audit logging.

## Architecture Decisions

1. **Dependency (`pdfkit`):** Install `pdfkit` with `npm install --ignore-scripts pdfkit` (per `security-and-hardening` install-script discipline), inspect its install scripts & run `npm audit --omit=dev` to verify no new critical/high advisories.
2. **Pure Date-Range Resolver:** Put `resolveAuditExportDateRange({ period, startDate, endDate, now })` in `audit-logs.service.js` accepting an injectable `now = new Date()` parameter so month-end clamping (`Mar 31 - 1 month -> Feb 28/29`), leap years (`Feb 29, 2028 - 1 year -> Feb 28, 2027`), and `custom` max-span (`1096` days) are 100% deterministic in tests. Format SQL boundaries as MySQL-safe `YYYY-MM-DD HH:mm:ss` strings.
3. **Dedicated PDF Renderer (`src/modules/audit-logs/audit-logs.pdf.js`):** Keep `pdfkit` rendering isolated from service/business logic (`buildAuditLogsPdfBuffer({ logs, totalCount, truncated, maxRows, period, periodLabel, startDate, endDate, filters, exportedBy, shopSettings, generatedAt })`). Uses A4 Landscape (`841.89 x 595.28 pt`), repeating table headers on page breaks, `bufferPages: true` for accurate `Page X of Y` footers, and control-character sanitization + cell truncation for JSON `details`.
4. **Shared SQL Filter Builder (`audit-logs.model.js`):** Extract `buildAuditLogWhereClause` internally in `audit-logs.model.js` so `findAuditLogs`, `countAuditLogs`, and the new bounded `findAuditLogsForExport` (`LIMIT ?`) stay 100% consistent without duplicating filter SQL.
5. **Security & Route Ordering:**
   - Register `GET /audit-logs/export/pdf` **before** `GET /audit-logs/:id`.
   - Apply `authenticate`, `authorize('OWNER')`, a dedicated export rate limiter (`exportLimiter`, e.g., `20 req / 15 min` per IP), and `validate(exportAuditLogsPdfSchema)`.
   - Set `Content-Type: application/pdf`, sanitized `Content-Disposition: attachment; filename="..."`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `X-Audit-Export-{Total,Count,Truncated}` headers.
   - Fetch shop metadata gracefully via `settingModel.findSettings()` (fallback to `'Coffee Shop'` if unavailable) without failing export.
   - Write non-blocking `EXPORT_AUDIT_LOGS_PDF` audit log entry before streaming PDF response.
6. **Atomic Commit Slicing:** Split into 2 clean logical commits on `development`:
   - Commit 1 (`fix(audit-logs)`): Remove `DELETE` endpoints/handlers + C2 tests.
   - Commit 2 (`feat(audit-logs)`): Add `pdfkit`, PDF export endpoint, renderer, spec, and tests.

## Dependency Graph

```text
Task 1 (C2: Remove DELETE routes/handlers + C2 TDD tests)
   │
   ▼
Task 2 (Install pdfkit safely + verify audit)
   │
   ▼
Task 3 (Validation schema + date-range resolver + model bounded export query + TDD tests)
   │
   ▼
Task 4 (PDF builder `audit-logs.pdf.js` + service/controller/route wiring + TDD tests)
   │
   ▼
Task 5 (Full test suite + code-reviewer audit + fix any review findings)
   │
   ▼
Task 6 (Update SPEC status & atomic commits on `development`)
```

## Task List

### Phase 1: Hardening (C2)
- [x] Task 1: Remove `DELETE /audit-logs` & `DELETE /audit-logs/:id` and dead delete handlers (TDD)

### Checkpoint: Phase 1
- [x] C2 tests fail before removal (RED), pass after removal (GREEN), full suite green

### Phase 2: PDF Export Foundation & Feature
- [x] Task 2: Install `pdfkit` safely (`--ignore-scripts`) and verify dependency health
- [x] Task 3: Add `exportAuditLogsPdfSchema`, `resolveAuditExportDateRange`, and `findAuditLogsForExport` (TDD)
- [x] Task 4: Implement `audit-logs.pdf.js`, `exportAuditLogsPdf` service/controller/route + export rate limiter (TDD)

### Checkpoint: Phase 2
- [x] All new & existing tests pass (`node --test tests/*.test.js`)
- [x] Generated sample PDF verified valid (`%PDF-1.x`, multi-page, empty state, truncation notice)

### Phase 3: Review & Commit
- [x] Task 5: Multi-axis review with `code-reviewer` subagent and resolve any Required findings
- [x] Task 6: Mark SPEC implemented, check off `tasks/todo.md`, and make clean atomic commits on `development`

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Large 3-year export exhausts Node memory / blocks event loop | High | Hard `LIMIT 5000` (`MAX_EXPORT_ROWS`), `exportLimiter` rate limit, compact cell truncation, `X-Audit-Export-Truncated` header + PDF banner |
| Express matches `/audit-logs/export/pdf` against `/audit-logs/:id` | High | Register `/audit-logs/export/pdf` BEFORE `/audit-logs/:id` and lock route order with a unit test |
| JS `Date.setMonth()` rolls over month-end dates (`Mar 31 - 1 mo -> Mar 3`) | Med | Clamp day-of-month to `daysInTargetMonth` in `subtractMonthsSafe` and test `Mar 31`, `May 31`, and leap-year `Feb 29` |
| MySQL 8 rejects ISO `...T...Z` strings in `DATETIME` comparisons | Med | Format all resolved bounds to `YYYY-MM-DD HH:mm:ss` before passing to `auditLogsModel` |
| Non-ASCII / control characters in JSON `details` corrupt PDF layout or headers | Med | Sanitize control chars and filename strictly; truncate details string per row |

## Open Questions

None — SPEC approved by user.
