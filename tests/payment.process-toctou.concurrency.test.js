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
const paymentModel = require('../src/modules/payments/payment.model');
const paymentService = require('../src/modules/payments/payment.service');
const shiftModel = require('../src/modules/shifts/shift.model');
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
        async query() {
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

const makeOrderRow = (overrides = {}) => ({
    id: 601,
    receipt_no: 'RCP-20261206-0001',
    queue_no: 1,
    cashier_id: 2,
    shift_id: 10,
    status: 'OPEN',
    subtotal: 5.00,
    total: 5.00,
    ...overrides
});

describe('Critical Finding #5: processPayment TOCTOU stale payment amount, shift FOR SHARE lock & pool-safe idempotency', () => {
    describe('shiftModel.findShiftForShare SQL lock contract', () => {
        it('executes ordered SELECT id, user_id, status FROM shifts WHERE id = ? LIMIT 1 LOCK IN SHARE MODE', async () => {
            assert.equal(typeof shiftModel.findShiftForShare, 'function');

            const queries = [];
            const fakeRow = { id: 10, user_id: 2, status: 'OPEN' };
            const fakeConn = {
                async query(sql, params) {
                    queries.push({ sql, params });
                    return [[fakeRow]];
                }
            };

            const row = await shiftModel.findShiftForShare(10, fakeConn);
            assert.deepEqual(row, fakeRow);
            assert.equal(queries.length, 1);
            assert.match(
                queries[0].sql,
                /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+shifts\s+WHERE\s+id\s*=\s*\?\s+LIMIT\s+1\s+LOCK\s+IN\s+SHARE\s+MODE\s*$/i
            );
            const projection = queries[0].sql.match(/SELECT\s+([\s\S]+?)\s+FROM\s+shifts/i)[1];
            for (const col of [/\bid\b/, /\buser_id\b/, /\bstatus\b/]) {
                assert.match(projection, col);
            }
            assert.deepEqual(queries[0].params, [10]);

            const emptyConn = { async query() { return [[]]; } };
            assert.equal(await shiftModel.findShiftForShare(999, emptyConn), null);
        });
    });

    describe('paymentService.processPayment', () => {
        it('rejects CASH short-payments (including within $0.05 tolerance) against concurrently raised locked total', async (t) => {
            let txConn = createTrackedTxConnection();

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId, _conn, forUpdate = false) =>
                makeOrderRow({
                    id: orderId,
                    subtotal: forUpdate ? 15.00 : 5.00,
                    total: forUpdate ? 15.00 : 5.00
                })
            );
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            const getItemsMock = t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            const insertPaymentMock = t.mock.method(paymentModel, 'insertPayment', async () => 501);
            const markPaidMock = t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 10.00 (large short-pay) and 14.96 (within $0.05 cash-balance tolerance) must BOTH hit receivedAmount < amount
            for (const shortCash of [10.00, 14.96]) {
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: {
                                order_id: 601,
                                method: 'CASH',
                                currency: 'USD',
                                received_amount: shortCash,
                                idempotency_key: `pay-race-short-${shortCash}`
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /less than required order bill.*15/i.test(err.message)
                );
                assert.equal(txConn.commitCount, 0);
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }

            assert.equal(getItemsMock.mock.callCount(), 0);
            assert.equal(insertPaymentMock.mock.callCount(), 0);
            assert.equal(markPaidMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('computes payment amount & exact USD change strictly from FOR UPDATE lockedOrder, defaults currency to USD, strips CASH bank_name, and returns created payment', async (t) => {
            const txConn = createTrackedTxConnection();
            const findOrderCalls = [];
            let insertedPayment = null;
            let auditPayload = null;

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId, conn, forUpdate = false) => {
                findOrderCalls.push({ orderId, conn, forUpdate });
                return makeOrderRow({
                    id: orderId,
                    subtotal: forUpdate ? 14.45 : 5.00,
                    // 3-decimal value also exercises parsePaymentDecimal rounding on lockedOrder.total
                    total: forUpdate ? 14.445 : 5.00
                });
            });
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            t.mock.method(paymentModel, 'insertPayment', async (payload) => {
                insertedPayment = payload;
                return 502;
            });
            t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
                auditPayload = payload;
                return 1;
            });
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id, amount: insertedPayment?.amount, status: 'COMPLETED' }));
            t.mock.method(pool, 'getConnection', async () => txConn);

            const result = await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: {
                    order_id: 601,
                    method: 'CASH',
                    // currency omitted -> defaults 'USD'; change_currency: null allowed; bank_name ignored for CASH
                    change_currency: null,
                    bank_name: 'ABA',
                    received_amount: 20.00,
                    idempotency_key: 'pay-race-2'
                },
                ipAddress: '127.0.0.1'
            });

            assert.deepEqual(result, { id: 502, amount: 14.45, status: 'COMPLETED' });
            assert.equal(findOrderCalls.length, 1);
            assert.equal(findOrderCalls[0].conn, txConn);
            assert.equal(findOrderCalls[0].forUpdate, true);
            assert.equal(insertedPayment.orderId, 601);
            assert.equal(insertedPayment.shiftId, 10);
            assert.equal(insertedPayment.currency, 'USD');
            assert.equal(insertedPayment.bankName, null);
            assert.equal(insertedPayment.exchangeRate, 1);
            assert.equal(insertedPayment.khrPerUsd, 4100);
            assert.equal(insertedPayment.idempotencyKey, 'pay-race-2');
            assert.equal(insertedPayment.amount, 14.45);
            assert.equal(insertedPayment.amountUsd, 14.45);
            assert.equal(insertedPayment.receivedAmount, 20);
            assert.equal(insertedPayment.changeUsd, 5.55);
            assert.equal(insertedPayment.changeKhr, 0);
            assert.equal(auditPayload.details.order_id, 601);
            assert.equal(auditPayload.details.receipt_no, 'RCP-20261206-0001');
            assert.equal(auditPayload.details.shift_id, 10);
            assert.equal(auditPayload.details.amount, 14.45);
            assert.equal(auditPayload.details.change_usd, 5.55);
            assert.equal(txConn.commitCount, 1);
            assert.equal(txConn.releaseCount, 1);
        });

        it('enforces exact-match, coerced-input rejection, and omitted/null default on both KHQR and BANK_TRANSFER', async (t) => {
            let txConn = createTrackedTxConnection();
            let insertedPayment = null;

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId, _conn, forUpdate = false) =>
                makeOrderRow({
                    id: orderId,
                    subtotal: forUpdate ? 15.00 : 5.00,
                    total: forUpdate ? 15.00 : 5.00
                })
            );
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            const insertPaymentMock = t.mock.method(paymentModel, 'insertPayment', async (payload) => {
                insertedPayment = payload;
                return 503;
            });
            const markPaidMock = t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 1. KHQR underpayment (5 < 15) and overpayment (20 > 15) both reject with KHQR exact-match error
            for (const badAmt of [5.00, 20.00]) {
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'KHQR', currency: 'USD', received_amount: badAmt },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /For KHQR.*must equal.*15/.test(err.message)
                );
                assert.equal(txConn.rollbackCount, 1);
            }

            // 2. BANK_TRANSFER overpayment (20 > 15) rejects with BANK_TRANSFER exact-match error
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'BANK_TRANSFER', currency: 'USD', received_amount: 20.00 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /For BANK_TRANSFER.*must equal.*15/.test(err.message)
            );

            // 3. Coerced non-decimal received_amount on KHQR ('0x0f' === 15 if coerced by Number!) must reject
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'KHQR', currency: 'USD', received_amount: '0x0f' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /valid non-negative number/i.test(err.message)
            );

            assert.equal(insertPaymentMock.mock.callCount(), 0);
            assert.equal(markPaidMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            // 4. KHQR with received_amount: null defaults to locked total ($15.00) and succeeds
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'KHQR', currency: 'USD', received_amount: null },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.method, 'KHQR');
            assert.equal(insertedPayment.amount, 15);
            assert.equal(insertedPayment.receivedAmount, 15);
            assert.equal(insertedPayment.changeUsd, 0);
            assert.equal(insertedPayment.changeKhr, 0);

            // 5. BANK_TRANSFER with omitted received_amount defaults to locked total and trims bank_name/reference
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: {
                    order_id: 601,
                    method: 'BANK_TRANSFER',
                    bank_name: '  ABA  ',
                    reference: '  TXN-123  ',
                    currency: 'USD'
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.bankName, 'ABA');
            assert.equal(insertedPayment.reference, 'TXN-123');
            assert.equal(insertedPayment.receivedAmount, 15);
            assert.equal(txConn.commitCount, 1);
        });

        it('handles lockedOrder terminal states (404, CANCELLED, REFUNDED, PAID) and recovers concurrent same-order PAID retry post-release', async (t) => {
            let events = [];
            let lockedOrderResult = null;
            let idempotencyQueue = [];
            let txConn = createTrackedTxConnection({ events });

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            const idemLookupMock = t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => {
                events.push('findPaymentByIdempotencyKey');
                return idempotencyQueue.shift() ?? null;
            });
            t.mock.method(paymentModel, 'findOrderForPayment', async () => lockedOrderResult);
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            const insertPaymentMock = t.mock.method(paymentModel, 'insertPayment', async () => 504);
            const markPaidMock = t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => {
                events.push('findPaymentById');
                return { id, order_id: 601, status: 'COMPLETED' };
            });
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection({ events });
                return txConn;
            });

            // 1. Standard non-idempotent rejections (no idempotency lookup performed)
            for (const c of [
                { row: null, status: 404, msg: /not found/i },
                { row: makeOrderRow({ status: 'PAID' }), status: 400, msg: /already paid/i },
                { row: makeOrderRow({ status: 'CANCELLED' }), status: 400, msg: /CANCELLED/ },
                { row: makeOrderRow({ status: 'REFUNDED' }), status: 400, msg: /REFUNDED/ }
            ]) {
                lockedOrderResult = c.row;
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === c.status && c.msg.test(err.message)
                );
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }
            assert.equal(idemLookupMock.mock.callCount(), 0);

            // 2. Concurrent same-order double-click: pre-check misses -> blocks on FOR UPDATE -> sees PAID -> releases conn -> returns idempotent payment!
            events = [];
            lockedOrderResult = makeOrderRow({ status: 'PAID' });
            idempotencyQueue = [null, { id: 700, order_id: 601, status: 'COMPLETED' }];
            const replayed = await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'double-click-1' },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(replayed, { id: 700, order_id: 601, status: 'COMPLETED' });
            assert.deepEqual(events, [
                'findPaymentByIdempotencyKey',
                'beginTransaction',
                'rollback',
                'release',
                'findPaymentByIdempotencyKey',
                'findPaymentById'
            ]);

            // 3. Concurrent PAID with DIFFERENT order_id under same client idempotency_key -> releases conn -> 409 Conflict
            events = [];
            idempotencyQueue = [null, { id: 701, order_id: 999, status: 'COMPLETED' }];
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'double-click-2' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 409 && /different order/i.test(err.message)
            );
            assert.deepEqual(events, [
                'findPaymentByIdempotencyKey',
                'beginTransaction',
                'rollback',
                'release',
                'findPaymentByIdempotencyKey'
            ]);

            // 4. Already PAID under a brand-new client idempotency_key -> post-release lookup returns null -> 400 This order is already paid
            events = [];
            idempotencyQueue = [null, null];
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'fresh-key-on-paid' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /already paid/i.test(err.message)
            );
            assert.equal(txConn.releaseCount, 1);
            assert.equal(insertPaymentMock.mock.callCount(), 0);
            assert.equal(markPaidMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('rejects missing cashier activeShift before tx and closed/missing activeShift locked FOR SHARE inside tx', async (t) => {
            let activeShiftPre = null;
            let activeShiftTx = { id: 10, user_id: 2, status: 'CLOSED' };
            let txConn = createTrackedTxConnection();

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => activeShiftPre);
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId, conn) => {
                assert.equal(conn, txConn);
                assert.equal(shiftId, 10);
                return activeShiftTx;
            });
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId) => makeOrderRow({ id: orderId }));
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            const insertPaymentMock = t.mock.method(paymentModel, 'insertPayment', async () => 505);
            const markPaidMock = t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 1. Pre-check rejects missing activeShift without opening DB connection
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /active open shift/i.test(err.message)
            );
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. Inside tx: activeShift closed or missing -> 400 & rollback
            activeShiftPre = { id: 10, user_id: 2, status: 'OPEN' };
            for (const badTxShift of [{ id: 10, user_id: 2, status: 'CLOSED' }, null]) {
                activeShiftTx = badTxShift;
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /shift is no longer open/i.test(err.message)
                );
                assert.equal(txConn.commitCount, 0);
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }

            assert.equal(insertPaymentMock.mock.callCount(), 0);
            assert.equal(markPaidMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('locks distinct activeShift and orderShift FOR SHARE in numeric ascending ID order ("10" <-> "2") and handles string/number same-shift parity', async (t) => {
            let txConn = createTrackedTxConnection();
            let activeShiftIdInput = '10';
            let lockedOrderShiftId = '2';
            let txShiftsById = {
                10: { id: 10, user_id: 2, status: 'OPEN' },
                2: { id: 2, user_id: 1, status: 'CLOSED' }
            };
            let lockedShiftIds = [];
            let insertedPayment = null;

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: activeShiftIdInput, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId, conn) => {
                assert.equal(conn, txConn);
                assert.equal(typeof shiftId, 'number');
                lockedShiftIds.push(shiftId);
                return txShiftsById[shiftId] ?? null;
            });
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId) =>
                makeOrderRow({ id: orderId, shift_id: lockedOrderShiftId })
            );
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            const insertPaymentMock = t.mock.method(paymentModel, 'insertPayment', async (payload) => {
                insertedPayment = payload;
                return 506;
            });
            const markPaidMock = t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 1. activeShift='10', orderShift='2': numeric 2 < 10 (even though string '10' < '2'!), locks [2, 10] and rejects closed/missing orderShift
            for (const badOrderShift of [{ id: 2, user_id: 1, status: 'CLOSED' }, null]) {
                lockedShiftIds = [];
                txShiftsById = { 10: { id: 10, user_id: 2, status: 'OPEN' }, 2: badOrderShift };
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /closed shift/i.test(err.message)
                );
                assert.deepEqual(lockedShiftIds, [2, 10]);
                assert.equal(txConn.rollbackCount, 1);
            }
            assert.equal(insertPaymentMock.mock.callCount(), 0);
            assert.equal(markPaidMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            // 2. activeShift='2', orderShift='10' (both OPEN): locks [2, 10] and records lockedActiveShift.id (2)
            lockedShiftIds = [];
            activeShiftIdInput = '2';
            lockedOrderShiftId = '10';
            txShiftsById = { 2: { id: 2, user_id: 2, status: 'OPEN' }, 10: { id: 10, user_id: 1, status: 'OPEN' } };
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(lockedShiftIds, [2, 10]);
            assert.equal(insertedPayment.shiftId, 2);

            // 3. Same shift with mixed types on both sides ('20' vs 20, and 20 vs '20') -> locks ONCE
            txShiftsById = { 20: { id: 20, user_id: 2, status: 'OPEN' } };
            for (const [aId, oId] of [['20', 20], [20, '20']]) {
                lockedShiftIds = [];
                activeShiftIdInput = aId;
                lockedOrderShiftId = oId;
                await paymentService.processPayment({
                    user: { id: 2, role: 'STAFF' },
                    paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                    ipAddress: '127.0.0.1'
                });
                assert.deepEqual(lockedShiftIds, [20]);
            }
        });

        it('executes full transactional pipeline (order lock -> shift FOR SHARE -> settings -> stock lock -> payment -> PAID -> stock deduction) on txConn and skips pre-check for generated UUID', async (t) => {
            const events = [];
            const txConn = createTrackedTxConnection({ events });

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId, conn) => {
                events.push(`findShiftForShare:${shiftId}:${conn === txConn}`);
                return { id: shiftId, user_id: 2, status: 'OPEN' };
            });
            const idemMock = t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId, conn, forUpdate) => {
                events.push(`findOrderForPayment:${Boolean(forUpdate)}:${conn === txConn}`);
                return makeOrderRow({ id: orderId });
            });
            t.mock.method(paymentModel, 'getShopSettings', async (conn) => {
                events.push(`getShopSettings:${conn === txConn}`);
                return { base_currency: 'USD', exchange_rate: 4100 };
            });
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async (_orderId, conn) => {
                events.push(`getOrderItemsForRecipeDeduction:${conn === txConn}`);
                return {
                    items: [{ id: 1, variant_id: 100, quantity: 1, sugar_level: 100 }],
                    addons: []
                };
            });
            t.mock.method(paymentModel, 'getRecipesForVariants', async (_ids, conn) => {
                events.push(`getRecipesForVariants:${conn === txConn}`);
                return [{ recipe_id: 1, variant_id: 100, ingredient_id: 5, recipe_quantity: 18, scale_by_sugar: 0, ingredient_name: 'Beans', unit: 'G', current_stock: 100 }];
            });
            t.mock.method(paymentModel, 'lockIngredientsByIds', async (_ids, conn) => {
                events.push(`lockIngredientsByIds:${conn === txConn}`);
                return [{ id: 5, name: 'Beans', unit: 'G', current_stock: 100, is_active: 1 }];
            });
            t.mock.method(paymentModel, 'insertPayment', async (_payload, conn) => {
                events.push(`insertPayment:${conn === txConn}`);
                return 507;
            });
            t.mock.method(paymentModel, 'updateOrderStatusToPaid', async (_orderId, conn) => {
                events.push(`updateOrderStatusToPaid:${conn === txConn}`);
                return 1;
            });
            t.mock.method(paymentModel, 'insertStockMovement', async (_payload, conn) => {
                events.push(`insertStockMovement:${conn === txConn}`);
                return 901;
            });
            t.mock.method(paymentModel, 'deductIngredientStock', async (_ingId, _qty, conn) => {
                events.push(`deductIngredientStock:${conn === txConn}`);
                return 1;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            t.mock.method(pool, 'getConnection', async () => txConn);

            // Omit idempotency_key -> skips pre-tx findPaymentByIdempotencyKey
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                ipAddress: '127.0.0.1'
            });

            assert.equal(idemMock.mock.callCount(), 0);
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForPayment:true:true',
                'findShiftForShare:10:true',
                'getShopSettings:true',
                'getOrderItemsForRecipeDeduction:true',
                'getRecipesForVariants:true',
                'lockIngredientsByIds:true',
                'insertPayment:true',
                'updateOrderStatusToPaid:true',
                'insertStockMovement:true',
                'deductIngredientStock:true',
                'commit',
                'release'
            ]);
        });

        it('releases tx connection BEFORE pool lookup on errno 1062, enforces cross-order 409, and never queries idempotency on non-1062 errors', async (t) => {
            let events = [];
            let lookupQueue = [{ id: 77, order_id: '601', status: 'COMPLETED' }];
            let insertError = null;
            let txConn = createTrackedTxConnection({ events });

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            const idemLookupMock = t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => {
                events.push('findPaymentByIdempotencyKey');
                return lookupQueue.shift() ?? null;
            });
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId) => makeOrderRow({ id: orderId }));
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            t.mock.method(paymentModel, 'insertPayment', async () => {
                if (insertError) throw insertError;
                return 508;
            });
            t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const findPaymentByIdMock = t.mock.method(paymentModel, 'findPaymentById', async (id) => {
                events.push('findPaymentById');
                return { id, order_id: 601 };
            });
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection({ events });
                return txConn;
            });

            // 1. Pre-check same order_id with mixed types on both sides ('601' vs 601, and 601 vs '601')
            for (const [storedId, reqId] of [['601', 601], [601, '601']]) {
                lookupQueue = [{ id: 77, order_id: storedId, status: 'COMPLETED' }];
                const replay = await paymentService.processPayment({
                    user: { id: 2, role: 'STAFF' },
                    paymentData: { order_id: reqId, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'idem-1' },
                    ipAddress: '127.0.0.1'
                });
                assert.deepEqual(replay, { id: 77, order_id: 601 });
            }
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. Pre-check different order_id (999 vs 601) -> 409 Conflict
            lookupQueue = [{ id: 77, order_id: 999, status: 'COMPLETED' }];
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'idem-2' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 409 && /different order/i.test(err.message)
            );
            assert.equal(findPaymentByIdMock.mock.callCount(), 2);
            assert.equal(getConnMock.mock.callCount(), 0);

            // 3. Concurrent errno 1062 on same order_id -> release MUST precede post-release pool lookup
            events = [];
            insertError = Object.assign(new Error('Duplicate entry'), { errno: 1062 });
            lookupQueue = [null, { id: 88, order_id: 601, status: 'COMPLETED' }];
            const concurrentReplay = await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'idem-3' },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(concurrentReplay, { id: 88, order_id: 601 });
            assert.deepEqual(events, [
                'findPaymentByIdempotencyKey',
                'beginTransaction',
                'rollback',
                'release',
                'findPaymentByIdempotencyKey',
                'findPaymentById'
            ]);

            // 4. Concurrent errno 1062 on DIFFERENT order_id -> release MUST precede lookup -> 409 Conflict
            events = [];
            lookupQueue = [null, { id: 89, order_id: 999, status: 'COMPLETED' }];
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'idem-4' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 409 && /different order/i.test(err.message)
            );
            assert.deepEqual(events, [
                'findPaymentByIdempotencyKey',
                'beginTransaction',
                'rollback',
                'release',
                'findPaymentByIdempotencyKey'
            ]);

            // 5. Unrelated errno 1062 -> release precedes lookup -> rethrows original error
            events = [];
            lookupQueue = [null, null];
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'idem-5' },
                        ipAddress: '127.0.0.1'
                    }),
                /Duplicate entry/
            );
            assert.deepEqual(events, [
                'findPaymentByIdempotencyKey',
                'beginTransaction',
                'rollback',
                'release',
                'findPaymentByIdempotencyKey'
            ]);

            // 6. Non-1062 error (e.g. errno 1213 deadlock) MUST NOT perform post-release idempotency lookup even if a row exists
            events = [];
            const callsBeforeNonDup = idemLookupMock.mock.callCount();
            insertError = Object.assign(new Error('Deadlock found'), { errno: 1213 });
            lookupQueue = [null, { id: 99, order_id: 601, status: 'COMPLETED' }];
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00, idempotency_key: 'idem-6' },
                        ipAddress: '127.0.0.1'
                    }),
                /Deadlock found/
            );
            assert.equal(idemLookupMock.mock.callCount(), callsBeforeNonDup + 1); // pre-check only, zero recovery lookup
            assert.deepEqual(events, ['findPaymentByIdempotencyKey', 'beginTransaction', 'rollback', 'release']);
        });

        it('throws 409 Conflict and rolls back before stock deduction when updateOrderStatusToPaid returns affectedRows !== 1', async (t) => {
            let affectedRowsVal = 0;
            let txConn = createTrackedTxConnection();

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId) => makeOrderRow({ id: orderId }));
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            // Include a real recipe item so insertStockMovement / deductIngredientStock assertions are non-vacuous
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({
                items: [{ id: 1, variant_id: 100, quantity: 1, sugar_level: 100 }],
                addons: []
            }));
            t.mock.method(paymentModel, 'getRecipesForVariants', async () => [
                { recipe_id: 1, variant_id: 100, ingredient_id: 5, recipe_quantity: 18, scale_by_sugar: 0, ingredient_name: 'Beans', unit: 'G', current_stock: 100 }
            ]);
            t.mock.method(paymentModel, 'lockIngredientsByIds', async () => [
                { id: 5, name: 'Beans', unit: 'G', current_stock: 100, is_active: 1 }
            ]);
            const insertPaymentMock = t.mock.method(paymentModel, 'insertPayment', async () => 509);
            const markPaidMock = t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => affectedRowsVal);
            const stockMoveMock = t.mock.method(paymentModel, 'insertStockMovement', async () => 901);
            const deductMock = t.mock.method(paymentModel, 'deductIngredientStock', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            for (const badAffectedRows of [0, undefined, 2]) {
                affectedRowsVal = badAffectedRows;
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 409 && /already been processed/i.test(err.message)
                );
                assert.equal(txConn.commitCount, 0);
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }

            assert.equal(insertPaymentMock.mock.callCount(), 3);
            assert.equal(markPaidMock.mock.callCount(), 3);
            assert.equal(stockMoveMock.mock.callCount(), 0);
            assert.equal(deductMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('always releases DB connection without rollback on beginTransaction() error and preserves original error if rollback() throws', async (t) => {
            let connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('DB_BEGIN_TIMEOUT') });
            let activeConn = null;

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async (orderId) => makeOrderRow({ id: orderId }));
            t.mock.method(paymentModel, 'getShopSettings', async () => ({ base_currency: 'USD', exchange_rate: 4100 }));
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            t.mock.method(paymentModel, 'insertPayment', async () => 510);
            t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 0);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                        ipAddress: '127.0.0.1'
                    }),
                /DB_BEGIN_TIMEOUT/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.commitCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('CONN_LOST_ON_ROLLBACK') });
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5.00 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 409
            );
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.commitCount, 0);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('validates KHR rounding, cross-currency & single-field explicit change, +/-0.05 tolerance, $0 comp negatives, post-conversion overflows, and invalid configs', async (t) => {
            let currentOrder = makeOrderRow({ subtotal: 5.00, total: 5.00 });
            let currentSettings = { base_currency: 'USD', exchange_rate: 4100 };
            let insertedPayment = null;
            let txConn = createTrackedTxConnection();

            t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
            t.mock.method(shiftModel, 'findShiftForShare', async (shiftId) => ({ id: shiftId, user_id: 2, status: 'OPEN' }));
            t.mock.method(paymentModel, 'findPaymentByIdempotencyKey', async () => null);
            t.mock.method(paymentModel, 'findOrderForPayment', async () => currentOrder);
            t.mock.method(paymentModel, 'getShopSettings', async () => currentSettings);
            t.mock.method(paymentModel, 'getOrderItemsForRecipeDeduction', async () => ({ items: [], addons: [] }));
            t.mock.method(paymentModel, 'insertPayment', async (payload) => {
                insertedPayment = payload;
                return 511;
            });
            t.mock.method(paymentModel, 'updateOrderStatusToPaid', async () => 1);
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(paymentModel, 'findPaymentById', async (id) => ({ id }));
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 1. Invalid method/currency/change_currency rejected BEFORE opening DB connection
            for (const badPayload of [
                { order_id: 601, method: 'CRYPTO', currency: 'USD', received_amount: 5 },
                { order_id: 601, method: 'CASH', currency: 'EUR', received_amount: 5 },
                { order_id: 601, method: 'CASH', currency: 'USD', change_currency: 'EUR', received_amount: 5 }
            ]) {
                await assert.rejects(
                    () => paymentService.processPayment({ user: { id: 2, role: 'STAFF' }, paymentData: badPayload, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 400
                );
            }
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. KHR cash with fractional USD*rate product ($1.23 * 4050 = 4981.5 -> Math.round = 4982)
            currentOrder = makeOrderRow({ subtotal: 1.23, total: 1.23 });
            currentSettings = { base_currency: 'USD', exchange_rate: 4050 };
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'KHR', received_amount: 10000 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.amount, 4982);
            assert.equal(insertedPayment.amountUsd, 1.23);
            assert.equal(insertedPayment.exchangeRate, 4050);
            assert.equal(insertedPayment.changeUsd, 0);
            assert.equal(insertedPayment.changeKhr, 5018);

            // 3. USD cash with KHR change ($4.45 bill, $10 received -> $5.55 * 4100 = 22755 KHR)
            currentSettings = { base_currency: 'USD', exchange_rate: 4100 };
            currentOrder = makeOrderRow({ subtotal: 4.45, total: 4.45 });
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', change_currency: 'KHR', received_amount: 10 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.changeUsd, 0);
            assert.equal(insertedPayment.changeKhr, 22755);

            // 4. KHR cash with non-integer USD change ($5.00 @ 4100 = 20500, 25000 received -> 4500/4100 = 1.09756... -> 1.10)
            currentOrder = makeOrderRow({ subtotal: 5.00, total: 5.00 });
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'KHR', change_currency: 'USD', received_amount: 25000 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.changeUsd, 1.1);
            assert.equal(insertedPayment.changeKhr, 0);

            // 5. Explicit single-field change_khr ONLY (omitting change_usd) AND change_usd ONLY (omitting change_khr)
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 10, change_khr: 20500 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.changeUsd, 0);
            assert.equal(insertedPayment.changeKhr, 20500);

            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 10, change_usd: 5 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.changeUsd, 5);
            assert.equal(insertedPayment.changeKhr, 0);

            // 6. Cash balance tolerance boundary: +0.05 passes, +0.06 (under-change) and -0.06 (over-change) reject
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 10, change_usd: 4.95 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.changeUsd, 4.95);

            for (const badChangeUsd of [4.94, 5.06]) {
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 10, change_usd: badChangeUsd },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /do not balance/i.test(err.message)
                );
            }

            // 7. Coerced and negative explicit change_usd / change_khr (even within $0.05 tolerance!) must reject in parsePaymentDecimal
            for (const badChangeFields of [
                { change_usd: '0x05' },
                { change_khr: '0x00' },
                { change_usd: -0.04, change_khr: 0 },
                { change_usd: 0, change_khr: -100 }
            ]) {
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5, ...badChangeFields },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /valid non-negative number/i.test(err.message)
                );
            }

            // 8. 100% comp order ($0 total): omitted received_amount succeeds, while -0.004 MUST reject in parsePaymentDecimal (not masked by < amount!)
            currentOrder = makeOrderRow({ subtotal: 5.00, total: 0 });
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD' },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.amount, 0);
            assert.equal(insertedPayment.receivedAmount, 0);

            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: -0.004 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /valid non-negative number/i.test(err.message)
            );

            // 9. Missing received_amount on positive CASH bill -> 400
            currentOrder = makeOrderRow({ subtotal: 5.00, total: 5.00 });
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /required for CASH/i.test(err.message)
            );

            // 10. Coerced/negative/non-finite received_amount -> specifically 'valid non-negative number'; overflow -> specifically 'out of valid range'
            for (const badType of ['', '   ', [], true, false, '0x10', '0x0', { valueOf: () => 5 }, NaN, Infinity, -0.004]) {
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: badType },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /valid non-negative number/i.test(err.message),
                    `Expected parsePaymentDecimal type/sign error for ${String(badType)}`
                );
            }
            for (const overflowVal of [999999999999.995, 1e15]) {
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: overflowVal },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /out of valid range/i.test(err.message)
                );
            }

            // 11. Post-conversion DECIMAL(14,2) overflow guards: KHR amount > MAX_DECIMAL_14_2 and USD->KHR changeKhr > MAX_DECIMAL_14_2
            currentOrder = makeOrderRow({ subtotal: 500000000000, total: 500000000000 });
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'KHQR', currency: 'KHR' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /Payment amount is out of valid range/i.test(err.message)
            );

            currentOrder = makeOrderRow({ subtotal: 5.00, total: 5.00 });
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', change_currency: 'KHR', received_amount: 500000000000 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /Change amount is out of valid range/i.test(err.message)
            );

            // 12. Invalid order subtotal/total (including NaN, Infinity, negative subtotal)
            for (const badOrder of [
                makeOrderRow({ subtotal: 0, total: 0 }),
                makeOrderRow({ subtotal: -5, total: 0 }),
                makeOrderRow({ subtotal: NaN, total: 5 }),
                makeOrderRow({ subtotal: Infinity, total: 5 }),
                makeOrderRow({ subtotal: 5, total: -1 })
            ]) {
                currentOrder = badOrder;
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /subtotal must be greater than 0/i.test(err.message)
                );
            }

            currentOrder = makeOrderRow({ subtotal: 5, total: 1e15 });
            await assert.rejects(
                () =>
                    paymentService.processPayment({
                        user: { id: 2, role: 'STAFF' },
                        paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5 },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /Order total is out of valid range/i.test(err.message)
            );

            // 13. Invalid shop exchange_rate (including 0 and NaN) rejects 400, while null falls back to 4100
            currentOrder = makeOrderRow({ subtotal: 5.00, total: 5.00 });
            for (const badRate of [0, -100, 'invalid', Infinity]) {
                currentSettings = { base_currency: 'USD', exchange_rate: badRate };
                await assert.rejects(
                    () =>
                        paymentService.processPayment({
                            user: { id: 2, role: 'STAFF' },
                            paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5 },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /exchange rate/i.test(err.message)
                );
            }

            currentSettings = { base_currency: 'USD', exchange_rate: null };
            await paymentService.processPayment({
                user: { id: 2, role: 'STAFF' },
                paymentData: { order_id: 601, method: 'CASH', currency: 'USD', received_amount: 5 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayment.khrPerUsd, 4100);
        });
    });
});
