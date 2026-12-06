const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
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

const { connection: pool } = require('../src/config/db.config');
const shiftModel = require('../src/modules/shifts/shift.model');
const shiftService = require('../src/modules/shifts/shift.service');
const orderModel = require('../src/modules/orders/order.model');
const orderService = require('../src/modules/orders/order.service');
const paymentModel = require('../src/modules/payments/payment.model');
const paymentService = require('../src/modules/payments/payment.service');
const expenseModel = require('../src/modules/expenses/expense.model');
const expenseService = require('../src/modules/expenses/expense.service');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

const createTrackedTxConnection = ({
    events = [],
    beginTransactionError = null,
    rollbackError = null
} = {}) => {
    const conn = {
        beginCount: 0,
        commitCount: 0,
        rollbackCount: 0,
        releaseCount: 0,
        async beginTransaction() {
            conn.beginCount += 1;
            events.push('beginTransaction');
            if (beginTransactionError) {
                throw beginTransactionError;
            }
        },
        async query(sql) {
            if (String(sql).includes('GET_LOCK')) {
                events.push('GET_LOCK');
                return [[{ acquired: 1 }]];
            }
            if (String(sql).includes('RELEASE_LOCK')) {
                events.push('RELEASE_LOCK');
            }
            return [[]];
        },
        async commit() {
            conn.commitCount += 1;
            events.push('commit');
        },
        async rollback() {
            conn.rollbackCount += 1;
            events.push('rollback');
            if (rollbackError) {
                throw rollbackError;
            }
        },
        release() {
            conn.releaseCount += 1;
            events.push('release');
        }
    };
    return conn;
};

const sampleSummary = () => ({
    orders: { paid_orders_count: 1, total_sales_usd: 10, open_orders_count: 0, cancelled_orders_count: 0 },
    payments: [{ method: 'CASH', currency: 'USD', total_amount: 10, total_received_amount: 15, total_change_usd: 5, total_change_khr: 0 }],
    expenses: [{ payment_method: 'CASH', currency: 'USD', total_amount: 2 }],
    refunds: [{ method: 'CASH', currency: 'KHR', total_amount: 4000 }]
});

describe('Critical Finding #6: closeShift transaction + FOR UPDATE lock & serialized shift writers', () => {
    describe('SQL row-locking contracts (shifts & expenses)', () => {
        it('shiftModel.findShiftForUpdate projects all 7 locked-row columns + DOUBLE casts with LIMIT 1 FOR UPDATE', async () => {
            assert.equal(typeof shiftModel.findShiftForUpdate, 'function');
            const queries = [];
            const fakeRow = {
                id: 10,
                user_id: 2,
                opened_at: '2026-12-06 08:00:00',
                opening_cash_usd: 50,
                opening_cash_khr: 100000,
                status: 'OPEN',
                note: 'Morning'
            };
            const fakeConn = {
                async query(sql, params) {
                    queries.push({ sql, params });
                    return [[fakeRow]];
                }
            };

            const row = await shiftModel.findShiftForUpdate(10, fakeConn);
            assert.deepEqual(row, fakeRow);
            assert.equal(queries.length, 1);
            assert.match(
                queries[0].sql,
                /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+shifts\s+WHERE\s+id\s*=\s*\?\s+LIMIT\s+1\s+FOR\s+UPDATE\s*$/i
            );
            const projection = queries[0].sql.match(/SELECT\s+([\s\S]+?)\s+FROM\s+shifts/i)[1];
            for (const col of [
                /\bid\b/,
                /\buser_id\b/,
                /\bopened_at\b/,
                /CAST\s*\(\s*opening_cash_usd\s+AS\s+DOUBLE\s*\)\s+AS\s+opening_cash_usd/i,
                /CAST\s*\(\s*opening_cash_khr\s+AS\s+DOUBLE\s*\)\s+AS\s+opening_cash_khr/i,
                /\bstatus\b/,
                /\bnote\b/
            ]) {
                assert.match(projection, col, `Expected projection to include ${col}`);
            }
            assert.deepEqual(queries[0].params, [10]);

            const emptyConn = { async query() { return [[]]; } };
            assert.equal(await shiftModel.findShiftForUpdate(999, emptyConn), null);
        });

        it('shiftModel.syncClosedShiftExpectedCash acquires FOR UPDATE on shifts before recalculating and updating expected cash', async () => {
            const queries = [];
            let shiftStatus = 'CLOSED';
            const fakeConn = {
                async query(sql, params) {
                    queries.push({ sql, params });
                    if (/FROM\s+shifts\b[\s\S]*FOR\s+UPDATE/i.test(sql)) {
                        return [[shiftStatus ? { id: 10, user_id: 2, opening_cash_usd: 50, opening_cash_khr: 100000, status: shiftStatus, note: null } : undefined].filter(Boolean)];
                    }
                    if (/FROM\s+orders\b/i.test(sql)) {
                        return [[{ paid_orders_count: 1, total_sales_usd: 10, open_orders_count: 0, cancelled_orders_count: 0 }]];
                    }
                    if (/FROM\s+payments\b/i.test(sql)) {
                        return [[{ method: 'CASH', currency: 'USD', total_amount: 10, total_received_amount: 15, total_change_usd: 5, total_change_khr: 0 }]];
                    }
                    if (/FROM\s+expenses\b/i.test(sql)) {
                        return [[{ payment_method: 'CASH', currency: 'USD', total_amount: 3 }]];
                    }
                    if (/FROM\s+refunds\b/i.test(sql)) {
                        return [[{ method: 'CASH', currency: 'KHR', total_amount: 4000 }]];
                    }
                    if (/UPDATE\s+shifts\s+SET/i.test(sql)) {
                        return [{ affectedRows: 1 }];
                    }
                    return [[]];
                }
            };

            const synced = await shiftModel.syncClosedShiftExpectedCash(10, fakeConn);
            assert.equal(synced, true);
            assert.match(queries[0].sql, /FROM\s+shifts\s+WHERE\s+id\s*=\s*\?\s+LIMIT\s+1\s+FOR\s+UPDATE/i);
            const updateCall = queries.find((q) => /UPDATE\s+shifts\s+SET\s+expected_cash_usd/i.test(q.sql));
            assert.ok(updateCall);
            // opening(50) + (15-5) - 3 = 57 USD; opening(100000) - 4000 = 96000 KHR
            assert.deepEqual(updateCall.params, [57, 96000, 10]);

            // OPEN or missing shift returns false without UPDATE
            queries.length = 0;
            shiftStatus = 'OPEN';
            assert.equal(await shiftModel.syncClosedShiftExpectedCash(10, fakeConn), false);
            assert.equal(queries.length, 1);

            queries.length = 0;
            shiftStatus = null;
            assert.equal(await shiftModel.syncClosedShiftExpectedCash(10, fakeConn), false);
            assert.equal(queries.length, 1);
        });

        it('expenseModel.findExpenseForUpdate projects all 10 locked-row columns + DOUBLE casts with LIMIT 1 FOR UPDATE', async () => {
            assert.equal(typeof expenseModel.findExpenseForUpdate, 'function');
            const queries = [];
            const fakeExpense = { id: 50, shift_id: 10, category: 'SUPPLIES', description: 'Ice', payment_method: 'CASH', currency: 'USD', amount: 5, exchange_rate: 1, status: 'ACTIVE', created_by: 2 };
            const fakeConn = {
                async query(sql, params) {
                    queries.push({ sql, params });
                    return [[fakeExpense]];
                }
            };

            const row = await expenseModel.findExpenseForUpdate(50, fakeConn);
            assert.deepEqual(row, fakeExpense);
            assert.match(queries[0].sql, /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+expenses\s+WHERE\s+id\s*=\s*\?\s+LIMIT\s+1\s+FOR\s+UPDATE\s*$/i);
            const projection = queries[0].sql.match(/SELECT\s+([\s\S]+?)\s+FROM\s+expenses/i)[1];
            for (const col of [
                /\bid\b/,
                /\bshift_id\b/,
                /\bcategory\b/,
                /\bdescription\b/,
                /\bpayment_method\b/,
                /\bcurrency\b/,
                /CAST\s*\(\s*amount\s+AS\s+DOUBLE\s*\)\s+AS\s+amount/i,
                /CAST\s*\(\s*exchange_rate\s+AS\s+DOUBLE\s*\)\s+AS\s+exchange_rate/i,
                /\bstatus\b/,
                /\bcreated_by\b/
            ]) {
                assert.match(projection, col, `Expected projection to include ${col}`);
            }
            assert.deepEqual(queries[0].params, [50]);

            const emptyConn = { async query() { return [[]]; } };
            assert.equal(await expenseModel.findExpenseForUpdate(999, emptyConn), null);
        });
    });

    describe('shiftService.closeShift transactional locking, rounding, notes & validation', () => {
        it('executes findShiftForUpdate -> countOpenOrders -> calculateShiftSummary -> closeShiftById atomically, rounds cash half-up, handles MAX_DECIMAL_14_2, -0, non-zero KHR diff, and note rules', async (t) => {
            let events = [];
            let txConn = createTrackedTxConnection({ events });
            let shiftRow = { id: 10, user_id: 2, opening_cash_usd: 50, opening_cash_khr: 100000, status: 'OPEN', note: 'Open note' };
            let closePayload = null;
            let auditPayload = null;

            t.mock.method(shiftModel, 'findShiftForUpdate', async (id, conn) => {
                events.push(`findShiftForUpdate:${id}:${conn === txConn}`);
                return shiftRow;
            });
            t.mock.method(shiftModel, 'findShiftById', async () => ({
                ...shiftRow,
                status: 'CLOSED',
                expected_cash_usd: closePayload.expectedCashUsd,
                expected_cash_khr: closePayload.expectedCashKhr,
                closing_cash_usd: closePayload.closingCashUsd,
                closing_cash_khr: closePayload.closingCashKhr,
                note: closePayload.note
            }));
            t.mock.method(shiftModel, 'countOpenOrdersByShiftId', async (id, conn) => {
                events.push(`countOpenOrders:${id}:${conn === txConn}`);
                return 0;
            });
            t.mock.method(shiftModel, 'calculateShiftSummary', async (id, conn) => {
                if (conn === txConn) events.push(`calculateShiftSummary:${id}:true`);
                return sampleSummary();
            });
            t.mock.method(shiftModel, 'closeShiftById', async (payload, conn) => {
                closePayload = payload;
                events.push(`closeShiftById:${conn === txConn}`);
                return 1;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
                auditPayload = payload;
                return 1;
            });
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection({ events });
                return txConn;
            });

            // 1. Happy path with half-up 3rd-decimal rounding + non-zero USD & KHR discrepancies + combined note
            const closed = await shiftService.closeShift({
                shiftId: 10,
                user: { id: 2, role: 'STAFF' },
                closing_cash_usd: 58.005,
                closing_cash_khr: '96500.005',
                note: '  Evening close  ',
                ipAddress: '127.0.0.1'
            });

            assert.deepEqual(events, [
                'beginTransaction',
                'findShiftForUpdate:10:true',
                'countOpenOrders:10:true',
                'calculateShiftSummary:10:true',
                'closeShiftById:true',
                'commit',
                'release'
            ]);
            assert.equal(closePayload.shiftId, 10);
            assert.equal(closePayload.expectedCashUsd, 58);
            assert.equal(closePayload.expectedCashKhr, 96000);
            assert.equal(closePayload.closingCashUsd, 58.01);
            assert.equal(closePayload.closingCashKhr, 96500.01);
            assert.equal(closePayload.note, 'Open note | Close: Evening close');
            assert.equal(auditPayload.details.difference_usd, 0.01);
            assert.equal(auditPayload.details.difference_khr, 500.01);
            assert.equal(closed.status, 'CLOSED');

            // 2. Exact MAX_DECIMAL_14_2 acceptance (999999999999.99 & 999999999999.994) and -0 -> +0 normalization
            events = [];
            shiftRow = { id: 10, user_id: 2, opening_cash_usd: 0, opening_cash_khr: 0, status: 'OPEN', note: null };
            await shiftService.closeShift({
                shiftId: 10,
                user: { id: 2, role: 'STAFF' },
                closing_cash_usd: 999999999999.99,
                closing_cash_khr: 999999999999.994,
                note: '  Solo close  ',
                ipAddress: '127.0.0.1'
            });
            assert.equal(closePayload.closingCashUsd, 999999999999.99);
            assert.equal(closePayload.closingCashKhr, 999999999999.99);
            assert.equal(closePayload.note, 'Solo close');

            // 3. -0 -> +0, empty note -> null, whitespace close note preserves open note, >500-char note capped at 500
            events = [];
            shiftRow = { id: 10, user_id: 2, opening_cash_usd: 0, opening_cash_khr: 0, status: 'OPEN', note: null };
            await shiftService.closeShift({
                shiftId: 10,
                user: { id: 2, role: 'STAFF' },
                closing_cash_usd: -0,
                closing_cash_khr: '-0',
                note: '   ',
                ipAddress: '127.0.0.1'
            });
            assert.ok(Object.is(closePayload.closingCashUsd, 0));
            assert.ok(Object.is(closePayload.closingCashKhr, 0));
            assert.equal(closePayload.note, null);

            events = [];
            shiftRow = { id: 10, user_id: 2, opening_cash_usd: 0, opening_cash_khr: 0, status: 'OPEN', note: 'Open only' };
            await shiftService.closeShift({
                shiftId: 10,
                user: { id: 2, role: 'STAFF' },
                closing_cash_usd: 0,
                closing_cash_khr: 0,
                note: '   ',
                ipAddress: '127.0.0.1'
            });
            assert.equal(closePayload.note, 'Open only');

            events = [];
            shiftRow = { id: 10, user_id: 2, opening_cash_usd: 0, opening_cash_khr: 0, status: 'OPEN', note: 'A'.repeat(300) };
            await shiftService.closeShift({
                shiftId: 10,
                user: { id: 2, role: 'STAFF' },
                closing_cash_usd: 0,
                closing_cash_khr: 0,
                note: 'B'.repeat(300),
                ipAddress: '127.0.0.1'
            });
            assert.equal(closePayload.note.length, 500);
        });

        it('rejects coerced, negative, non-finite, and DECIMAL(14,2)-overflow closing cash BEFORE acquiring DB connection', async (t) => {
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                throw new Error('getConnection must not be called for invalid closing cash');
            });
            t.mock.method(shiftModel, 'findShiftForUpdate', async () => {
                throw new Error('findShiftForUpdate must not be called');
            });
            t.mock.method(shiftModel, 'findShiftById', async () => {
                throw new Error('findShiftById must not be called');
            });

            for (const badCash of [null, undefined, '', '   ', [], true, false, '0x10', '0x0', { valueOf: () => 5 }, NaN, Infinity, -0.004]) {
                await assert.rejects(
                    () =>
                        shiftService.closeShift({
                            shiftId: 10,
                            user: { id: 2, role: 'STAFF' },
                            closing_cash_usd: badCash,
                            closing_cash_khr: 0,
                            note: null,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /valid non-negative number/i.test(err.message),
                    `Expected 400 non-negative error for closing_cash_usd=${String(badCash)}`
                );

                await assert.rejects(
                    () =>
                        shiftService.closeShift({
                            shiftId: 10,
                            user: { id: 2, role: 'STAFF' },
                            closing_cash_usd: 0,
                            closing_cash_khr: badCash,
                            note: null,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /valid non-negative number/i.test(err.message),
                    `Expected 400 non-negative error for closing_cash_khr=${String(badCash)}`
                );
            }

            for (const overflowCash of [999999999999.995, 1e15]) {
                await assert.rejects(
                    () =>
                        shiftService.closeShift({
                            shiftId: 10,
                            user: { id: 2, role: 'STAFF' },
                            closing_cash_usd: overflowCash,
                            closing_cash_khr: 0,
                            note: null,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /out of valid range/i.test(err.message)
                );
                await assert.rejects(
                    () =>
                        shiftService.closeShift({
                            shiftId: 10,
                            user: { id: 2, role: 'STAFF' },
                            closing_cash_usd: 0,
                            closing_cash_khr: overflowCash,
                            note: null,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /out of valid range/i.test(err.message)
                );
            }

            assert.equal(getConnMock.mock.callCount(), 0);
        });

        it('enforces not-found (404), authorization (403 + string/number parity + OWNER override), already-CLOSED (400), and open-orders boundary (1 -> 400) under FOR UPDATE lock', async (t) => {
            let lockedShiftResult = null;
            let openOrdersResult = 0;
            let txConn = createTrackedTxConnection();

            t.mock.method(shiftModel, 'findShiftForUpdate', async () => lockedShiftResult);
            t.mock.method(shiftModel, 'findShiftById', async () => ({
                id: 10,
                user_id: 2,
                opening_cash_usd: 0,
                opening_cash_khr: 0,
                status: 'CLOSED',
                expected_cash_usd: 0,
                expected_cash_khr: 0,
                closing_cash_usd: 0,
                closing_cash_khr: 0,
                note: null
            }));
            t.mock.method(shiftModel, 'countOpenOrdersByShiftId', async () => openOrdersResult);
            t.mock.method(shiftModel, 'calculateShiftSummary', async () => ({
                orders: { paid_orders_count: 0, total_sales_usd: 0, open_orders_count: 0, cancelled_orders_count: 0 },
                payments: [],
                expenses: [],
                refunds: []
            }));
            const closeMock = t.mock.method(shiftModel, 'closeShiftById', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 1. Missing shift -> 404
            await assert.rejects(
                () => shiftService.closeShift({ shiftId: 10, user: { id: 2, role: 'STAFF' }, closing_cash_usd: 0, closing_cash_khr: 0, note: null, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.equal(txConn.rollbackCount, 1);

            // 2. Unauthorized STAFF -> 403
            lockedShiftResult = { id: 10, user_id: 2, opening_cash_usd: 0, opening_cash_khr: 0, status: 'OPEN', note: null };
            await assert.rejects(
                () => shiftService.closeShift({ shiftId: 10, user: { id: 99, role: 'STAFF' }, closing_cash_usd: 0, closing_cash_khr: 0, note: null, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 403
            );
            assert.equal(txConn.rollbackCount, 1);

            // 3. Already CLOSED under lock -> 400
            lockedShiftResult = { id: 10, user_id: 2, opening_cash_usd: 0, opening_cash_khr: 0, status: 'CLOSED', note: null };
            await assert.rejects(
                () => shiftService.closeShift({ shiftId: 10, user: { id: 2, role: 'STAFF' }, closing_cash_usd: 0, closing_cash_khr: 0, note: null, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /already closed/i.test(err.message)
            );
            assert.equal(txConn.rollbackCount, 1);

            // 4. Open orders boundary (1 open order -> 400)
            lockedShiftResult = { id: 10, user_id: 2, opening_cash_usd: 0, opening_cash_khr: 0, status: 'OPEN', note: null };
            openOrdersResult = 1;
            await assert.rejects(
                () => shiftService.closeShift({ shiftId: 10, user: { id: 2, role: 'STAFF' }, closing_cash_usd: 0, closing_cash_khr: 0, note: null, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /1 open\/unpaid/i.test(err.message)
            );
            assert.equal(txConn.rollbackCount, 1);
            assert.equal(closeMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            // 5. String/number STAFF ID parity ('2' vs 2 and 2 vs '2') & OWNER override succeed
            openOrdersResult = 0;
            for (const [shiftUid, reqUser] of [
                ['2', { id: 2, role: 'STAFF' }],
                [2, { id: '2', role: 'STAFF' }],
                [2, { id: 1, role: 'OWNER' }]
            ]) {
                lockedShiftResult = { id: 10, user_id: shiftUid, opening_cash_usd: 0, opening_cash_khr: 0, status: 'OPEN', note: null };
                await shiftService.closeShift({
                    shiftId: 10,
                    user: reqUser,
                    closing_cash_usd: 0,
                    closing_cash_khr: 0,
                    note: '',
                    ipAddress: '127.0.0.1'
                });
                assert.equal(txConn.commitCount, 1);
            }
            assert.equal(closeMock.mock.callCount(), 3);
        });

        it('throws 409 on affectedRows !== 1, releases cleanly on beginTransaction() failure, and preserves original error when rollback() throws', async (t) => {
            const shiftRow = { id: 10, user_id: 2, opening_cash_usd: 50, opening_cash_khr: 100000, status: 'OPEN', note: null };
            let affectedRowsReturn = 0;
            let connFactory = () => createTrackedTxConnection();
            let activeConn = null;

            t.mock.method(shiftModel, 'findShiftForUpdate', async () => shiftRow);
            t.mock.method(shiftModel, 'findShiftById', async () => ({
                ...shiftRow,
                status: 'CLOSED',
                expected_cash_usd: 58,
                expected_cash_khr: 96000,
                closing_cash_usd: 58,
                closing_cash_khr: 96000
            }));
            t.mock.method(shiftModel, 'countOpenOrdersByShiftId', async () => 0);
            t.mock.method(shiftModel, 'calculateShiftSummary', async () => sampleSummary());
            t.mock.method(shiftModel, 'closeShiftById', async () => affectedRowsReturn);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. affectedRows in [0, undefined, 2] -> 409 Conflict & rollback
            for (const badAffected of [0, undefined, 2]) {
                affectedRowsReturn = badAffected;
                await assert.rejects(
                    () => shiftService.closeShift({ shiftId: 10, user: { id: 2, role: 'STAFF' }, closing_cash_usd: 58, closing_cash_khr: 96000, note: null, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 409
                );
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.commitCount, 0);
                assert.equal(activeConn.releaseCount, 1);
            }

            // 2. beginTransaction() throws -> release called once, rollback NOT called
            connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('DB_BEGIN_ERR') });
            await assert.rejects(
                () => shiftService.closeShift({ shiftId: 10, user: { id: 2, role: 'STAFF' }, closing_cash_usd: 58, closing_cash_khr: 96000, note: null, ipAddress: '127.0.0.1' }),
                /DB_BEGIN_ERR/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            // 3. rollback() throws after 409 -> original 409 preserved, logged once, connection released
            affectedRowsReturn = 0;
            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('ROLLBACK_ERR') });
            await assert.rejects(
                () => shiftService.closeShift({ shiftId: 10, user: { id: 2, role: 'STAFF' }, closing_cash_usd: 58, closing_cash_khr: 96000, note: null, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
            assert.equal(auditMock.mock.callCount(), 0);
        });
    });

    describe('Shift writers locking shifts safely inside transactions (global acyclic lock order)', () => {
        it('orderService.createOrder follows global lock order GET_LOCK -> orders -> shifts(S) -> insertOrder, rejects closed/missing shift, and cleans up on errors', async (t) => {
            let events = [];
            let lockedShiftReturn = { id: 10, user_id: 2, status: 'CLOSED' };
            let connFactory = () => createTrackedTxConnection({ events });
            let activeConn = null;

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (id, conn) => {
                assert.equal(id, 10);
                assert.equal(conn, activeConn);
                events.push(`findShiftForShare:${id}`);
                return lockedShiftReturn;
            });
            t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
                { variant_id: 100, variant_name: 'Regular', price: 3.00, variant_active: 1, product_id: 50, product_name: 'Latte', product_type: 'DRINK', product_active: 1 }
            ]);
            t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
            t.mock.method(orderModel, 'generateReceiptNo', async (conn) => {
                assert.equal(conn, activeConn);
                events.push('generateReceiptNo');
                return 'RCP-20261206-0001';
            });
            t.mock.method(orderModel, 'getNextQueueNo', async (_prefix, conn) => {
                assert.equal(conn, activeConn);
                events.push('getNextQueueNo');
                return 1;
            });
            const insertOrderMock = t.mock.method(orderModel, 'insertOrder', async (_payload, conn) => {
                assert.equal(conn, activeConn);
                events.push('insertOrder');
                return 501;
            });
            t.mock.method(orderModel, 'insertOrderItem', async (_payload, conn) => {
                assert.equal(conn, activeConn);
                events.push('insertOrderItem');
                return 701;
            });
            t.mock.method(orderModel, 'findOrderById', async () => ({ id: 501 }));
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. CLOSED or null shift under FOR SHARE rejects AFTER getNextQueueNo and BEFORE insertOrder, releasing GET_LOCK in finally
            for (const badShift of [{ id: 10, user_id: 2, status: 'CLOSED' }, null]) {
                events = [];
                lockedShiftReturn = badShift;
                await assert.rejects(
                    () => orderService.createOrder({ user: { id: 2, role: 'STAFF' }, orderData: { order_type: 'TAKEAWAY', items: [{ variant_id: 100, quantity: 1 }] }, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 400 && /shift is no longer open/i.test(err.message)
                );
                assert.deepEqual(events, [
                    'GET_LOCK',
                    'beginTransaction',
                    'generateReceiptNo',
                    'getNextQueueNo',
                    'findShiftForShare:10',
                    'rollback',
                    'RELEASE_LOCK',
                    'release'
                ]);
            }
            assert.equal(insertOrderMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            // 2. Happy path obeys strict GET_LOCK -> beginTransaction -> generateReceiptNo -> getNextQueueNo -> findShiftForShare -> insertOrder -> insertOrderItem -> commit -> RELEASE_LOCK -> release
            events = [];
            lockedShiftReturn = { id: 10, user_id: 2, status: 'OPEN' };
            await orderService.createOrder({
                user: { id: 2, role: 'STAFF' },
                orderData: { order_type: 'TAKEAWAY', items: [{ variant_id: 100, quantity: 1 }] },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'GET_LOCK',
                'beginTransaction',
                'generateReceiptNo',
                'getNextQueueNo',
                'findShiftForShare:10',
                'insertOrder',
                'insertOrderItem',
                'commit',
                'RELEASE_LOCK',
                'release'
            ]);

            // 3. beginTransaction() failure releases without rollback
            events = [];
            connFactory = () => createTrackedTxConnection({ events, beginTransactionError: new Error('ORDER_BEGIN_ERR') });
            await assert.rejects(
                () => orderService.createOrder({ user: { id: 2, role: 'STAFF' }, orderData: { order_type: 'TAKEAWAY', items: [{ variant_id: 100, quantity: 1 }] }, ipAddress: '127.0.0.1' }),
                /ORDER_BEGIN_ERR/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            // 4. rollback() failure preserves original 400 error & logs once
            events = [];
            lockedShiftReturn = { id: 10, user_id: 2, status: 'CLOSED' };
            connFactory = () => createTrackedTxConnection({ events, rollbackError: new Error('ORDER_RB_ERR') });
            await assert.rejects(
                () => orderService.createOrder({ user: { id: 2, role: 'STAFF' }, orderData: { order_type: 'TAKEAWAY', items: [{ variant_id: 100, quantity: 1 }] }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400
            );
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('paymentService.processRefund enforces in-tx order guards (null -> 404, non-PAID -> 400), locks activeShift FOR SHARE, rejects closed/missing shift & affectedRows !== 1, and handles begin/rollback errors', async (t) => {
            let events = [];
            let lockedOrderReturn = { id: 601, status: 'PAID' };
            let lockedShiftReturn = { id: 10, user_id: 1, status: 'CLOSED' };
            let affectedRowsReturn = 1;
            let connFactory = () => createTrackedTxConnection({ events });
            let activeConn = null;
            let refundPayload = null;
            let auditPayload = null;

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 1, status: 'OPEN' }));
            const shiftShareMock = t.mock.method(shiftModel, 'findShiftForShare', async (id, conn) => {
                assert.equal(id, 10);
                assert.equal(conn, activeConn);
                events.push(`findShiftForShare:${id}`);
                return lockedShiftReturn;
            });
            t.mock.method(paymentModel, 'findPaymentById', async () => ({
                id: 501,
                order_id: 601,
                receipt_no: 'RCP-20261206-0001',
                status: 'COMPLETED',
                is_refunded: false,
                method: 'CASH',
                currency: 'USD',
                amount: 5,
                exchange_rate: 1,
                khr_per_usd: 4100,
                amount_usd: 5
            }));
            t.mock.method(paymentModel, 'findOrderForPayment', async (_id, conn, forUpdate) => {
                if (conn === activeConn) {
                    events.push(`findOrderForPayment:${Boolean(forUpdate)}`);
                    return lockedOrderReturn;
                }
                return { id: 601, status: 'PAID' };
            });
            t.mock.method(paymentModel, 'findActiveOwnerById', async () => ({ id: 1, role: 'OWNER', is_active: true }));
            const insertRefundMock = t.mock.method(paymentModel, 'insertRefund', async (payload, conn) => {
                assert.equal(conn, activeConn);
                refundPayload = payload;
                events.push('insertRefund');
                return 801;
            });
            const updateRefundedMock = t.mock.method(paymentModel, 'updateOrderStatusToRefunded', async (_id, conn) => {
                assert.equal(conn, activeConn);
                events.push('updateOrderStatusToRefunded');
                return affectedRowsReturn;
            });
            t.mock.method(paymentModel, 'getSaleStockMovementsForOrder', async () => []);
            t.mock.method(paymentModel, 'findRefundById', async () => ({ id: 801 }));
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
                auditPayload = payload;
                return 1;
            });
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. In-tx findOrderForPayment TOCTOU guards: deleted (null -> 404) & concurrently REFUNDED (-> 400) abort BEFORE findShiftForShare/insertRefund
            events = [];
            lockedOrderReturn = null;
            await assert.rejects(
                () => paymentService.processRefund({ paymentIdParam: 501, user: { id: 1, role: 'OWNER' }, refundData: { reason: 'Customer cancelled' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(events, ['beginTransaction', 'findOrderForPayment:true', 'rollback', 'release']);

            events = [];
            lockedOrderReturn = { id: 601, status: 'REFUNDED' };
            await assert.rejects(
                () => paymentService.processRefund({ paymentIdParam: 501, user: { id: 1, role: 'OWNER' }, refundData: { reason: 'Customer cancelled' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /REFUNDED/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findOrderForPayment:true', 'rollback', 'release']);
            assert.equal(shiftShareMock.mock.callCount(), 0);
            assert.equal(insertRefundMock.mock.callCount(), 0);

            // 2. CLOSED or null shift under FOR SHARE rejects BEFORE insertRefund
            lockedOrderReturn = { id: 601, status: 'PAID' };
            for (const badShift of [{ id: 10, user_id: 1, status: 'CLOSED' }, null]) {
                events = [];
                lockedShiftReturn = badShift;
                await assert.rejects(
                    () => paymentService.processRefund({ paymentIdParam: 501, user: { id: 1, role: 'OWNER' }, refundData: { reason: 'Customer cancelled' }, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 400 && /shift is no longer open/i.test(err.message)
                );
                assert.deepEqual(events, ['beginTransaction', 'findOrderForPayment:true', 'findShiftForShare:10', 'rollback', 'release']);
            }
            assert.equal(insertRefundMock.mock.callCount(), 0);
            assert.equal(updateRefundedMock.mock.callCount(), 0);

            // 3. affectedRows !== 1 throws 409 Conflict & rolls back
            lockedShiftReturn = { id: 10, user_id: 1, status: 'OPEN' };
            for (const badAffected of [0, undefined, 2]) {
                events = [];
                affectedRowsReturn = badAffected;
                await assert.rejects(
                    () => paymentService.processRefund({ paymentIdParam: 501, user: { id: 1, role: 'OWNER' }, refundData: { reason: 'Customer cancelled' }, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 409
                );
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            assert.equal(auditMock.mock.callCount(), 0);

            // 4. Happy path executes exact lock order and records lockedActiveShift.id
            events = [];
            affectedRowsReturn = 1;
            await paymentService.processRefund({ paymentIdParam: 501, user: { id: 1, role: 'OWNER' }, refundData: { reason: 'Customer cancelled' }, ipAddress: '127.0.0.1' });
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForPayment:true',
                'findShiftForShare:10',
                'insertRefund',
                'updateOrderStatusToRefunded',
                'commit',
                'release'
            ]);
            assert.equal(refundPayload.shiftId, 10);
            assert.equal(auditPayload.details.shift_id, 10);

            // 5. beginTransaction() & rollback() failure safety
            connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('REFUND_BEGIN_ERR') });
            await assert.rejects(
                () => paymentService.processRefund({ paymentIdParam: 501, user: { id: 1, role: 'OWNER' }, refundData: { reason: 'Customer cancelled' }, ipAddress: '127.0.0.1' }),
                /REFUND_BEGIN_ERR/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            lockedShiftReturn = { id: 10, user_id: 1, status: 'CLOSED' };
            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('REFUND_RB_ERR') });
            await assert.rejects(
                () => paymentService.processRefund({ paymentIdParam: 501, user: { id: 1, role: 'OWNER' }, refundData: { reason: 'Customer cancelled' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400
            );
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('expenseService.createExpense locks shift FOR SHARE, blocks cross-STAFF shift IDOR (CASH & non-CASH), handles missing/closed shifts & errors', async (t) => {
            let events = [];
            let preReadShiftReturn = { id: 10, user_id: 2, status: 'OPEN' };
            let lockedShiftReturn = { id: 10, user_id: 2, status: 'CLOSED' };
            let connFactory = () => createTrackedTxConnection({ events });
            let activeConn = null;

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftById', async () => preReadShiftReturn);
            const shiftShareMock = t.mock.method(shiftModel, 'findShiftForShare', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`findShiftForShare:${id}`);
                return lockedShiftReturn;
            });
            t.mock.method(expenseModel, 'getShopSettings', async (conn) => {
                assert.equal(conn, activeConn);
                events.push('getShopSettings:tx');
                return { base_currency: 'USD', exchange_rate: 4100 };
            });
            let lastInsertedExpense = null;
            const insertExpenseMock = t.mock.method(expenseModel, 'insertExpense', async (payload, conn) => {
                assert.equal(conn, activeConn);
                lastInsertedExpense = payload;
                events.push('insertExpense:tx');
                return 901;
            });
            t.mock.method(expenseModel, 'findExpenseById', async () => ({ id: 901 }));
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. Cross-STAFF IDOR blocked BEFORE tx (both CASH and KHQR) and AUTHORITATIVELY under FOR SHARE lock
            preReadShiftReturn = { id: 20, user_id: 99, status: 'OPEN' };
            for (const method of ['CASH', 'KHQR']) {
                await assert.rejects(
                    () =>
                        expenseService.createExpense({
                            user: { id: 2, role: 'STAFF' },
                            expenseData: { category: 'SUPPLIES', description: 'Ice', payment_method: method, currency: 'USD', amount: 5, shift_id: 20 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 403 && /your own shift/i.test(err.message)
                );
            }
            assert.equal(getConnMock.mock.callCount(), 0);

            // Authoritative under-lock IDOR check (pre-read returns own shift, locked row belongs to user 99)
            events = [];
            preReadShiftReturn = { id: 10, user_id: 2, status: 'OPEN' };
            lockedShiftReturn = { id: 10, user_id: 99, status: 'OPEN' };
            await assert.rejects(
                () =>
                    expenseService.createExpense({
                        user: { id: 2, role: 'STAFF' },
                        expenseData: { category: 'SUPPLIES', description: 'Ice', payment_method: 'CASH', currency: 'USD', amount: 5, shift_id: 10 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 403
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForShare:10', 'rollback', 'release']);

            // 2. CASH expense against concurrently CLOSED shift -> 400 & rollback
            events = [];
            lockedShiftReturn = { id: 10, user_id: 2, status: 'CLOSED' };
            await assert.rejects(
                () =>
                    expenseService.createExpense({
                        user: { id: 2, role: 'STAFF' },
                        expenseData: { category: 'SUPPLIES', description: 'Ice bag', payment_method: 'CASH', currency: 'USD', amount: 5 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /closed shift/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForShare:10', 'rollback', 'release']);

            // 3. Shift deleted before lock -> 404 & rollback (both CASH and KHQR with shift_id)
            for (const method of ['CASH', 'KHQR']) {
                events = [];
                preReadShiftReturn = { id: 10, user_id: 2, status: 'OPEN' };
                lockedShiftReturn = null;
                await assert.rejects(
                    () =>
                        expenseService.createExpense({
                            user: { id: 2, role: 'STAFF' },
                            expenseData: { category: 'SUPPLIES', description: 'Ice bag', payment_method: method, currency: 'USD', amount: 5, shift_id: 10 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 404
                );
                assert.deepEqual(events, ['beginTransaction', 'findShiftForShare:10', 'rollback', 'release']);
            }
            assert.equal(insertExpenseMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            // 4. CASH expense happy path (STAFF own shift & OWNER on staff shift) -> exact tx sequence & payload
            events = [];
            lockedShiftReturn = { id: 10, user_id: 2, status: 'OPEN' };
            await expenseService.createExpense({
                user: { id: 2, role: 'STAFF' },
                expenseData: { category: 'SUPPLIES', description: 'Ice bag', payment_method: 'CASH', currency: 'USD', amount: 5 },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'beginTransaction',
                'findShiftForShare:10',
                'getShopSettings:tx',
                'insertExpense:tx',
                'commit',
                'release'
            ]);
            assert.equal(lastInsertedExpense.shiftId, 10);
            assert.equal(lastInsertedExpense.exchangeRate, 1);

            events = [];
            preReadShiftReturn = { id: 10, user_id: 2, status: 'OPEN' };
            await expenseService.createExpense({
                user: { id: 1, role: 'OWNER' },
                expenseData: { category: 'SUPPLIES', description: 'Owner cash drop', payment_method: 'CASH', currency: 'USD', amount: 5, shift_id: 10 },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'beginTransaction',
                'findShiftForShare:10',
                'getShopSettings:tx',
                'insertExpense:tx',
                'commit',
                'release'
            ]);

            // 5. Non-CASH (KHQR) expense with closed shift_id succeeds for OWNER; without shift_id skips findShiftForShare
            events = [];
            preReadShiftReturn = { id: 10, user_id: 2, status: 'CLOSED' };
            lockedShiftReturn = { id: 10, user_id: 2, status: 'CLOSED' };
            await expenseService.createExpense({
                user: { id: 1, role: 'OWNER' },
                expenseData: { category: 'RENT', description: 'Shop rent', payment_method: 'KHQR', currency: 'KHR', amount: 500000, shift_id: 10 },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, ['beginTransaction', 'findShiftForShare:10', 'getShopSettings:tx', 'insertExpense:tx', 'commit', 'release']);
            assert.equal(lastInsertedExpense.shiftId, 10);
            assert.equal(lastInsertedExpense.exchangeRate, 4100);

            events = [];
            const shareCallsBeforeNullShift = shiftShareMock.mock.callCount();
            await expenseService.createExpense({
                user: { id: 1, role: 'OWNER' },
                expenseData: { category: 'RENT', description: 'Shop rent', payment_method: 'BANK_TRANSFER', currency: 'USD', amount: 200 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(shiftShareMock.mock.callCount(), shareCallsBeforeNullShift);
            assert.deepEqual(events, ['beginTransaction', 'getShopSettings:tx', 'insertExpense:tx', 'commit', 'release']);
            assert.equal(lastInsertedExpense.shiftId, null);
            assert.equal(lastInsertedExpense.exchangeRate, 1);

            // 6. beginTransaction() & rollback() failure safety
            connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('EXP_BEGIN_ERR') });
            await assert.rejects(
                () => expenseService.createExpense({ user: { id: 2, role: 'STAFF' }, expenseData: { category: 'SUPPLIES', description: 'Ice', payment_method: 'CASH', currency: 'USD', amount: 5 }, ipAddress: '127.0.0.1' }),
                /EXP_BEGIN_ERR/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            lockedShiftReturn = { id: 10, user_id: 2, status: 'CLOSED' };
            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('EXP_RB_ERR') });
            await assert.rejects(
                () => expenseService.createExpense({ user: { id: 2, role: 'STAFF' }, expenseData: { category: 'SUPPLIES', description: 'Ice', payment_method: 'CASH', currency: 'USD', amount: 5 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400
            );
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('expenseService.updateExpense enforces upfront amount validation, shifts(X)->expenses(X) locking, all in-tx TOCTOU/IDOR/CASH-conversion guards, OPEN vs CLOSED sync, affectedRows !== 1, and tx error safety', async (t) => {
            let events = [];
            let preReadExpense = { id: 50, shift_id: 10, payment_method: 'CASH', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            let lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            let lockedExpense = { ...preReadExpense };
            let updateAffected = 1;
            let lastUpdatedFields = null;
            let connFactory = () => createTrackedTxConnection({ events });
            let activeConn = null;

            t.mock.method(expenseModel, 'findExpenseById', async () => preReadExpense);
            t.mock.method(expenseModel, 'findExpenseForUpdate', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`findExpenseForUpdate:${id}`);
                return lockedExpense;
            });
            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForUpdate', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`findShiftForUpdate:${id}`);
                return lockedShift;
            });
            const syncMock = t.mock.method(shiftModel, 'syncClosedShiftExpectedCash', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`syncClosedShiftExpectedCash:${id}:tx`);
                return true;
            });
            t.mock.method(expenseModel, 'updateExpenseById', async (_id, fields, conn) => {
                assert.equal(conn, activeConn);
                lastUpdatedFields = fields;
                events.push('updateExpenseById:tx');
                return updateAffected;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. Upfront invalid amount rejection BEFORE acquiring DB connection
            for (const badAmount of [0, -5, NaN, Infinity, 'abc']) {
                await assert.rejects(
                    () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: badAmount }, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 400 && /greater than 0/i.test(err.message)
                );
            }
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. In-tx TOCTOU guards: missing shift (existing -> 404, assigningNewShift -> 400), missing expense (404), concurrently VOIDED expense (400)
            events = [];
            lockedShift = null;
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'rollback', 'release']);

            events = [];
            preReadExpense = { id: 50, shift_id: null, payment_method: 'KHQR', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            lockedExpense = { ...preReadExpense };
            lockedShift = null;
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 2, role: 'STAFF' }, updateData: { payment_method: 'CASH' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /active open shift/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'rollback', 'release']);

            preReadExpense = { id: 50, shift_id: 10, payment_method: 'CASH', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
            events = [];
            lockedExpense = null;
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            events = [];
            lockedExpense = { ...preReadExpense, status: 'VOIDED' };
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /VOIDED/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            // 3. Authoritative under-lock STAFF authorization/IDOR & closed-shift checks
            events = [];
            lockedExpense = { ...preReadExpense, created_by: 99 };
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 2, role: 'STAFF' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 403 && /created by yourself/i.test(err.message)
            );
            assert.equal(activeConn.rollbackCount, 1);

            events = [];
            lockedExpense = { ...preReadExpense, created_by: 2 };
            lockedShift = { id: 10, user_id: 99, status: 'OPEN' };
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 2, role: 'STAFF' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 403 && /your own shift/i.test(err.message)
            );
            assert.equal(activeConn.rollbackCount, 1);

            events = [];
            lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 2, role: 'STAFF' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /closed shift/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            // 4. CASH conversion guards: shift_id=null -> CASH (closed -> 400, open -> assigns shiftId=10 without sync), OWNER KHQR -> CASH on closed shift -> 400, concurrent shift_id change -> 409
            events = [];
            preReadExpense = { id: 50, shift_id: null, payment_method: 'KHQR', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            lockedExpense = { ...preReadExpense };
            lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 2, role: 'STAFF' }, updateData: { payment_method: 'CASH' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /active open shift/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            events = [];
            const syncBeforeOpenAssign = syncMock.mock.callCount();
            lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
            await expenseService.updateExpense({ id: 50, user: { id: 2, role: 'STAFF' }, updateData: { payment_method: 'CASH' }, ipAddress: '127.0.0.1' });
            assert.equal(lastUpdatedFields.paymentMethod, 'CASH');
            assert.equal(lastUpdatedFields.shiftId, 10);
            assert.equal(syncMock.mock.callCount(), syncBeforeOpenAssign);
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'updateExpenseById:tx', 'commit', 'release']);

            events = [];
            preReadExpense = { id: 50, shift_id: 10, payment_method: 'KHQR', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            lockedExpense = { ...preReadExpense };
            lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { payment_method: 'CASH' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /change payment method to CASH.*closed shift/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            events = [];
            preReadExpense = { id: 50, shift_id: null, payment_method: 'KHQR', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 1 };
            lockedExpense = { ...preReadExpense, shift_id: 10 };
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 9 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.deepEqual(events, ['beginTransaction', 'findExpenseForUpdate:50', 'rollback', 'release']);

            // 5. OWNER updating CASH expense on CLOSED shift syncs atomically; OPEN shift skips sync
            events = [];
            preReadExpense = { id: 50, shift_id: 10, payment_method: 'CASH', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            lockedExpense = { ...preReadExpense };
            lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            await expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' });
            assert.deepEqual(events, [
                'beginTransaction',
                'findShiftForUpdate:10',
                'findExpenseForUpdate:50',
                'updateExpenseById:tx',
                'syncClosedShiftExpectedCash:10:tx',
                'commit',
                'release'
            ]);

            events = [];
            const syncBeforeOpenUpdate = syncMock.mock.callCount();
            lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
            await expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 7 }, ipAddress: '127.0.0.1' });
            assert.equal(syncMock.mock.callCount(), syncBeforeOpenUpdate);
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'updateExpenseById:tx', 'commit', 'release']);

            // 6. affectedRows in [0, undefined, 2] -> 409; beginTransaction & rollback failure safety
            for (const badAffected of [0, undefined, 2]) {
                events = [];
                updateAffected = badAffected;
                await assert.rejects(
                    () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 409
                );
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            updateAffected = 1;

            connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('UPD_EXP_BEGIN_ERR') });
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                /UPD_EXP_BEGIN_ERR/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            updateAffected = 0;
            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('UPD_EXP_RB_ERR') });
            await assert.rejects(
                () => expenseService.updateExpense({ id: 50, user: { id: 1, role: 'OWNER' }, updateData: { amount: 8 }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('expenseService.voidExpense enforces shifts(X)->expenses(X) locking, all in-tx TOCTOU/IDOR guards, OPEN vs CLOSED sync, affectedRows !== 1, and tx error safety', async (t) => {
            let events = [];
            let preReadExpense = { id: 50, shift_id: 10, payment_method: 'CASH', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            let lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            let lockedExpense = { ...preReadExpense };
            let voidAffected = 1;
            let connFactory = () => createTrackedTxConnection({ events });
            let activeConn = null;

            t.mock.method(expenseModel, 'findExpenseById', async () => preReadExpense);
            t.mock.method(expenseModel, 'findExpenseForUpdate', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`findExpenseForUpdate:${id}`);
                return lockedExpense;
            });
            t.mock.method(shiftModel, 'findShiftForUpdate', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`findShiftForUpdate:${id}`);
                return lockedShift;
            });
            const syncMock = t.mock.method(shiftModel, 'syncClosedShiftExpectedCash', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`syncClosedShiftExpectedCash:${id}:tx`);
                return true;
            });
            t.mock.method(expenseModel, 'voidExpenseById', async (_payload, conn) => {
                assert.equal(conn, activeConn);
                events.push('voidExpenseById:tx');
                return voidAffected;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. In-tx TOCTOU guards: missing shift (404), missing expense (404), concurrent double-void (400), concurrent shift_id change (409)
            events = [];
            lockedShift = null;
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Correction', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'rollback', 'release']);

            lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
            events = [];
            lockedExpense = null;
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Correction', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            events = [];
            lockedExpense = { ...preReadExpense, status: 'VOIDED' };
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Correction', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /already VOIDED/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            events = [];
            preReadExpense = { ...preReadExpense, shift_id: null };
            lockedExpense = { ...preReadExpense, shift_id: 10 };
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Correction', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.deepEqual(events, ['beginTransaction', 'findExpenseForUpdate:50', 'rollback', 'release']);

            // 2. Authoritative under-lock STAFF authorization/IDOR & closed-shift guards
            preReadExpense = { id: 50, shift_id: 10, payment_method: 'CASH', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            events = [];
            lockedExpense = { ...preReadExpense, created_by: 99 };
            lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 2, role: 'STAFF' }, voidReason: 'Wrong amount', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 403 && /created by yourself/i.test(err.message)
            );
            assert.equal(activeConn.rollbackCount, 1);

            events = [];
            lockedExpense = { ...preReadExpense, created_by: 2 };
            lockedShift = { id: 10, user_id: 99, status: 'OPEN' };
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 2, role: 'STAFF' }, voidReason: 'Wrong amount', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 403 && /your own shift/i.test(err.message)
            );
            assert.equal(activeConn.rollbackCount, 1);

            events = [];
            lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 2, role: 'STAFF' }, voidReason: 'Wrong amount', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /closed shift/i.test(err.message)
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            // 3. OWNER voiding on CLOSED shift syncs atomically; OPEN shift skips sync
            events = [];
            await expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Owner correction', ipAddress: '127.0.0.1' });
            assert.deepEqual(events, [
                'beginTransaction',
                'findShiftForUpdate:10',
                'findExpenseForUpdate:50',
                'voidExpenseById:tx',
                'syncClosedShiftExpectedCash:10:tx',
                'commit',
                'release'
            ]);

            events = [];
            const syncBeforeOpenVoid = syncMock.mock.callCount();
            lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
            await expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Open shift void', ipAddress: '127.0.0.1' });
            assert.equal(syncMock.mock.callCount(), syncBeforeOpenVoid);
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'voidExpenseById:tx', 'commit', 'release']);

            // 4. affectedRows in [0, undefined, 2] -> 409; beginTransaction & rollback failure safety
            for (const badAffected of [0, undefined, 2]) {
                events = [];
                voidAffected = badAffected;
                await assert.rejects(
                    () => expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Duplicate void', ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 409
                );
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            voidAffected = 1;

            connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('VOID_EXP_BEGIN_ERR') });
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Correction', ipAddress: '127.0.0.1' }),
                /VOID_EXP_BEGIN_ERR/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            voidAffected = 0;
            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('VOID_EXP_RB_ERR') });
            await assert.rejects(
                () => expenseService.voidExpense({ id: 50, user: { id: 1, role: 'OWNER' }, voidReason: 'Correction', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('expenseService.deleteExpense enforces OWNER-only auth, shifts(X)->expenses(X) locking, all in-tx TOCTOU guards, OPEN vs CLOSED sync, deleted=false -> 409, and tx error safety', async (t) => {
            let events = [];
            let preReadExpense = { id: 50, shift_id: 10, payment_method: 'CASH', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            let lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            let lockedExpense = { ...preReadExpense };
            let deleteReturn = true;
            let connFactory = () => createTrackedTxConnection({ events });
            let activeConn = null;

            t.mock.method(expenseModel, 'findExpenseById', async () => preReadExpense);
            t.mock.method(expenseModel, 'findExpenseForUpdate', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`findExpenseForUpdate:${id}`);
                return lockedExpense;
            });
            t.mock.method(shiftModel, 'findShiftForUpdate', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`findShiftForUpdate:${id}`);
                return lockedShift;
            });
            const syncMock = t.mock.method(shiftModel, 'syncClosedShiftExpectedCash', async (id, conn) => {
                assert.equal(conn, activeConn);
                events.push(`syncClosedShiftExpectedCash:${id}:tx`);
                return true;
            });
            t.mock.method(expenseModel, 'deleteExpenseById', async (_id, conn) => {
                assert.equal(conn, activeConn);
                events.push('deleteExpenseById:tx');
                return deleteReturn;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. STAFF forbidden (403) BEFORE acquiring DB connection
            await assert.rejects(
                () => expenseService.deleteExpense({ id: 50, user: { id: 2, role: 'STAFF' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 403
            );
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. In-tx TOCTOU guards: missing shift (404), concurrent double-delete (404), concurrent shift_id change (409)
            events = [];
            lockedShift = null;
            await assert.rejects(
                () => expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'rollback', 'release']);

            lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            events = [];
            lockedExpense = null;
            await assert.rejects(
                () => expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 404
            );
            assert.deepEqual(events, ['beginTransaction', 'findShiftForUpdate:10', 'findExpenseForUpdate:50', 'rollback', 'release']);

            events = [];
            preReadExpense = { ...preReadExpense, shift_id: null };
            lockedExpense = { ...preReadExpense, shift_id: 10 };
            await assert.rejects(
                () => expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.deepEqual(events, ['beginTransaction', 'findExpenseForUpdate:50', 'rollback', 'release']);

            // 3. OWNER deletes on CLOSED shift -> syncs atomically; OPEN shift -> skips sync
            preReadExpense = { id: 50, shift_id: 10, payment_method: 'CASH', currency: 'USD', amount: 5, category: 'SUPPLIES', description: 'Ice', status: 'ACTIVE', created_by: 2 };
            lockedExpense = { ...preReadExpense };
            lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
            events = [];
            await expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' });
            assert.deepEqual(events, [
                'beginTransaction',
                'findShiftForUpdate:10',
                'findExpenseForUpdate:50',
                'deleteExpenseById:tx',
                'syncClosedShiftExpectedCash:10:tx',
                'commit',
                'release'
            ]);

            const syncCountBeforeOpenDelete = syncMock.mock.callCount();
            events = [];
            lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
            await expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' });
            assert.equal(syncMock.mock.callCount(), syncCountBeforeOpenDelete);
            assert.deepEqual(events, [
                'beginTransaction',
                'findShiftForUpdate:10',
                'findExpenseForUpdate:50',
                'deleteExpenseById:tx',
                'commit',
                'release'
            ]);

            // 4. deleteExpenseById returning false -> 409; beginTransaction & rollback failure safety
            events = [];
            deleteReturn = false;
            await assert.rejects(
                () => expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.equal(activeConn.rollbackCount, 1);
            deleteReturn = true;

            connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('DEL_EXP_BEGIN_ERR') });
            await assert.rejects(
                () => expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' }),
                /DEL_EXP_BEGIN_ERR/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            deleteReturn = false;
            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('DEL_EXP_RB_ERR') });
            await assert.rejects(
                () => expenseService.deleteExpense({ id: 50, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409
            );
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });
    });
});
