const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const express = require('express');
const jwt = require('jsonwebtoken');
const dotenv = require('dotenv');

// Stub dotenv.config so tests never read real .env secrets
const originalDotenvConfig = dotenv.config;
const originalJwtSecret = process.env.JWT_SECRET;
const originalNodeEnv = process.env.NODE_ENV;

dotenv.config = () => ({ parsed: {} });
process.env.JWT_SECRET = 'test-only-jwt-secret-placeholder';
process.env.NODE_ENV = 'test';

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalJwtSecret === undefined) {
        delete process.env.JWT_SECRET;
    } else {
        process.env.JWT_SECRET = originalJwtSecret;
    }
    if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
    } else {
        process.env.NODE_ENV = originalNodeEnv;
    }
});

const auditLogsRouter = require('../src/modules/audit-logs/audit-logs.route');
const auditLogsController = require('../src/modules/audit-logs/audit-logs.controller');
const auditLogsService = require('../src/modules/audit-logs/audit-logs.service');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');
const auditLogsValidation = require('../src/modules/audit-logs/audit-logs.validation');
const settingModel = require('../src/modules/settings/setting.model');
const { authenticate } = require('../src/middlewares/authenticate');
const rateLimiter = require('../src/middlewares/rate-limiter');
const validate = require('../src/middlewares/validate');
const notFound = require('../src/middlewares/not-found');
const errorHandler = require('../src/middlewares/error-handler');
const { connection: pool } = require('../src/config/db.config');

const extractPdfText = (pdfBuffer) => {
    const raw = pdfBuffer.toString('latin1');
    const lines = [];
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match;
    while ((match = streamRegex.exec(raw)) !== null) {
        const streamBytes = Buffer.from(match[1], 'latin1');
        let content;
        try {
            content = zlib.inflateSync(streamBytes).toString('latin1');
        } catch (_) {
            content = match[1];
        }
        const tjRegex = /\[([^\]]+)\]\s*TJ/g;
        let tjMatch;
        while ((tjMatch = tjRegex.exec(content)) !== null) {
            let decoded = '';
            const hexRegex = /<([0-9a-fA-F]+)>/g;
            let hexMatch;
            while ((hexMatch = hexRegex.exec(tjMatch[1])) !== null) {
                decoded += Buffer.from(hexMatch[1], 'hex').toString('latin1');
            }
            if (decoded) {
                lines.push(decoded);
            }
        }
    }
    return lines.join('\n');
};

const getRegisteredRoutes = (router) =>
    router.stack
        .filter((layer) => layer.route)
        .map((layer) => ({
            path: layer.route.path,
            methods: Object.keys(layer.route.methods)
                .filter((m) => layer.route.methods[m])
                .map((m) => m.toUpperCase())
                .sort(),
            stack: layer.route.stack
        }));

const runValidateQuery = (schema, query) => {
    const req = { query: { ...query }, params: {}, body: {} };
    let capturedError = null;
    validate(schema)(req, {}, (err) => {
        capturedError = err || null;
    });
    return { error: capturedError, query: req.query };
};

describe('Critical Finding C2: Audit Logs append-only hardening (DELETE removal)', () => {
    it('registers zero DELETE routes on audit-logs router', () => {
        const routes = getRegisteredRoutes(auditLogsRouter);
        const deleteRoutes = routes.filter((r) => r.methods.includes('DELETE'));
        assert.deepEqual(deleteRoutes, []);
    });

    it('keeps GET /audit-logs and GET /audit-logs/:id registered and OWNER-protected', () => {
        const routes = getRegisteredRoutes(auditLogsRouter);
        const listRoute = routes.find((r) => r.path === '/audit-logs' && r.methods.includes('GET'));
        const detailRoute = routes.find((r) => r.path === '/audit-logs/:id' && r.methods.includes('GET'));
        assert.ok(listRoute, 'Expected GET /audit-logs route to exist');
        assert.ok(detailRoute, 'Expected GET /audit-logs/:id route to exist');

        for (const [name, route] of [['GET /audit-logs', listRoute], ['GET /audit-logs/:id', detailRoute]]) {
            const handlers = route.stack.map((layer) => layer.handle);
            assert.equal(handlers[0], authenticate, `${name} must start with authenticate`);

            let staffErr = null;
            handlers[1]({ user: { id: 2, role: 'STAFF' } }, {}, (err) => { staffErr = err || null; });
            assert.ok(staffErr && staffErr.statusCode === 403, `${name} must reject STAFF with 403`);

            let ownerErr = 'not-called';
            handlers[1]({ user: { id: 1, role: 'OWNER' } }, {}, (err) => { ownerErr = err || null; });
            assert.equal(ownerErr, null, `${name} must allow OWNER`);
        }
    });

    it('removes deleteAuditLog / clearAuditLogs handlers from controller, service, and model while preserving insertAuditLog', () => {
        assert.equal(auditLogsController.deleteAuditLog, undefined);
        assert.equal(auditLogsController.clearAuditLogs, undefined);
        assert.equal(auditLogsService.deleteAuditLog, undefined);
        assert.equal(auditLogsService.clearAuditLogs, undefined);
        assert.equal(auditLogsModel.deleteAuditLogById, undefined);
        assert.equal(auditLogsModel.clearAllAuditLogs, undefined);
        assert.equal(typeof auditLogsModel.insertAuditLog, 'function');
    });
});

describe('Audit Logs PDF Export — Validation (exportAuditLogsPdfSchema)', () => {
    it('accepts all 7 preset periods (case-insensitive) plus optional filters', () => {
        const presets = ['this_month', '1_month', '2_months', '6_months', '1_year', '2_years', '3_years'];
        assert.deepEqual(
            [...auditLogsValidation.AUDIT_EXPORT_PERIODS],
            [...presets, 'custom']
        );

        for (const period of presets) {
            const { error, query } = runValidateQuery(auditLogsValidation.exportAuditLogsPdfSchema, {
                period: period.toUpperCase(),
                user_id: '5',
                action: 'CREATE_ORDER',
                table_name: 'orders',
                search: 'ORD-001'
            });
            assert.equal(error, null, `Expected preset "${period}" to pass validation, got: ${error?.message}`);
            assert.equal(query.period, period);
            assert.equal(query.user_id, 5);
            assert.equal(query.action, 'CREATE_ORDER');
            assert.equal(query.table_name, 'orders');
            assert.equal(query.search, 'ORD-001');
        }
    });

    it('accepts valid custom date ranges including same-day, leap-year 3-year boundary (1096 days), and ISO datetimes', () => {
        const validCases = [
            { period: 'custom', start_date: '2026-05-01', end_date: '2026-05-01' },
            { period: 'custom', start_date: '2023-01-01', end_date: '2026-01-01' },
            { period: 'CUSTOM', start_date: '2026-05-01T08:00:00', end_date: '2026-05-01T18:30:00' },
            { period: 'custom', start_date: '2024-02-29', end_date: '2024-03-01' }
        ];

        for (const input of validCases) {
            const { error, query } = runValidateQuery(auditLogsValidation.exportAuditLogsPdfSchema, input);
            assert.equal(error, null, `Expected valid custom range ${JSON.stringify(input)} to pass, got: ${error?.message}`);
            assert.equal(query.period, 'custom');
        }
    });

    it('rejects missing/invalid period, custom without dates, impossible calendar dates, start > end, span > 1096 days, and dates with non-custom presets', () => {
        const invalidCases = [
            {},
            { period: '5_years' },
            { period: 'all_time' },
            { period: 'custom' },
            { period: 'custom', start_date: '2026-01-01' },
            { period: 'custom', end_date: '2026-01-31' },
            { period: 'custom', start_date: '2026-02-30', end_date: '2026-03-01' },
            { period: 'custom', start_date: '2026', end_date: '2026-03-01' },
            { period: 'custom', start_date: 'not-a-date', end_date: '2026-03-01' },
            { period: 'custom', start_date: '2026-05-10', end_date: '2026-05-01' },
            { period: 'custom', start_date: '2026-05-01T18:00:00', end_date: '2026-05-01T08:00:00' },
            { period: 'custom', start_date: '2023-01-01', end_date: '2026-01-02' },
            { period: 'this_month', start_date: '2026-01-01' },
            { period: '1_month', end_date: '2026-01-31' },
            { period: '1_year', start_date: '2025-01-01', end_date: '2026-01-01' },
            { period: '1_month', user_id: -1 }
        ];

        for (const input of invalidCases) {
            const { error } = runValidateQuery(auditLogsValidation.exportAuditLogsPdfSchema, input);
            assert.ok(error, `Expected ${JSON.stringify(input)} to fail validation`);
            assert.equal(error.statusCode, 400);
        }
    });
});

describe('Audit Logs PDF Export — Date-Range Resolver (resolveAuditExportDateRange)', () => {
    it('resolves all 7 preset periods accurately in MySQL YYYY-MM-DD HH:mm:ss format', () => {
        const now = new Date(2026, 11, 7, 14, 22, 10); // 2026-12-07 14:22:10 local

        const expected = [
            ['this_month', 'This Month', '2026-12-01 00:00:00', '2026-12-07 23:59:59', '20261201', '20261207'],
            ['1_month', 'Last 1 Month', '2026-11-07 00:00:00', '2026-12-07 23:59:59', '20261107', '20261207'],
            ['2_months', 'Last 2 Months', '2026-10-07 00:00:00', '2026-12-07 23:59:59', '20261007', '20261207'],
            ['6_months', 'Last 6 Months', '2026-06-07 00:00:00', '2026-12-07 23:59:59', '20260607', '20261207'],
            ['1_year', 'Last 1 Year', '2025-12-07 00:00:00', '2026-12-07 23:59:59', '20251207', '20261207'],
            ['2_years', 'Last 2 Years', '2024-12-07 00:00:00', '2026-12-07 23:59:59', '20241207', '20261207'],
            ['3_years', 'Last 3 Years', '2023-12-07 00:00:00', '2026-12-07 23:59:59', '20231207', '20261207']
        ];

        for (const [period, label, startDate, endDate, startCompact, endCompact] of expected) {
            const resolved = auditLogsService.resolveAuditExportDateRange({ period, now });
            assert.equal(resolved.period, period);
            assert.equal(resolved.periodLabel, label);
            assert.equal(resolved.startDate, startDate);
            assert.equal(resolved.endDate, endDate);
            assert.equal(resolved.startDateCompact, startCompact);
            assert.equal(resolved.endDateCompact, endCompact);
        }
    });

    it('clamps month-end and leap-year dates safely without JS Date rollover', () => {
        // Mar 31, 2026 - 1 month -> Feb 28, 2026 (NOT Mar 3!)
        const mar31NonLeap = auditLogsService.resolveAuditExportDateRange({
            period: '1_month',
            now: new Date(2026, 2, 31, 10, 0, 0)
        });
        assert.equal(mar31NonLeap.startDate, '2026-02-28 00:00:00');
        assert.equal(mar31NonLeap.endDate, '2026-03-31 23:59:59');

        // Mar 31, 2028 (leap year) - 1 month -> Feb 29, 2028
        const mar31Leap = auditLogsService.resolveAuditExportDateRange({
            period: '1_month',
            now: new Date(2028, 2, 31, 10, 0, 0)
        });
        assert.equal(mar31Leap.startDate, '2028-02-29 00:00:00');
        assert.equal(mar31Leap.endDate, '2028-03-31 23:59:59');

        // May 31, 2026 - 1 month -> Apr 30, 2026
        const may31 = auditLogsService.resolveAuditExportDateRange({
            period: '1_month',
            now: new Date(2026, 4, 31, 10, 0, 0)
        });
        assert.equal(may31.startDate, '2026-04-30 00:00:00');

        // Feb 29, 2028 - 1 year -> Feb 28, 2027
        const leapYearMinus1 = auditLogsService.resolveAuditExportDateRange({
            period: '1_year',
            now: new Date(2028, 1, 29, 10, 0, 0)
        });
        assert.equal(leapYearMinus1.startDate, '2027-02-28 00:00:00');
        assert.equal(leapYearMinus1.endDate, '2028-02-29 23:59:59');

        // Jan 15, 2026 - 2 months -> Nov 15, 2025 (year boundary)
        const yearWrap = auditLogsService.resolveAuditExportDateRange({
            period: '2_months',
            now: new Date(2026, 0, 15, 9, 0, 0)
        });
        assert.equal(yearWrap.startDate, '2025-11-15 00:00:00');
        assert.equal(yearWrap.endDate, '2026-01-15 23:59:59');
    });

    it('resolves custom date ranges with inclusive end-of-day and enforces service-level defense-in-depth guards', () => {
        const customDateOnly = auditLogsService.resolveAuditExportDateRange({
            period: 'custom',
            startDate: '2026-01-10',
            endDate: '2026-01-20'
        });
        assert.equal(customDateOnly.period, 'custom');
        assert.equal(customDateOnly.periodLabel, 'Custom Range');
        assert.equal(customDateOnly.startDate, '2026-01-10 00:00:00');
        assert.equal(customDateOnly.endDate, '2026-01-20 23:59:59');
        assert.equal(customDateOnly.startDateCompact, '20260110');
        assert.equal(customDateOnly.endDateCompact, '20260120');

        const customDateTime = auditLogsService.resolveAuditExportDateRange({
            period: 'custom',
            startDate: '2026-01-10T09:15:30',
            endDate: '2026-01-10T17:45:00'
        });
        assert.equal(customDateTime.startDate, '2026-01-10 09:15:30');
        assert.equal(customDateTime.endDate, '2026-01-10 17:45:00');

        // Defense-in-depth errors when bypassing Joi
        assert.throws(
            () => auditLogsService.resolveAuditExportDateRange({ period: 'invalid' }),
            (err) => err.statusCode === 400
        );
        assert.throws(
            () => auditLogsService.resolveAuditExportDateRange({ period: 'custom', startDate: '2026-05-10', endDate: '2026-05-01' }),
            (err) => err.statusCode === 400
        );
        assert.throws(
            () => auditLogsService.resolveAuditExportDateRange({ period: 'custom', startDate: '2023-01-01', endDate: '2026-01-02' }),
            (err) => err.statusCode === 400
        );
        assert.throws(
            () => auditLogsService.resolveAuditExportDateRange({ period: '1_month', startDate: '2026-01-01' }),
            (err) => err.statusCode === 400
        );
    });
});

describe('Audit Logs PDF Export — Bounded Model Query (findAuditLogsForExport)', () => {
    it('executes parameterized SQL with all filters, deterministic DESC ordering, and hard LIMIT', async (t) => {
        const calls = [];
        t.mock.method(pool, 'query', async (sql, params) => {
            calls.push({ sql, params });
            return [[{ id: 42, action: 'CREATE_ORDER' }]];
        });

        const rows = await auditLogsModel.findAuditLogsForExport({
            userId: 7,
            action: 'CREATE_ORDER',
            tableName: 'orders',
            search: 'ORD-100',
            startDate: '2026-01-01 00:00:00',
            endDate: '2026-01-31 23:59:59',
            limit: 5000
        });

        assert.equal(rows.length, 1);
        assert.equal(calls.length, 1);
        assert.match(calls[0].sql, /FROM audit_logs al/i);
        assert.match(calls[0].sql, /AND al\.user_id = \?/i);
        assert.match(calls[0].sql, /AND al\.action = \?/i);
        assert.match(calls[0].sql, /AND al\.table_name = \?/i);
        assert.match(calls[0].sql, /AND al\.created_at >= \?/i);
        assert.match(calls[0].sql, /AND al\.created_at <= \?/i);
        assert.match(calls[0].sql, /ORDER BY al\.created_at DESC, al\.id DESC LIMIT \?/i);
        assert.equal(calls[0].params.at(-1), 5000);
        assert.equal(calls[0].params[0], 7);
        assert.equal(calls[0].params[1], 'CREATE_ORDER');
        assert.equal(calls[0].params[2], 'orders');
    });

    it('rejects non-positive or non-integer limits before querying DB', async (t) => {
        const queryMock = t.mock.method(pool, 'query', async () => [[]]);
        await assert.rejects(() => auditLogsModel.findAuditLogsForExport({ limit: 0 }), /limit/i);
        await assert.rejects(() => auditLogsModel.findAuditLogsForExport({ limit: -10 }), /limit/i);
        await assert.rejects(() => auditLogsModel.findAuditLogsForExport({ limit: 'abc' }), /limit/i);
        assert.equal(queryMock.mock.callCount(), 0);
    });
});

describe('Audit Logs PDF Export — Route Security, Ordering & Rate Limiting', () => {
    it('registers GET /audit-logs/export/pdf BEFORE GET /audit-logs/:id with authenticate, OWNER authorize, exportLimiter, validate, and controller', () => {
        const routes = getRegisteredRoutes(auditLogsRouter);
        const exportIdx = routes.findIndex((r) => r.path === '/audit-logs/export/pdf' && r.methods.includes('GET'));
        const byIdIdx = routes.findIndex((r) => r.path === '/audit-logs/:id' && r.methods.includes('GET'));

        assert.ok(exportIdx !== -1, 'Expected GET /audit-logs/export/pdf route to be registered');
        assert.ok(byIdIdx !== -1, 'Expected GET /audit-logs/:id route to be registered');
        assert.ok(exportIdx < byIdIdx, 'GET /audit-logs/export/pdf MUST be registered before GET /audit-logs/:id');

        const handlers = routes[exportIdx].stack.map((layer) => layer.handle);
        assert.equal(handlers.length, 5, 'Expected [authenticate, authorize(OWNER), exportLimiter, validate, exportAuditLogsPdf]');
        assert.equal(handlers[0], authenticate);
        assert.equal(typeof rateLimiter.exportLimiter, 'function');
        assert.equal(handlers[2], rateLimiter.exportLimiter);
        assert.equal(handlers[4], auditLogsController.exportAuditLogsPdf);

        // Verify authorize('OWNER') middleware blocks STAFF (403) and allows OWNER
        const authorizeMiddleware = handlers[1];
        let staffErr = null;
        authorizeMiddleware({ user: { id: 2, role: 'STAFF' } }, {}, (err) => {
            staffErr = err || null;
        });
        assert.ok(staffErr && staffErr.statusCode === 403, 'Expected STAFF to receive 403 Forbidden');

        let ownerErr = 'not-called';
        authorizeMiddleware({ user: { id: 1, role: 'OWNER' } }, {}, (err) => {
            ownerErr = err || null;
        });
        assert.equal(ownerErr, null, 'Expected OWNER to pass authorization');
    });
});

describe('Audit Logs PDF Export — PDF Builder (audit-logs.pdf.js)', () => {
    it('generates valid %PDF-1. buffers for normal, multi-page, empty, special-char, oversized-details, and truncated datasets', async () => {
        const { buildAuditLogsPdfBuffer } = require('../src/modules/audit-logs/audit-logs.pdf');

        // 1. Normal + edge-case rows (null user/record/ip, control chars, huge JSON details)
        const sampleLogs = [
            {
                id: 101,
                created_at: new Date(2026, 11, 7, 10, 15, 30),
                user_name: 'Shop Owner',
                user_email: 'owner@cafe.local',
                user_role: 'OWNER',
                action: 'CREATE_ORDER',
                table_name: 'orders',
                record_id: 501,
                ip_address: '127.0.0.1',
                details: JSON.stringify({ order_number: 'ORD-001', total: 12.5, note: 'Extra\x00shot\r\niced' })
            },
            {
                id: 102,
                created_at: '2026-12-07 11:00:00',
                user_name: null,
                user_email: null,
                user_role: null,
                action: 'SYSTEM_CLEANUP',
                table_name: 'audit_logs',
                record_id: null,
                ip_address: null,
                details: { payload: 'X'.repeat(6000) }
            }
        ];

        const normalBuf = await buildAuditLogsPdfBuffer({
            logs: sampleLogs,
            totalCount: 2,
            exportedCount: 2,
            truncated: false,
            maxRows: 5000,
            period: 'this_month',
            periodLabel: 'This Month',
            startDate: '2026-12-01 00:00:00',
            endDate: '2026-12-07 23:59:59',
            filters: { action: 'CREATE_ORDER' },
            exportedBy: { id: 1, name: 'Owner', email: 'owner@cafe.local' },
            shopSettings: { shop_name: 'Aroma Cafe', address: 'Phnom Penh', phone: '012-345-678' },
            generatedAt: new Date(2026, 11, 7, 12, 0, 0)
        });
        assert.ok(Buffer.isBuffer(normalBuf));
        assert.ok(normalBuf.length > 500);
        assert.ok(normalBuf.subarray(0, 7).toString('ascii').startsWith('%PDF-1.'));
        assert.ok(normalBuf.subarray(-32).toString('ascii').includes('%%EOF'));

        // 2. Empty dataset -> still valid PDF
        const emptyBuf = await buildAuditLogsPdfBuffer({
            logs: [],
            totalCount: 0,
            exportedCount: 0,
            truncated: false,
            maxRows: 5000,
            period: '1_month',
            periodLabel: 'Last 1 Month',
            startDate: '2026-11-07 00:00:00',
            endDate: '2026-12-07 23:59:59',
            filters: {},
            exportedBy: null,
            shopSettings: null,
            generatedAt: new Date(2026, 11, 7, 12, 0, 0)
        });
        assert.ok(Buffer.isBuffer(emptyBuf));
        assert.ok(emptyBuf.subarray(0, 7).toString('ascii').startsWith('%PDF-1.'));

        // 3. Multi-page + truncated dataset (>45 rows) -> spans multiple pages cleanly
        const manyLogs = Array.from({ length: 50 }, (_, idx) => ({
            id: 1000 + idx,
            created_at: '2026-12-07 09:00:00',
            user_name: `Cashier ${idx}`,
            user_role: 'STAFF',
            action: 'UPDATE_ORDER',
            table_name: 'orders',
            record_id: 2000 + idx,
            ip_address: '10.0.0.5',
            details: JSON.stringify({ step: idx, amount: 4.75 })
        }));
        const multiBuf = await buildAuditLogsPdfBuffer({
            logs: manyLogs,
            totalCount: 6500,
            exportedCount: 50,
            truncated: true,
            maxRows: 5000,
            period: '3_years',
            periodLabel: 'Last 3 Years',
            startDate: '2023-12-07 00:00:00',
            endDate: '2026-12-07 23:59:59',
            filters: {},
            exportedBy: { id: 1, name: 'Owner' },
            shopSettings: { shop_name: 'Aroma Cafe' },
            generatedAt: new Date(2026, 11, 7, 12, 0, 0)
        });
        assert.ok(Buffer.isBuffer(multiBuf));
        assert.ok(multiBuf.subarray(0, 7).toString('ascii').startsWith('%PDF-1.'));
        // Multi-page PDF must contain /Count >= 2 in page tree
        const pdfAscii = multiBuf.toString('latin1');
        const countMatch = pdfAscii.match(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/);
        assert.ok(countMatch && Number(countMatch[1]) >= 2, `Expected multi-page PDF (>=2 pages), got: ${countMatch?.[1]}`);
    });
});

describe('Audit Logs PDF Export — Service & Controller', () => {
    it('auditLogsService.exportAuditLogsPdf enforces MAX_EXPORT_ROWS cap, computes truncated flag, falls back if settings fail, and writes non-blocking EXPORT_AUDIT_LOGS_PDF audit log', async (t) => {
        const findArgs = [];
        const auditInserts = [];
        let mockTotal = 5001;
        let settingsThrow = false;
        let auditThrow = false;

        t.mock.method(auditLogsModel, 'findAuditLogsForExport', async (args) => {
            findArgs.push(args);
            return [
                {
                    id: 1,
                    created_at: '2026-12-07 10:00:00',
                    user_name: 'Owner',
                    user_role: 'OWNER',
                    action: 'LOGIN',
                    table_name: 'users',
                    record_id: 1,
                    ip_address: '127.0.0.1',
                    details: null
                }
            ];
        });
        t.mock.method(auditLogsModel, 'countAuditLogs', async () => mockTotal);
        t.mock.method(settingModel, 'findSettings', async () => {
            if (settingsThrow) throw new Error('settings unavailable');
            return { shop_name: 'Test Cafe', address: 'St 1', phone: '010' };
        });
        t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
            auditInserts.push(payload);
            if (auditThrow) throw new Error('audit insert transient error');
            return 99;
        });
        const consoleErrMock = t.mock.method(console, 'error', () => {});

        // 1. Truncated export (totalCount = 5001 > 5000)
        const now = new Date(2026, 11, 7, 14, 0, 0);
        const result1 = await auditLogsService.exportAuditLogsPdf({
            query: { period: '6_months', action: 'LOGIN', search: 'Owner' },
            exportedBy: { id: 1, name: 'Owner', email: 'owner@cafe.local' },
            ipAddress: '192.168.1.10',
            now
        });

        assert.equal(findArgs[0].limit, auditLogsService.MAX_EXPORT_ROWS);
        assert.equal(findArgs[0].startDate, '2026-06-07 00:00:00');
        assert.equal(findArgs[0].endDate, '2026-12-07 23:59:59');
        assert.equal(result1.filename, 'audit-logs-6_months-20260607-to-20261207.pdf');
        assert.equal(result1.totalCount, 5001);
        assert.equal(result1.exportedCount, 1);
        assert.equal(result1.truncated, true);
        assert.ok(Buffer.isBuffer(result1.buffer));
        assert.ok(result1.buffer.subarray(0, 7).toString('ascii').startsWith('%PDF-1.'));

        assert.equal(auditInserts.length, 1);
        assert.equal(auditInserts[0].action, 'EXPORT_AUDIT_LOGS_PDF');
        assert.equal(auditInserts[0].tableName, 'audit_logs');
        assert.equal(auditInserts[0].userId, 1);
        assert.equal(auditInserts[0].ipAddress, '192.168.1.10');
        assert.equal(auditInserts[0].details.period, '6_months');
        assert.equal(auditInserts[0].details.truncated, true);
        assert.equal(auditInserts[0].details.total_count, 5001);

        // 2. Boundary non-truncated (totalCount = 5000), settings failure + audit failure non-blocking
        mockTotal = 5000;
        settingsThrow = true;
        auditThrow = true;
        const result2 = await auditLogsService.exportAuditLogsPdf({
            query: { period: 'this_month' },
            exportedBy: { id: 1, name: 'Owner' },
            ipAddress: '127.0.0.1',
            now
        });
        assert.equal(result2.truncated, false);
        assert.ok(Buffer.isBuffer(result2.buffer));
        assert.equal(consoleErrMock.mock.callCount(), 1);
    });

    it('auditLogsController.exportAuditLogsPdf sets security/export headers, sanitizes filename, streams PDF buffer, and forwards errors', async (t) => {
        const fakePdf = Buffer.from('%PDF-1.4\n%%EOF');
        let serviceError = null;
        t.mock.method(auditLogsService, 'exportAuditLogsPdf', async () => {
            if (serviceError) throw serviceError;
            return {
                buffer: fakePdf,
                filename: 'audit-logs-1_year-20251207-to-20261207.pdf\r\nX-Evil: 1',
                totalCount: 120,
                exportedCount: 120,
                truncated: false
            };
        });

        const headers = {};
        let statusCode = null;
        let sentBody = null;
        const res = {
            setHeader: (k, v) => { headers[k] = v; },
            status: (code) => {
                statusCode = code;
                return { send: (body) => { sentBody = body; } };
            }
        };

        let nextErr = null;
        await auditLogsController.exportAuditLogsPdf(
            { query: { period: '1_year' }, user: { id: 1, role: 'OWNER' }, ip: '127.0.0.1' },
            res,
            (err) => { nextErr = err; }
        );

        assert.equal(nextErr, null);
        assert.equal(statusCode, 200);
        assert.deepEqual(sentBody, fakePdf);
        assert.equal(headers['Content-Type'], 'application/pdf');
        assert.equal(headers['Cache-Control'], 'no-store');
        assert.equal(headers['X-Content-Type-Options'], 'nosniff');
        assert.equal(headers['Content-Length'], fakePdf.length);
        assert.equal(headers['X-Audit-Export-Total'], '120');
        assert.equal(headers['X-Audit-Export-Count'], '120');
        assert.equal(headers['X-Audit-Export-Truncated'], 'false');
        assert.ok(!/[\r\n]/.test(headers['Content-Disposition']), 'Content-Disposition must strip CR/LF');
        assert.match(headers['Content-Disposition'], /^attachment; filename="[a-zA-Z0-9._-]+"$/);
        assert.match(headers['Access-Control-Expose-Headers'], /Content-Disposition/);
        assert.match(headers['Access-Control-Expose-Headers'], /X-Audit-Export-Truncated/);

        // Error forwarding
        serviceError = new Error('DB_DOWN');
        await auditLogsController.exportAuditLogsPdf(
            { query: { period: '1_year' }, user: { id: 1, role: 'OWNER' }, ip: '127.0.0.1' },
            res,
            (err) => { nextErr = err; }
        );
        assert.equal(nextErr?.message, 'DB_DOWN');
    });

    it('sanitizes path traversal and preserves .pdf suffix in Content-Disposition', async (t) => {
        const fakePdf = Buffer.from('%PDF-1.4\n%%EOF');
        t.mock.method(auditLogsService, 'exportAuditLogsPdf', async () => ({
            buffer: fakePdf,
            filename: '../../evil\r\nfilename',
            totalCount: 1,
            exportedCount: 1,
            truncated: false
        }));

        const headers = {};
        const res = {
            setHeader: (k, v) => { headers[k] = v; },
            status: () => ({ send: () => {} })
        };

        await auditLogsController.exportAuditLogsPdf(
            { query: { period: '1_month' }, user: { id: 1, role: 'OWNER' }, ip: '127.0.0.1' },
            res,
            (err) => { assert.ifError(err); }
        );

        assert.ok(!headers['Content-Disposition'].includes('..'), 'Filename must not contain ..');
        assert.match(headers['Content-Disposition'], /^attachment; filename="[a-zA-Z0-9][a-zA-Z0-9._-]*\.pdf"$/);
    });

    it('clamps totalCount >= exportedCount under concurrent count race and accepts numeric now timestamp', async (t) => {
        t.mock.method(auditLogsModel, 'findAuditLogsForExport', async () => [
            { id: 1, created_at: '2026-12-07 10:00:00', action: 'LOGIN', table_name: 'users' },
            { id: 2, created_at: '2026-12-07 10:01:00', action: 'LOGIN', table_name: 'users' },
            { id: 3, created_at: '2026-12-07 10:02:00', action: 'LOGIN', table_name: 'users' },
            { id: 4, created_at: '2026-12-07 10:03:00', action: 'LOGIN', table_name: 'users' },
            { id: 5, created_at: '2026-12-07 10:04:00', action: 'LOGIN', table_name: 'users' }
        ]);
        t.mock.method(auditLogsModel, 'countAuditLogs', async () => 3);
        t.mock.method(settingModel, 'findSettings', async () => null);
        t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

        const result = await auditLogsService.exportAuditLogsPdf({
            query: { period: 'this_month' },
            exportedBy: { id: 1, name: 'Owner' },
            ipAddress: '127.0.0.1',
            now: Date.UTC(2026, 11, 7, 10, 0, 0)
        });
        assert.equal(result.exportedCount, 5);
        assert.equal(result.totalCount, 5);
        assert.equal(result.truncated, false);
    });
});

describe('Audit Logs PDF Export — Extended QA Edge Cases (TZ, Years, HPP, PDF Content & Helpers)', () => {
    it('validates timezone offsets, space-separated datetimes, fractional seconds, years < 1000, leap centuries, and filter/HPP bounds', () => {
        const validInputs = [
            { period: 'custom', start_date: '2026-05-01T08:00:00Z', end_date: '2026-05-01T18:00:00Z' },
            { period: 'custom', start_date: '2026-05-01T10:00:00+07:00', end_date: '2026-05-01T04:00:00Z' },
            { period: 'custom', start_date: '2026-05-01T08:00:00+0700', end_date: '2026-05-01T10:00:00-05:00' },
            { period: 'custom', start_date: '2026-05-01 08:00:00', end_date: '2026-05-01 18:00:00' },
            { period: 'custom', start_date: '2026-05-01T08:00', end_date: '2026-05-01T18:00' },
            { period: 'custom', start_date: '2026-05-01T08:00:00.123Z', end_date: '2026-05-01T08:00:00.456Z' },
            { period: 'custom', start_date: '2000-02-29', end_date: '2000-03-01' },
            { period: 'custom', start_date: '2023-01-01T00:00:00', end_date: '2026-01-01T23:59:59' },
            { period: 'custom', start_date: '2023-01-01T00:00:00.000Z', end_date: '2026-01-01T23:59:59.999Z' }
        ];
        for (const input of validInputs) {
            const { error } = runValidateQuery(auditLogsValidation.exportAuditLogsPdfSchema, input);
            assert.equal(error, null, `Expected valid input ${JSON.stringify(input)} to pass, got: ${error?.message}`);
        }

        const invalidInputs = [
            { period: 'custom', start_date: '0000-01-01', end_date: '0000-01-02' },
            { period: 'custom', start_date: '0050-01-01', end_date: '0050-01-02' },
            { period: 'custom', start_date: '0999-12-31', end_date: '1000-01-01' },
            { period: 'custom', start_date: '1900-02-29', end_date: '1900-03-01' },
            { period: 'custom', start_date: '2026-05-01T24:00:00', end_date: '2026-05-02T00:00:00' },
            { period: 'custom', start_date: '2026-05-01T08:00:00+24:00', end_date: '2026-05-02T00:00:00Z' },
            { period: 'custom', start_date: '2026-05-01T08:00:00-25:00', end_date: '2026-05-02T00:00:00Z' },
            { period: 'custom', start_date: '2026-05-01T08:00:00+07:60', end_date: '2026-05-02T00:00:00Z' },
            { period: 'custom', start_date: '2026-05-01T05:00:00Z', end_date: '2026-05-01T11:00:00+07:00' },
            { period: 'custom', start_date: '2026-05-01T10:00:00.500Z', end_date: '2026-05-01T10:00:00.200Z' },
            { period: 'custom', start_date: '2023-01-01T00:00:00', end_date: '2026-01-02T00:00:00' },
            { period: ' CUSTOM ' },
            { period: 'custom', start_date: ['2026-01-01', '2026-01-02'], end_date: '2026-01-03' },
            { period: '1_month', user_id: 0 },
            { period: '1_month', user_id: 1.5 },
            { period: '1_month', user_id: 'abc' },
            { period: '1_month', action: 'A'.repeat(101) },
            { period: '1_month', table_name: 't'.repeat(65) },
            { period: '1_month', search: 's'.repeat(151) }
        ];
        for (const input of invalidInputs) {
            const { error } = runValidateQuery(auditLogsValidation.exportAuditLogsPdfSchema, input);
            assert.ok(error && error.statusCode === 400, `Expected ${JSON.stringify(input)} to fail with 400`);
        }
    });

    it('handles additional preset boundaries and invalid now date', () => {
        const firstOfMonth = auditLogsService.resolveAuditExportDateRange({
            period: 'this_month',
            now: new Date(2026, 11, 1, 0, 5, 0)
        });
        assert.equal(firstOfMonth.startDate, '2026-12-01 00:00:00');
        assert.equal(firstOfMonth.endDate, '2026-12-01 23:59:59');

        assert.equal(
            auditLogsService.resolveAuditExportDateRange({ period: '2_months', now: new Date(2026, 0, 31) }).startDate,
            '2025-11-30 00:00:00'
        );
        assert.equal(
            auditLogsService.resolveAuditExportDateRange({ period: '6_months', now: new Date(2026, 7, 31) }).startDate,
            '2026-02-28 00:00:00'
        );
        assert.equal(
            auditLogsService.resolveAuditExportDateRange({ period: '6_months', now: new Date(2028, 7, 31) }).startDate,
            '2028-02-29 00:00:00'
        );
        assert.equal(
            auditLogsService.resolveAuditExportDateRange({ period: '3_years', now: new Date(2024, 1, 29) }).startDate,
            '2021-02-28 00:00:00'
        );

        assert.throws(
            () => auditLogsService.resolveAuditExportDateRange({ period: '1_month', now: 'not-a-date' }),
            (err) => err.statusCode === 400
        );
    });

    it('model findAuditLogsForExport rejects undefined, null, boolean, float, Infinity, and > MAX_EXPORT_ROWS limits', async (t) => {
        const queryMock = t.mock.method(pool, 'query', async () => [[]]);
        for (const badLimit of [undefined, null, true, false, 1.5, Infinity, auditLogsService.MAX_EXPORT_ROWS + 1]) {
            await assert.rejects(
                () => auditLogsModel.findAuditLogsForExport({ limit: badLimit }),
                /limit/i
            );
        }
        assert.equal(queryMock.mock.callCount(), 0);
    });

    it('PDF helpers safely handle circular objects, toJSON() => undefined, malformed/huge JSON, control chars, and UTC ISO timestamps', async () => {
        const {
            sanitizePdfText,
            formatDetailsSummary,
            formatTimestamp,
            buildAuditLogsPdfBuffer
        } = require('../src/modules/audit-logs/audit-logs.pdf');

        // sanitizePdfText
        assert.equal(sanitizePdfText(null), '-');
        assert.equal(sanitizePdfText('   \x00\x1F\x7F  '), '-');
        assert.equal(sanitizePdfText('hello\r\n\tworld', 20), 'hello world');
        assert.equal(sanitizePdfText('abcdefghij', 7), 'abcd...');

        // formatDetailsSummary: toJSON returning undefined (nested & top-level)
        const nestedUndefToJson = { bad: { toJSON: () => undefined }, ok: 42 };
        const renderedNested = formatDetailsSummary(nestedUndefToJson);
        assert.match(renderedNested, /ok=42/);

        const topUndefToJson = { toJSON: () => undefined };
        assert.equal(typeof formatDetailsSummary(topUndefToJson), 'string');

        // Circular object & circular array
        const circObj = { a: 1 };
        circObj.self = circObj;
        assert.match(formatDetailsSummary(circObj), /a=1/);

        const circArr = [];
        circArr.push(circArr);
        assert.equal(typeof formatDetailsSummary(circArr), 'string');

        // Malformed JSON, >10KB JSON, empty object/array
        assert.equal(formatDetailsSummary('{"broken":'), '{"broken":');
        const hugeJson = JSON.stringify({ key: 'A'.repeat(12000) });
        assert.ok(formatDetailsSummary(hugeJson, 100).length <= 100);
        assert.equal(formatDetailsSummary({}), '-');
        assert.equal(formatDetailsSummary([]), '[]');

        // formatTimestamp converts UTC ISO Z strings to local server time (matching Date input)
        const isoUtc = '2026-12-07T03:00:00.000Z';
        assert.equal(formatTimestamp(isoUtc), formatTimestamp(new Date(isoUtc)));

        // Verify actual rendered text in inflated PDF streams
        const emptyPdf = await buildAuditLogsPdfBuffer({
            logs: [],
            totalCount: 0,
            exportedCount: 0,
            truncated: false,
            period: '1_month',
            periodLabel: 'Last 1 Month',
            startDate: '2026-11-07 00:00:00',
            endDate: '2026-12-07 23:59:59'
        });
        const emptyText = extractPdfText(emptyPdf);
        assert.match(emptyText, /No audit logs found for the selected period\./);
        assert.match(emptyText, /Page 1 of 1/);

        const manyLogs = Array.from({ length: 45 }, (_, i) => ({
            id: i + 1,
            created_at: '2026-12-07 10:00:00',
            user_name: 'Owner',
            user_role: 'OWNER',
            action: 'LOGIN',
            table_name: 'users',
            record_id: 1,
            ip_address: '127.0.0.1',
            details: { n: i }
        }));
        const truncPdf = await buildAuditLogsPdfBuffer({
            logs: manyLogs,
            totalCount: 6500,
            exportedCount: 45,
            truncated: true,
            maxRows: 5000,
            period: '3_years',
            periodLabel: 'Last 3 Years',
            startDate: '2023-12-07 00:00:00',
            endDate: '2026-12-07 23:59:59'
        });
        const truncText = extractPdfText(truncPdf);
        assert.match(truncText, /Notice: Results truncated/);
        assert.match(truncText, /Page 1 of 2/);
        assert.match(truncText, /Page 2 of 2/);

        // Single-line bounded text (long shop name, exportedBy, all 4 filters, control-char record_id)
        // must truncate on line 1 with ellipsis (never wrap/overlap or spill onto a second page)
        const longHeaderPdf = await buildAuditLogsPdfBuffer({
            logs: [
                {
                    id: 1,
                    created_at: '2026-12-07 10:00:00',
                    user_name: 'Owner',
                    user_role: 'OWNER',
                    action: 'LOGIN',
                    table_name: 'orders',
                    record_id: '\x00\x1F',
                    ip_address: '127.0.0.1',
                    details: null
                }
            ],
            totalCount: 1,
            exportedCount: 1,
            truncated: false,
            period: 'custom',
            periodLabel: 'Custom Range',
            startDate: '2026-01-01 00:00:00',
            endDate: '2026-12-07 23:59:59',
            filters: {
                userId: 99,
                action: 'VERY_LONG_ACTION_NAME_FOR_LAYOUT_BOUNDARY_CHECK',
                tableName: 'product_variants_and_inventory_history',
                search: 'extremely long search query string intended to exceed metadata box width'
            },
            exportedBy: {
                id: 1,
                name: 'Very Long Shop Owner Full Display Name Here',
                email: 'very.long.owner.email.address.for.testing@specialty-coffee-pos.example.com'
            },
            shopSettings: {
                shop_name: `SHOP_${'A'.repeat(75)}`,
                address: `ADDR_${'B'.repeat(115)}`,
                phone: '012-345-6789'
            }
        });
        const longHeaderText = extractPdfText(longHeaderPdf);
        const decodedLines = longHeaderText.split('\n');
        assert.match(longHeaderText, /Page 1 of 1/);
        assert.ok(!/Page 1 of 2/.test(longHeaderText), 'Single-row PDF with long header text must remain 1 page');
        // 80-char shop_name (header + footer) and 120-char address must truncate on line 1 (no wrapped continuation lines)
        const wrappedShopLines = decodedLines.filter((line) => /^A{5,}$/.test(line));
        const wrappedAddrLines = decodedLines.filter((line) => /^B{5,}/.test(line));
        assert.equal(wrappedShopLines.length, 0, `shop_name wrapped onto extra lines: ${JSON.stringify(wrappedShopLines)}`);
        assert.equal(wrappedAddrLines.length, 0, `address wrapped onto extra lines: ${JSON.stringify(wrappedAddrLines)}`);
        const shopHeaderLine = decodedLines.find((line) => line.startsWith('SHOP_A'));
        assert.ok(shopHeaderLine && shopHeaderLine.length < 80, `Expected PDFKit to truncate 80-char shop_name, got: ${shopHeaderLine}`);
        // Control-char-only record_id must not render dangling "orders #"
        assert.ok(!/orders #/.test(longHeaderText), 'Control-char-only record_id must not leave dangling "#"');

        // logs: null must not throw synchronously
        const nullLogsPdf = await buildAuditLogsPdfBuffer({ logs: null });
        assert.ok(Buffer.isBuffer(nullLogsPdf));
        assert.match(extractPdfText(nullLogsPdf), /No audit logs found for the selected period\./);
    });
});

describe('Audit Logs C2 & PDF Export — Express HTTP Integration & Rate Limiting', () => {
    it('enforces 404 on removed DELETE endpoints, 401/403 RBAC, 200 PDF dispatch (not :id), GET /:id JSON, and 429 exportLimiter', async (t) => {
        const usersById = {
            1: { id: 1, name: 'Active Owner', email: 'owner@cafe.local', role: 'OWNER', is_active: 1, token_version: 1, session_id: 101, session_revoked_at: null, session_expired: 0 },
            2: { id: 2, name: 'Cashier Staff', email: 'staff@cafe.local', role: 'STAFF', is_active: 1, token_version: 1, session_id: 102, session_revoked_at: null, session_expired: 0 },
            3: { id: 3, name: 'Inactive Owner', email: 'inactive@cafe.local', role: 'OWNER', is_active: 0, token_version: 1, session_id: 103, session_revoked_at: null, session_expired: 0 },
            9999: { id: 9999, name: 'RateLimit Owner', email: 'rl@cafe.local', role: 'OWNER', is_active: 1, token_version: 1, session_id: 10099, session_revoked_at: null, session_expired: 0 }
        };
        let byIdQueryCalls = 0;

        t.mock.method(pool, 'query', async (sql, params) => {
            if (/FROM users u[\s\S]*WHERE u\.id = \?/i.test(sql)) {
                const user = usersById[params[1]];
                if (!user) return [[]];
                const sessionMatches = Number(user.session_id) === Number(params[0]);
                return [[{
                    ...user,
                    session_id: sessionMatches ? user.session_id : null,
                    session_revoked_at: sessionMatches ? user.session_revoked_at : null,
                    session_expired: sessionMatches ? user.session_expired : null
                }]];
            }
            if (/WHERE al\.id = \?/i.test(sql)) {
                byIdQueryCalls += 1;
                return [[{ id: params[0], action: 'LOGIN', table_name: 'users', created_at: '2026-12-07 10:00:00' }]];
            }
            if (/SELECT COUNT\(\*\) AS total/i.test(sql)) {
                return [[{ total: 1 }]];
            }
            if (/FROM audit_logs al/i.test(sql)) {
                return [[{ id: 10, user_id: 1, user_name: 'Active Owner', user_role: 'OWNER', action: 'LOGIN', table_name: 'users', record_id: 1, details: '{"ok":true}', ip_address: '127.0.0.1', created_at: '2026-12-07 10:00:00' }]];
            }
            if (/INSERT INTO audit_logs/i.test(sql)) {
                return [{ insertId: 77 }];
            }
            return [[]];
        });
        t.mock.method(settingModel, 'findSettings', async () => ({ shop_name: 'Integration Cafe' }));

        const app = express();
        app.use('/api', auditLogsRouter);
        app.use(notFound);
        app.use(errorHandler);

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        const baseUrl = `http://127.0.0.1:${port}`;

        const signToken = (id, expiresIn = '1h') =>
            jwt.sign({ id, tv: 1, sid: 100 + id }, process.env.JWT_SECRET, { expiresIn });

        try {
            const ownerToken = signToken(1);
            const staffToken = signToken(2);
            const inactiveOwnerToken = signToken(3);
            const expiredToken = signToken(1, '-1s');
            const rateLimitOwnerToken = signToken(9999);

            // 1. C2: DELETE endpoints return 404 even for valid OWNER
            const delAllRes = await fetch(`${baseUrl}/api/audit-logs`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${ownerToken}` }
            });
            assert.equal(delAllRes.status, 404);

            const delOneRes = await fetch(`${baseUrl}/api/audit-logs/1`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${ownerToken}` }
            });
            assert.equal(delOneRes.status, 404);

            // 2. Unauthenticated / invalid / expired JWT -> 401
            const noAuthRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month`);
            assert.equal(noAuthRes.status, 401);

            const badJwtRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month`, {
                headers: { Authorization: 'Bearer not-a-valid-jwt' }
            });
            assert.equal(badJwtRes.status, 401);

            const expiredRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month`, {
                headers: { Authorization: `Bearer ${expiredToken}` }
            });
            assert.equal(expiredRes.status, 401);

            // 3. Deactivated OWNER & STAFF -> 403
            const inactiveRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month`, {
                headers: { Authorization: `Bearer ${inactiveOwnerToken}` }
            });
            assert.equal(inactiveRes.status, 403);

            const staffRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month`, {
                headers: { Authorization: `Bearer ${staffToken}` }
            });
            assert.equal(staffRes.status, 403);

            // 3b. Invalid query params -> 400 JSON (never leaks application/pdf content-type)
            const invalidPeriodRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=invalid_range`, {
                headers: { Authorization: `Bearer ${ownerToken}` }
            });
            assert.equal(invalidPeriodRes.status, 400);
            assert.match(invalidPeriodRes.headers.get('content-type') || '', /application\/json/i);
            const invalidPeriodBody = await invalidPeriodRes.json();
            assert.equal(invalidPeriodBody.success, false);

            // 4. Valid OWNER export with empty start_date/end_date query strings -> 200 PDF, does NOT match :id
            const pdfRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month&start_date=&end_date=`, {
                headers: { Authorization: `Bearer ${ownerToken}` }
            });
            assert.equal(pdfRes.status, 200);
            assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
            assert.equal(pdfRes.headers.get('cache-control'), 'no-store');
            assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(pdfRes.headers.get('x-audit-export-total'), '1');
            assert.equal(pdfRes.headers.get('x-audit-export-count'), '1');
            assert.equal(pdfRes.headers.get('x-audit-export-truncated'), 'false');
            const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
            assert.ok(pdfBytes.subarray(0, 7).toString('ascii').startsWith('%PDF-1.'));
            assert.equal(byIdQueryCalls, 0, '/audit-logs/export/pdf must NOT route to /:id');

            // 5. GET /api/audit-logs/1 still routes to getAuditLogById
            const byIdRes = await fetch(`${baseUrl}/api/audit-logs/1`, {
                headers: { Authorization: `Bearer ${ownerToken}` }
            });
            assert.equal(byIdRes.status, 200);
            const byIdBody = await byIdRes.json();
            assert.equal(byIdBody.success, true);
            assert.equal(byIdQueryCalls, 1);

            // 6. exportLimiter blocks 21st request for the same OWNER with 429
            for (let i = 0; i < 20; i++) {
                const okRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month`, {
                    headers: { Authorization: `Bearer ${rateLimitOwnerToken}` }
                });
                assert.equal(okRes.status, 200, `Expected export #${i + 1} to succeed`);
            }
            const limitedRes = await fetch(`${baseUrl}/api/audit-logs/export/pdf?period=this_month`, {
                headers: { Authorization: `Bearer ${rateLimitOwnerToken}` }
            });
            assert.equal(limitedRes.status, 429);
            const limitedBody = await limitedRes.json();
            assert.equal(limitedBody.success, false);
            assert.match(limitedBody.message, /Too many export requests/i);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
