# Spec: Audit Logs Hardening (C2) & PDF Export — V1

Status: implemented

## Objective

1. **Harden Audit Logs Integrity (C2):** Remove all `DELETE` endpoints on `/api/audit-logs` (`DELETE /api/audit-logs` and `DELETE /api/audit-logs/:id`) and their unused delete handlers so audit logs are strictly append-only through the Audit Logs API. Bulk clearing remains exclusively available via the hardened `POST /api/settings/clear-data` endpoint (which enforces OWNER password re-authentication, rate limiting, `CLEAR_DATA` confirmation phrase, and audit logging).
2. **Audit Logs PDF Export (OWNER Only):** Allow an authenticated `OWNER` to download System Audit Logs as a formatted PDF document filtered by predefined date periods (`This Month`, `1 Month`, `2 Months`, `6 Months`, `1 Year`, `2 Years`, `3 Years`, or `Custom` date range) plus optional existing filters (`user_id`, `action`, `table_name`, `search`).

## Tech Stack

- **Runtime & Framework:** Node.js, Express `^5.3.0`, MySQL (`mysql2 ^3.24.6`)
- **Validation & Security:** Joi `^18.3.0`, `authenticate` + `authorize('OWNER')`, `express-rate-limit ^8.7.1`
- **Testing:** Built-in `node:test` + `node:assert/strict`
- **PDF Generation (Ask First — New Dependency):** `pdfkit` (MIT-licensed, pure-JS streaming PDF generator; no Chromium/Puppeteer footprint; supports multi-page landscape tables, page numbers, headers/footers, and optional custom TTF font embedding)

## Commands

```powershell
# Focused test run
node --test tests/audit-logs.security-and-pdf.test.js

# Full backend test suite
node --test tests/*.test.js

# Start dev server
npm run dev

# Dependency security audit
npm audit --omit=dev
```

## Project Structure

```text
POS-system-Cafe--Backend/
├── spec/
│   └── SPEC-audit-logs-hardening-and-pdf-export.md   # This specification
├── src/
│   └── modules/
│       └── audit-logs/
│           ├── audit-logs.route.js                   # Remove DELETE routes; register GET /audit-logs/export/pdf BEFORE /:id
│           ├── audit-logs.validation.js              # Add exportAuditLogsPdfSchema
│           ├── audit-logs.controller.js              # Remove delete/clear handlers; add exportAuditLogsPdf
│           ├── audit-logs.service.js                 # Remove delete/clear methods; add date-range resolver & exportAuditLogsPdf
│           ├── audit-logs.model.js                   # Remove delete/clear SQL; add bounded findAuditLogsForExport
│           └── audit-logs.pdf.js                     # Dedicated PDF document builder (A4 landscape table + summary header/footer)
└── tests/
    └── audit-logs.security-and-pdf.test.js           # TDD unit & boundary tests for C2 + PDF export
```

## API Contract & Behavior

### 1. Removed Endpoints (C2)

- **Removed:** `DELETE /api/audit-logs` → falls through to `notFound` (`404 Not Found`)
- **Removed:** `DELETE /api/audit-logs/:id` → falls through to `notFound` (`404 Not Found`)
- **Removed internal handlers:** `deleteAuditLog`, `clearAuditLogs` (controller & service), `deleteAuditLogById`, `clearAllAuditLogs` (model).
- **Unchanged:** `GET /api/audit-logs`, `GET /api/audit-logs/:id`, `auditLogsModel.insertAuditLog`, and `POST /api/settings/clear-data` (`targets: ['AUDIT_LOGS']`).

### 2. New Endpoint: `GET /api/audit-logs/export/pdf`

- **Auth & RBAC:** `authenticate` → `authorize('OWNER')` (`401` if unauthenticated, `403` if `STAFF`).
- **Route Ordering:** Registered **before** `GET /api/audit-logs/:id`.
- **Query Parameters:**

| Param | Type | Required | Rules |
|---|---|---|---|
| `period` | `string` | Yes | Case-insensitive enum: `this_month`, `1_month`, `2_months`, `6_months`, `1_year`, `2_years`, `3_years`, `custom` |
| `start_date` | `ISO date` | When `period=custom` | Required for `custom`; forbidden when `period !== 'custom'`. Format `YYYY-MM-DD` (or ISO date) |
| `end_date` | `ISO date` | When `period=custom` | Required for `custom`; forbidden when `period !== 'custom'`. Must be `>= start_date`; max span `3 years` (`1096` days) |
| `user_id` | `integer > 0` | No | Filter by actor user ID |
| `action` | `string (<=100)` | No | Exact action match |
| `table_name` | `string (<=64)` | No | Exact table name match |
| `search` | `string (<=150)` | No | Keyword match (same semantics as `GET /api/audit-logs`) |

- **Date Period Resolution Semantics (Assumed — confirm in Open Questions):**
  - `this_month`: `YYYY-MM-01 00:00:00` of current month → today `23:59:59`
  - `1_month`: rolling `(today - 1 calendar month) 00:00:00` → today `23:59:59`
  - `2_months`: rolling `(today - 2 calendar months) 00:00:00` → today `23:59:59`
  - `6_months`: rolling `(today - 6 calendar months) 00:00:00` → today `23:59:59`
  - `1_year`: rolling `(today - 1 calendar year) 00:00:00` → today `23:59:59`
  - `2_years`: rolling `(today - 2 calendar years) 00:00:00` → today `23:59:59`
  - `3_years`: rolling `(today - 3 calendar years) 00:00:00` → today `23:59:59`
  - `custom`: `start_date 00:00:00` (or exact time if datetime) → `end_date 23:59:59`
  - All resolved SQL boundaries are formatted as MySQL-safe `YYYY-MM-DD HH:mm:ss` strings (avoiding MySQL 8 `ER_WRONG_VALUE 1525` on ISO `T...Z` strings).

- **Response (`200 OK`):**
  - `Content-Type: application/pdf`
  - `Content-Disposition: attachment; filename="audit-logs-<period>-<YYYYMMDD>-to-<YYYYMMDD>.pdf"`
  - `Cache-Control: no-store`
  - `X-Content-Type-Options: nosniff`
  - `X-Audit-Export-Total: <number>` (total matching logs in DB)
  - `X-Audit-Export-Count: <number>` (rows included in PDF, capped at `MAX_EXPORT_ROWS = 5000`)
  - `X-Audit-Export-Truncated: true|false`

- **PDF Layout (A4 Landscape):**
  - **Header block:** Shop name & contact info (from `settings`, graceful fallback if missing), report title (`System Audit Logs Report`), selected period label & resolved date range, generated timestamp, exported by (`req.user.name` / `req.user.email`), applied filters, total records count.
  - **Data table:** Columns `ID`, `Date/Time`, `User`, `Action`, `Table / Record`, `IP Address`, `Details` (compact sanitized summary truncated per cell so long JSON never breaks layout). Repeats column headers on page breaks.
  - **Empty state:** If 0 logs match, still returns `200 OK` with a valid PDF stating `"No audit logs found for the selected period."`
  - **Truncation notice:** If matching rows exceed `MAX_EXPORT_ROWS` (`5,000`), renders a clear warning banner in the PDF noting the newest 5,000 records are shown and suggesting a narrower date range or filter.
  - **Footer:** `Page X of Y` on every page.

- **Audit Trail of Export:** After fetching the export dataset, records an `EXPORT_AUDIT_LOGS_PDF` audit log (`userId`, `tableName: 'audit_logs'`, `details: { period, start_date, end_date, filters, exported_count, total_count, truncated }`, `ipAddress`). Failures to write the audit entry are logged without crashing the download (consistent with existing modules).

## Code Style

Follow existing Express CommonJS module conventions (`route → validation → controller → service → model`), parameterized SQL, and `ApiError` factory methods:

```js
router.get(
    '/audit-logs/export/pdf',
    authenticate,
    authorize('OWNER'),
    validate(exportAuditLogsPdfSchema),
    auditLogsController.exportAuditLogsPdf
);
```

## Testing Strategy

- **Framework:** Node.js built-in `node:test` + `node:assert/strict` (stubbing `dotenv.config` and DB models, same pattern as `tests/settings.clear-data.security.test.js` and `tests/order.manual-discount-escalation.security.test.js`).
- **TDD (RED → GREEN → REFACTOR):** Write failing tests before implementing each slice.
- **Test coverage required:**
  1. Route inspection / middleware tests confirming `DELETE /audit-logs` and `DELETE /audit-logs/:id` no longer exist, `deleteAuditLog`/`clearAuditLogs` are removed, and `GET /audit-logs/export/pdf` is registered before `/audit-logs/:id` with `authenticate` + `authorize('OWNER')`.
  2. Validation tests for all 8 `period` values (`this_month`, `1_month`, `2_months`, `6_months`, `1_year`, `2_years`, `3_years`, `custom`), invalid `period`, missing `start_date`/`end_date` for `custom`, `start_date > end_date`, custom range > 3 years, and rejecting `start_date`/`end_date` with non-`custom` presets.
  3. Date-range calculation tests for every preset including month-end edge cases (e.g., March 31 minus 1 month → Feb 28/29 without JS Date rollover to March 3!) and leap years.
  4. PDF generation tests verifying valid PDF binary signature (`%PDF-1.`), non-empty buffer, empty-dataset PDF handling, truncation metadata (`total > MAX_EXPORT_ROWS`), header sanitization (`Content-Disposition`, `Cache-Control: no-store`), `EXPORT_AUDIT_LOGS_PDF` audit logging, and safe handling of special/long JSON details.
  5. Full existing test suite (`140+` tests) remains 100% green.

## Boundaries

- **Always:**
  - Validate all query parameters at the route boundary via Joi.
  - Parameterize all SQL queries and enforce a hard `MAX_EXPORT_ROWS` (`5,000`) row cap.
  - Keep `package-lock.json` clean and only commit files belonging to this task.
  - Run the full backend test suite before committing.
- **Ask First:**
  - Installing `pdfkit` as a new runtime dependency in `package.json` (requires approval before `npm install`).
  - Adding a bundled Khmer Unicode TTF font (if Khmer characters in `shop_name`/`user_name`/`details` must render natively in the PDF).
  - Updating `POS-system-Cafe--Frontend` (`AuditLogsPage.vue` still has Delete buttons calling the removed `DELETE` endpoints).
- **Never:**
  - Re-introduce any silent audit-log deletion endpoint.
  - Commit `.env` or secrets.
  - Skip TDD or `code-reviewer` verification.

## Success Criteria

- [x] `DELETE /api/audit-logs` and `DELETE /api/audit-logs/:id` are completely removed from routes, controller, service, and model.
- [x] `GET /api/audit-logs/export/pdf` is accessible only to authenticated `OWNER` users (`401` unauthenticated, `403` `STAFF`).
- [x] All 8 period options (`this_month`, `1_month`, `2_months`, `6_months`, `1_year`, `2_years`, `3_years`, `custom`) resolve accurate date ranges (including month-end & leap-year safe clamping) and generate a valid downloadable `.pdf` (`%PDF-`) with table layout, headers, page numbers, empty-state handling, and `5,000`-row cap protection.
- [x] Export action writes `EXPORT_AUDIT_LOGS_PDF` to `audit_logs`.
- [x] All new TDD tests and all existing 140 backend tests pass with 0 failures.
- [x] `code-reviewer` approves the final diff before commit & push to `development`.

## Out of Scope (Deferred)

- **Frontend UI updates (`AuditLogsPage.vue`):** Removing the Delete/Clear buttons and adding the PDF Export period dropdown UI (separate frontend task).
- **CSV / Excel export formats:** Deferred to V2; V1 delivers PDF only as requested.
- **Async background job / email delivery for >5,000-row exports:** Deferred to V2; V1 caps synchronous export at `5,000` rows with a truncation warning.
- **Dead code `auditLogsService.createAuditLog`:** Unrelated to C2/PDF export; untouched per scope discipline.

## Open Questions

1. **New dependency (`pdfkit`):** Do you approve installing `pdfkit` (`npm install pdfkit`) to generate well-formatted multi-page PDF tables?
2. **Khmer Unicode in PDF:** Audit log data (`shop_name`, `user_name`, `details`) may contain Khmer text — should we support Khmer font rendering (e.g., bundling a lightweight Noto Sans Khmer / Kantumruy TTF font or loading a system font fallback), or is English/Latin font sufficient for V1?
3. **Preset semantics (`1_month` vs `this_month`):** Confirm you want:
   - `this_month` = 1st of current month → today
   - `1_month`, `2_months`, `6_months`, `1_year`, `2_years`, `3_years` = rolling last N months/years → today (e.g., on Dec 7, `1_month` = Nov 7 → Dec 7), and `custom` = `start_date` → `end_date` (max 3 years)?
4. **Max row cap:** Is a `5,000`-row synchronous PDF cap (with truncation notice in the PDF + headers) acceptable to prevent server memory exhaustion on 3-year exports?
