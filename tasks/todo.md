# Task Checklist: Audit Logs Hardening (C2) & PDF Export

Source plan: `tasks/plan.md`

## Task 1: Remove audit-logs DELETE endpoints and handlers (C2)
**Description:** Write RED tests verifying `DELETE /audit-logs` and `DELETE /audit-logs/:id` are absent from `audit-logs.route.js` and delete methods are removed from controller/service/model, then remove them cleanly.
**Acceptance criteria:**
- [x] `DELETE /audit-logs` and `DELETE /audit-logs/:id` are not registered on `audit-logs.route.js`.
- [x] `deleteAuditLog`, `clearAuditLogs`, `deleteAuditLogById`, and `clearAllAuditLogs` are removed from controller, service, and model.
- [x] Existing `GET /audit-logs`, `GET /audit-logs/:id`, and `auditLogsModel.insertAuditLog` remain untouched and functional.
**Verification:**
- [x] Tests pass: `node --test tests/audit-logs.security-and-pdf.test.js`
- [x] Full suite passes: `node --test tests/*.test.js`
**Dependencies:** None
**Files likely touched:**
- `src/modules/audit-logs/audit-logs.route.js`
- `src/modules/audit-logs/audit-logs.controller.js`
- `src/modules/audit-logs/audit-logs.service.js`
- `src/modules/audit-logs/audit-logs.model.js`
- `tests/audit-logs.security-and-pdf.test.js`
- `tests/fk-integrity.delete.test.js`
**Estimated scope:** Medium (6 files)

## Checkpoint: After Task 1
- [x] C2 tests RED -> GREEN
- [x] All existing backend tests green

## Task 2: Install `pdfkit` safely and verify dependency health
**Description:** Install `pdfkit` with `--ignore-scripts`, inspect any lifecycle scripts and audit status, and verify it loads cleanly in Node.
**Acceptance criteria:**
- [x] `pdfkit` is added to `package.json` dependencies.
- [x] No new critical/high audit advisories introduced by `pdfkit`.
- [x] `require('pdfkit')` succeeds cleanly.
**Verification:**
- [x] Manual check: `node -e "const PDFDocument = require('pdfkit'); console.log(typeof PDFDocument)"`
- [x] Audit check: `npm audit --omit=dev`
**Dependencies:** Task 1
**Files likely touched:**
- `package.json`
- `package-lock.json`
**Estimated scope:** XS (2 files)

## Task 3: Add PDF export validation, date-range resolver, and bounded export model query
**Description:** Implement `exportAuditLogsPdfSchema` (Joi validation for all 8 periods + optional filters), `resolveAuditExportDateRange` (month-end & leap-year safe, MySQL `YYYY-MM-DD HH:mm:ss` formatting), and `findAuditLogsForExport` (`LIMIT MAX_EXPORT_ROWS`) with shared WHERE clause builder using TDD.
**Acceptance criteria:**
- [x] All 8 periods (`this_month`, `1_month`, `2_months`, `6_months`, `1_year`, `2_years`, `3_years`, `custom`) validate and compute exact date ranges.
- [x] `custom` requires `start_date` and `end_date`, enforces `start_date <= end_date` and max span `<= 1096` days, and non-`custom` presets reject `start_date`/`end_date`.
- [x] `findAuditLogsForExport` reuses parameterized WHERE clause logic and enforces `LIMIT`.
**Verification:**
- [x] Tests pass: `node --test tests/audit-logs.security-and-pdf.test.js`
**Dependencies:** Task 1
**Files likely touched:**
- `src/modules/audit-logs/audit-logs.validation.js`
- `src/modules/audit-logs/audit-logs.service.js`
- `src/modules/audit-logs/audit-logs.model.js`
- `tests/audit-logs.security-and-pdf.test.js`
**Estimated scope:** Medium (4 files)

## Task 4: Implement PDF builder, controller, route, rate limiter, and export audit logging
**Description:** Create `audit-logs.pdf.js` using `pdfkit` (A4 Landscape table, shop header, summary metadata, repeating table headers, empty state, truncation notice, `Page X of Y` footer), wire `exportAuditLogsPdf` in service/controller/route (before `/audit-logs/:id`) with `authenticate`, `authorize('OWNER')`, and `exportLimiter`, and record `EXPORT_AUDIT_LOGS_PDF` audit log.
**Acceptance criteria:**
- [x] `GET /audit-logs/export/pdf` is registered before `GET /audit-logs/:id` with `authenticate`, `authorize('OWNER')`, `exportLimiter`, and `validate(exportAuditLogsPdfSchema)`.
- [x] Response sets `Content-Type: application/pdf`, sanitized `Content-Disposition`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `X-Audit-Export-{Total,Count,Truncated}` headers.
- [x] Generated buffer starts with `%PDF-1.` and handles normal, multi-page, empty, special-char, and truncated datasets cleanly.
- [x] Export records `EXPORT_AUDIT_LOGS_PDF` in `audit_logs` (non-blocking if audit write fails).
**Verification:**
- [x] Tests pass: `node --test tests/audit-logs.security-and-pdf.test.js`
- [x] Full suite passes: `node --test tests/*.test.js`
**Dependencies:** Tasks 2, 3
**Files likely touched:**
- `src/middlewares/rate-limiter.js`
- `src/modules/audit-logs/audit-logs.pdf.js`
- `src/modules/audit-logs/audit-logs.service.js`
- `src/modules/audit-logs/audit-logs.controller.js`
- `src/modules/audit-logs/audit-logs.route.js`
- `tests/audit-logs.security-and-pdf.test.js`
**Estimated scope:** M-L (6 files — kept cohesive around the PDF export slice)

## Checkpoint: After Task 4
- [x] All tests pass (`node --test tests/*.test.js`)
- [x] No regressions in existing 140 tests

## Task 5: Code Review with `code-reviewer` subagent
**Description:** Submit the complete diff and test suite to `code-reviewer` for a five-axis review and address any Critical/Required findings before committing.
**Acceptance criteria:**
- [x] `code-reviewer` returns `APPROVE`.
- [x] Full test suite passes after any review fixes.
**Verification:**
- [x] `node --test tests/*.test.js` passes 100%
**Dependencies:** Task 4
**Files likely touched:** As needed from review feedback
**Estimated scope:** Small

## Task 6: Finalize SPEC/tasks and make atomic commits on `development`
**Description:** Update SPEC status to `implemented`, mark all tasks done in `tasks/todo.md`, and create clean atomic commits on `development` without staging unrelated changes.
**Acceptance criteria:**
- [x] `spec/SPEC-audit-logs-hardening-and-pdf-export.md` has `Status: implemented`.
- [x] `git diff --staged` contains no secrets or unrelated files.
- [x] Atomic commits created cleanly on branch `development`.
**Verification:**
- [x] `git status --short` and `git log -n 4 --oneline`
**Dependencies:** Task 5
**Files likely touched:**
- `spec/SPEC-audit-logs-hardening-and-pdf-export.md`
- `tasks/todo.md`
**Estimated scope:** Small
