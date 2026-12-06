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
const orderModel = require('../src/modules/orders/order.model');
const orderService = require('../src/modules/orders/order.service');
const shiftModel = require('../src/modules/shifts/shift.model');
const discountCodeModel = require('../src/modules/discount-codes/discount-code.model');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

const makeExistingOrder = (overrides = {}) => ({
    id: 601,
    receipt_no: 'RCP-20261206-0001',
    status: 'OPEN',
    shift_id: 10,
    order_type: 'TAKEAWAY',
    table_no: null,
    subtotal: 4.00,
    note: 'Less ice',
    updated_at: '2026-12-06T05:00:00.000Z',
    cashier: { id: 2, name: 'Cashier A' },
    discount: {
        code_id: null,
        type: 'NONE',
        value: 0,
        amount: 0,
        approved_by: null,
        reason: null
    },
    ...overrides
});

const makeLockedRowFromOrder = (order, overrides = {}) => ({
    id: order.id,
    receipt_no: order.receipt_no,
    cashier_id: order.cashier.id,
    shift_id: order.shift_id,
    order_type: order.order_type,
    table_no: order.table_no ?? null,
    status: order.status,
    subtotal: order.subtotal,
    discount_code_id: order.discount?.code_id ?? null,
    discount_type: order.discount?.type ?? 'NONE',
    discount_value: order.discount?.value ?? 0,
    discount_amount: order.discount?.amount ?? 0,
    discount_approved_by: order.discount?.approved_by?.id ?? null,
    discount_reason: order.discount?.reason ?? null,
    note: order.note ?? null,
    updated_at: order.updated_at,
    ...overrides
});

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

const makePromoRecord = (id, code, overrides = {}) => ({
    id,
    code,
    name: `Promo ${code}`,
    discount_type: 'PERCENT',
    discount_value: 10,
    min_order_amount: 0,
    max_uses: 100,
    used_count: 1,
    is_active: true,
    is_not_started: false,
    is_expired: false,
    is_exhausted: false,
    created_by: { id: 1, name: 'Shop Owner' },
    ...overrides
});

describe('Critical Finding #4: updateOrder FOR UPDATE row lock, stale-snapshot guard & affectedRows check', () => {
    describe('orderModel.findOrderForUpdate SQL lock contract', () => {
        it('executes ordered SELECT (all 16 locked-row columns + DOUBLE casts) FROM orders WHERE id = ? LIMIT 1 FOR UPDATE', async () => {
            assert.equal(typeof orderModel.findOrderForUpdate, 'function');

            const queries = [];
            const fakeRow = makeLockedRowFromOrder(makeExistingOrder());
            const fakeConn = {
                async query(sql, params) {
                    queries.push({ sql, params });
                    return [[fakeRow]];
                }
            };

            const row = await orderModel.findOrderForUpdate(601, fakeConn);
            assert.deepEqual(row, fakeRow);
            assert.equal(queries.length, 1);

            const sql = queries[0].sql;
            assert.match(
                sql,
                /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+orders\s+WHERE\s+id\s*=\s*\?\s+LIMIT\s+1\s+FOR\s+UPDATE\s*$/i
            );
            assert.deepEqual(queries[0].params, [601]);

            const projection = sql.match(/SELECT\s+([\s\S]+?)\s+FROM\s+orders/i)[1];
            const requiredColumnPatterns = [
                /\bid\b/,
                /\breceipt_no\b/,
                /\bcashier_id\b/,
                /\bshift_id\b/,
                /\border_type\b/,
                /\btable_no\b/,
                /\bstatus\b/,
                /CAST\s*\(\s*subtotal\s+AS\s+DOUBLE\s*\)\s+AS\s+subtotal/i,
                /\bdiscount_code_id\b/,
                /\bdiscount_type\b/,
                /CAST\s*\(\s*discount_value\s+AS\s+DOUBLE\s*\)\s+AS\s+discount_value/i,
                /CAST\s*\(\s*discount_amount\s+AS\s+DOUBLE\s*\)\s+AS\s+discount_amount/i,
                /\bdiscount_approved_by\b/,
                /\bdiscount_reason\b/,
                /\bnote\b/,
                /\bupdated_at\b/
            ];
            for (const pattern of requiredColumnPatterns) {
                assert.match(projection, pattern, `Expected findOrderForUpdate SELECT to include ${pattern}`);
            }

            const emptyConn = { async query() { return [[]]; } };
            assert.equal(await orderModel.findOrderForUpdate(999, emptyConn), null);
        });
    });

    describe('orderService.updateOrder concurrency & transaction safety', () => {
        it('aborts and rolls back without mutating order_items or discount_codes if order became PAID before FOR UPDATE lock', async (t) => {
            const events = [];
            const existingOrder = makeExistingOrder({
                discount: { code_id: 10, type: 'PERCENT', value: 10, amount: 0.40, approved_by: { id: 1 }, reason: 'VIP10' }
            });
            const txConn = createTrackedTxConnection({ events });

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async (id, conn) => {
                assert.equal(id, 601);
                assert.equal(conn, txConn);
                events.push('findOrderForUpdate');
                return makeLockedRowFromOrder(existingOrder, { status: 'PAID' });
            });
            t.mock.method(shiftModel, 'findShiftById', async () => ({ id: 10, status: 'OPEN' }));
            t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
                {
                    variant_id: 100,
                    variant_name: 'Regular',
                    price: 5.00,
                    variant_active: 1,
                    product_id: 50,
                    product_name: 'Latte',
                    product_type: 'DRINK',
                    product_active: 1
                }
            ]);
            t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
            const deleteItemsMock = t.mock.method(orderModel, 'deleteOrderItemsByOrderId', async () => 1);
            const insertItemMock = t.mock.method(orderModel, 'insertOrderItem', async () => 701);
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => 0);
            const decrementCodeMock = t.mock.method(discountCodeModel, 'decrementUsedCount', async () => true);
            const incrementCodeMock = t.mock.method(discountCodeModel, 'incrementUsedCount', async () => true);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => txConn);

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 1, role: 'OWNER' },
                        orderData: {
                            discount_type: 'NONE',
                            items: [{ variant_id: 100, quantity: 1 }]
                        },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /PAID/i.test(err.message)
            );

            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'rollback',
                'release'
            ]);
            assert.equal(txConn.commitCount, 0);
            assert.equal(txConn.rollbackCount, 1);
            assert.equal(txConn.releaseCount, 1);
            assert.equal(deleteItemsMock.mock.callCount(), 0);
            assert.equal(insertItemMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
            assert.equal(decrementCodeMock.mock.callCount(), 0);
            assert.equal(incrementCodeMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('rejects with 400 for CANCELLED/REFUNDED and 404 for deleted order before FOR UPDATE lock', async (t) => {
            const existingOrder = makeExistingOrder();
            let lockedRowResult = makeLockedRowFromOrder(existingOrder, { status: 'CANCELLED' });
            let txConn = createTrackedTxConnection();

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () => lockedRowResult);
            t.mock.method(shiftModel, 'findShiftById', async () => ({ id: 10, status: 'OPEN' }));
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => 0);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            for (const terminalStatus of ['CANCELLED', 'REFUNDED']) {
                lockedRowResult = makeLockedRowFromOrder(existingOrder, { status: terminalStatus });
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: 601,
                            user: { id: 1, role: 'OWNER' },
                            orderData: { note: 'Updated note' },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && err.message.includes(terminalStatus)
                );
                assert.equal(txConn.commitCount, 0);
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }

            lockedRowResult = null;
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 1, role: 'OWNER' },
                        orderData: { note: 'Updated note' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 404
            );
            assert.equal(txConn.commitCount, 0);
            assert.equal(txConn.rollbackCount, 1);
            assert.equal(txConn.releaseCount, 1);
            assert.equal(updateOrderMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('re-verifies STAFF ownership under FOR UPDATE lock with numeric/string ID coercion', async (t) => {
            const existingOrder = makeExistingOrder({ cashier: { id: 2, name: 'Cashier A' } });
            let lockedCashierId = 99;
            let txConn = createTrackedTxConnection();

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () =>
                makeLockedRowFromOrder(existingOrder, { cashier_id: lockedCashierId })
            );
            t.mock.method(shiftModel, 'findShiftById', async () => ({ id: 10, status: 'OPEN' }));
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 2, role: 'STAFF' },
                        orderData: { note: 'Staff edit' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 403
            );
            assert.equal(txConn.rollbackCount, 1);
            assert.equal(txConn.commitCount, 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            // Matching STAFF ownership succeeds with string locked cashier_id vs numeric user.id
            lockedCashierId = '2';
            await orderService.updateOrder({
                orderId: 601,
                user: { id: 2, role: 'STAFF' },
                orderData: { note: 'Staff edit' },
                ipAddress: '127.0.0.1'
            });
            assert.equal(txConn.commitCount, 1);
            assert.equal(txConn.rollbackCount, 0);

            // Matching STAFF ownership succeeds with numeric locked cashier_id vs string user.id
            lockedCashierId = 2;
            await orderService.updateOrder({
                orderId: 601,
                user: { id: '2', role: 'STAFF' },
                orderData: { note: 'Staff edit 2' },
                ipAddress: '127.0.0.1'
            });
            assert.equal(txConn.commitCount, 1);
            assert.equal(txConn.rollbackCount, 0);
            assert.equal(updateOrderMock.mock.callCount(), 2);
        });

        it('throws 409 Conflict and rolls back all item/discount mutations when updateOrderById returns affectedRows !== 1', async (t) => {
            const existingOrder = makeExistingOrder({
                discount: { code_id: 10, type: 'PERCENT', value: 10, amount: 0.40, approved_by: { id: 1 }, reason: 'VIP10' }
            });
            let affectedRowsReturn = 0;
            let txConn = createTrackedTxConnection();

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () => makeLockedRowFromOrder(existingOrder));
            t.mock.method(shiftModel, 'findShiftById', async () => ({ id: 10, status: 'OPEN' }));
            t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
                {
                    variant_id: 100,
                    variant_name: 'Regular',
                    price: 5.00,
                    variant_active: 1,
                    product_id: 50,
                    product_name: 'Latte',
                    product_type: 'DRINK',
                    product_active: 1
                }
            ]);
            t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
            const deleteItemsMock = t.mock.method(orderModel, 'deleteOrderItemsByOrderId', async () => 1);
            const insertItemMock = t.mock.method(orderModel, 'insertOrderItem', async () => 701);
            const decrementCodeMock = t.mock.method(discountCodeModel, 'decrementUsedCount', async () => true);
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => affectedRowsReturn);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            for (const badAffectedRows of [0, undefined, 2]) {
                affectedRowsReturn = badAffectedRows;
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: 601,
                            user: { id: 1, role: 'OWNER' },
                            orderData: {
                                discount_type: 'NONE',
                                items: [{ variant_id: 100, quantity: 1 }]
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 409 && /status changed concurrently/i.test(err.message)
                );

                assert.equal(txConn.commitCount, 0);
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }

            assert.equal(decrementCodeMock.mock.callCount(), 3);
            assert.equal(deleteItemsMock.mock.callCount(), 3);
            assert.equal(insertItemMock.mock.callCount(), 3);
            assert.equal(updateOrderMock.mock.callCount(), 3);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('rejects closed or missing shift both before and inside the transaction using lockedOrder.shift_id', async (t) => {
            const existingOrder = makeExistingOrder({ shift_id: 10 });
            let lockedShiftId = 10;
            let preShift = { id: 10, status: 'OPEN' };
            let txShiftsById = { 10: { id: 10, status: 'CLOSED' } };
            const txShiftIdsQueried = [];
            let txConn = createTrackedTxConnection();

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () =>
                makeLockedRowFromOrder(existingOrder, { shift_id: lockedShiftId })
            );
            t.mock.method(shiftModel, 'findShiftById', async (shiftId, conn) => {
                if (conn === txConn) {
                    txShiftIdsQueried.push(shiftId);
                    return txShiftsById[shiftId] ?? null;
                }
                return preShift;
            });
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 1. Pre-check rejects BOTH null and CLOSED shift without acquiring DB connection
            for (const badPreShift of [null, { id: 10, status: 'CLOSED' }]) {
                preShift = badPreShift;
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: 601,
                            user: { id: 1, role: 'OWNER' },
                            orderData: { note: 'Pre-check shift fail' },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /closed shift/i.test(err.message)
                );
            }
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. Shift closes or disappears concurrently inside transaction (for same shift_id)
            preShift = { id: 10, status: 'OPEN' };
            for (const badTxShift of [{ id: 10, status: 'CLOSED' }, null]) {
                lockedShiftId = 10;
                txShiftsById = { 10: badTxShift };
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: 601,
                            user: { id: 1, role: 'OWNER' },
                            orderData: { note: 'Late edit' },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /closed shift/i.test(err.message)
                );
                assert.equal(txConn.commitCount, 0);
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }

            // 3. Proves in-tx shift lookup uses lockedOrder.shift_id (11), not existingOrder.shift_id (10)
            lockedShiftId = 11;
            txShiftsById = {
                10: { id: 10, status: 'OPEN' },
                11: { id: 11, status: 'CLOSED' }
            };
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 1, role: 'OWNER' },
                        orderData: { note: 'Locked shift id check' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /closed shift/i.test(err.message)
            );
            assert.deepEqual(txShiftIdsQueried, [10, 10, 11]);
            assert.equal(updateOrderMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('detects concurrent stale-snapshot mutation on every tracked order field and rolls back with 409 Conflict', async (t) => {
            const existingOrder = makeExistingOrder({
                order_type: 'DINE_IN',
                table_no: 'T1',
                subtotal: 4.00,
                note: 'Hot',
                updated_at: '2026-12-06T05:00:00.000Z',
                discount: {
                    code_id: 10,
                    type: 'PERCENT',
                    value: 10,
                    amount: 0.40,
                    approved_by: { id: 1, name: 'Shop Owner' },
                    reason: 'VIP10'
                }
            });

            let lockedOverrides = {};
            let txConn = createTrackedTxConnection();

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () =>
                makeLockedRowFromOrder(existingOrder, lockedOverrides)
            );
            t.mock.method(shiftModel, 'findShiftById', async () => ({ id: 10, status: 'OPEN' }));
            t.mock.method(discountCodeModel, 'findDiscountCodeById', async () => makePromoRecord(10, 'VIP10'));
            t.mock.method(orderModel, 'findUserRoleById', async () => ({ id: 1, name: 'Owner', role: 'OWNER', is_active: true }));
            const decrementCodeMock = t.mock.method(discountCodeModel, 'decrementUsedCount', async () => true);
            const incrementCodeMock = t.mock.method(discountCodeModel, 'incrementUsedCount', async () => true);
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            const concurrentMutations = [
                { label: 'subtotal', overrides: { subtotal: 8.00 } },
                { label: 'discount_code_id', overrides: { discount_code_id: 20 } },
                { label: 'discount_type', overrides: { discount_type: 'FIXED' } },
                { label: 'discount_value', overrides: { discount_value: 20 } },
                { label: 'discount_amount', overrides: { discount_amount: 0.80 } },
                { label: 'discount_approved_by', overrides: { discount_approved_by: 99 } },
                { label: 'discount_reason', overrides: { discount_reason: 'Other reason' } },
                { label: 'order_type', overrides: { order_type: 'TAKEAWAY' } },
                { label: 'table_no', overrides: { table_no: 'T2' } },
                { label: 'note', overrides: { note: 'Iced' } },
                { label: 'updated_at', overrides: { updated_at: '2026-12-06T05:00:05.000Z' } }
            ];

            for (const m of concurrentMutations) {
                lockedOverrides = m.overrides;
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: 601,
                            user: { id: 1, role: 'OWNER' },
                            orderData: { note: 'Concurrent edit' },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 409 && /concurrently/i.test(err.message),
                    `Expected 409 Conflict when locked row changed ${m.label}`
                );
                assert.equal(txConn.commitCount, 0);
                assert.equal(txConn.rollbackCount, 1);
                assert.equal(txConn.releaseCount, 1);
            }

            assert.equal(decrementCodeMock.mock.callCount(), 0);
            assert.equal(incrementCodeMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);
        });

        it('handles real MySQL Date instances, numeric string fields, and null/invalid updated_at without false 409', async (t) => {
            let currentOrder = makeExistingOrder({
                table_no: undefined,
                note: undefined,
                subtotal: 4.00,
                updated_at: new Date('2026-12-06T05:00:00.000Z'),
                discount: {
                    code_id: 10,
                    type: 'PERCENT',
                    value: 10,
                    amount: 0.40,
                    approved_by: { id: 1, name: 'Shop Owner' },
                    reason: 'VIP10'
                }
            });
            let lockedRow = makeLockedRowFromOrder(currentOrder, {
                subtotal: '4.00',
                discount_code_id: '10',
                discount_value: '10.00',
                discount_amount: '0.40',
                discount_approved_by: '1',
                table_no: null,
                note: null,
                // Distinct Date instance at exact same instant (real mysql2 behavior)
                updated_at: new Date('2026-12-06T05:00:00.000Z')
            });
            let txConn = createTrackedTxConnection();

            t.mock.method(orderModel, 'findOrderById', async () => currentOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () => lockedRow);
            t.mock.method(shiftModel, 'findShiftById', async () => ({ id: 10, status: 'OPEN' }));
            t.mock.method(discountCodeModel, 'findDiscountCodeById', async () => makePromoRecord(10, 'VIP10'));
            t.mock.method(orderModel, 'findUserRoleById', async () => ({ id: 1, name: 'Owner', role: 'OWNER', is_active: true }));
            const decrementCodeMock = t.mock.method(discountCodeModel, 'decrementUsedCount', async () => true);
            const incrementCodeMock = t.mock.method(discountCodeModel, 'incrementUsedCount', async () => true);
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => 1);
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection();
                return txConn;
            });

            // 1. Distinct Date objects at same instant + string decimals/IDs + undefined/null parity -> MUST SUCCEED
            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: { note: 'Same instant Date' },
                ipAddress: '127.0.0.1'
            });
            assert.equal(txConn.commitCount, 1);
            assert.equal(decrementCodeMock.mock.callCount(), 0);
            assert.equal(incrementCodeMock.mock.callCount(), 0);

            // 2. Distinct Date objects at DIFFERENT instants -> MUST 409 Conflict
            lockedRow = { ...lockedRow, updated_at: new Date('2026-12-06T05:00:01.000Z') };
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 1, role: 'OWNER' },
                        orderData: { note: 'Different instant Date' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 409 && /concurrently/i.test(err.message)
            );
            assert.equal(txConn.rollbackCount, 1);

            // 3. Nullable / invalid updated_at guards & missing discount object fallback -> no false 409
            const nonConflictingDatePairs = [
                { pre: null, locked: new Date('2026-12-06T05:00:00.000Z') },
                { pre: new Date('2026-12-06T05:00:00.000Z'), locked: null },
                { pre: 'not-a-date', locked: new Date('2026-12-06T05:00:00.000Z') },
                { pre: new Date('2026-12-06T05:00:00.000Z'), locked: 'not-a-date' }
            ];
            for (const pair of nonConflictingDatePairs) {
                currentOrder = makeExistingOrder({ updated_at: pair.pre, discount: undefined });
                lockedRow = makeLockedRowFromOrder(currentOrder, {
                    discount_code_id: null,
                    discount_type: 'NONE',
                    discount_value: 0,
                    discount_amount: 0,
                    discount_approved_by: null,
                    discount_reason: null,
                    updated_at: pair.locked
                });
                await orderService.updateOrder({
                    orderId: 601,
                    user: { id: 1, role: 'OWNER' },
                    orderData: { note: 'Timestamp edge case' },
                    ipAddress: '127.0.0.1'
                });
                assert.equal(txConn.commitCount, 1);
            }
            assert.equal(updateOrderMock.mock.callCount(), 5);
        });

        it('always releases DB connection without rollback on beginTransaction() failure and preserves original error if rollback() throws', async (t) => {
            const existingOrder = makeExistingOrder();
            let connFactory = () => createTrackedTxConnection({ beginTransactionError: new Error('DB_BEGIN_TIMEOUT') });
            let activeConn = null;

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () => makeLockedRowFromOrder(existingOrder));
            t.mock.method(shiftModel, 'findShiftById', async () => ({ id: 10, status: 'OPEN' }));
            t.mock.method(orderModel, 'updateOrderById', async () => 0);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. beginTransaction() throws: release called once, rollback NOT called
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 1, role: 'OWNER' },
                        orderData: { note: 'Begin error' },
                        ipAddress: '127.0.0.1'
                    }),
                /DB_BEGIN_TIMEOUT/
            );
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.commitCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            // 2. rollback() throws after 409: original 409 Conflict is preserved, logged, and connection released
            connFactory = () => createTrackedTxConnection({ rollbackError: new Error('CONN_LOST_ON_ROLLBACK') });
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 1, role: 'OWNER' },
                        orderData: { note: 'Rollback error' },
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

        it('orders discount_codes mutations by numeric ascending ID (including string "10" <-> "2"), handles add/clear/same promo, and rolls back on exhausted promo', async (t) => {
            let events = [];
            let currentOrder = makeExistingOrder({
                discount: { code_id: '10', type: 'PERCENT', value: 10, amount: 0.40, approved_by: { id: 1 }, reason: 'OLD10' }
            });
            let lockedCodeIdOverride = '10';
            let lookupPromo = makePromoRecord('2', 'NEW2');
            let incrementResult = true;
            let txConn = createTrackedTxConnection({ events });

            t.mock.method(orderModel, 'findOrderById', async () => currentOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async () => {
                events.push('findOrderForUpdate');
                return makeLockedRowFromOrder(currentOrder, { discount_code_id: lockedCodeIdOverride });
            });
            t.mock.method(shiftModel, 'findShiftById', async (shiftId, conn) => {
                if (conn === txConn) events.push('findShiftById:tx');
                return { id: shiftId, status: 'OPEN' };
            });
            t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => lookupPromo);
            t.mock.method(discountCodeModel, 'findDiscountCodeById', async () => lookupPromo);
            t.mock.method(orderModel, 'findUserRoleById', async () => ({ id: 1, name: 'Owner', role: 'OWNER', is_active: true }));
            t.mock.method(discountCodeModel, 'incrementUsedCount', async (id, conn) => {
                assert.equal(conn, txConn);
                assert.equal(typeof id, 'number');
                events.push(`incrementUsedCount:${id}`);
                return incrementResult;
            });
            t.mock.method(discountCodeModel, 'decrementUsedCount', async (id, conn) => {
                assert.equal(conn, txConn);
                assert.equal(typeof id, 'number');
                events.push(`decrementUsedCount:${id}`);
                return true;
            });
            t.mock.method(orderModel, 'updateOrderById', async (_payload, conn) => {
                assert.equal(conn, txConn);
                events.push('updateOrderById');
                return 1;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                txConn = createTrackedTxConnection({ events });
                return txConn;
            });

            // 1. Switch "10" -> "2": numeric 2 < 10 (even though string "10" < "2"!), so increment(2) MUST run BEFORE decrement(10)
            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: { discount_code: 'NEW2' },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'findShiftById:tx',
                'incrementUsedCount:2',
                'decrementUsedCount:10',
                'updateOrderById',
                'commit',
                'release'
            ]);

            // 2. Switch "2" -> "10": numeric 2 < 10, so decrement(2) MUST run BEFORE increment(10)
            events = [];
            currentOrder = makeExistingOrder({
                discount: { code_id: '2', type: 'PERCENT', value: 10, amount: 0.40, approved_by: { id: 1 }, reason: 'OLD2' }
            });
            lockedCodeIdOverride = '2';
            lookupPromo = makePromoRecord('10', 'NEW10');
            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: { discount_code: 'NEW10' },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'findShiftById:tx',
                'decrementUsedCount:2',
                'incrementUsedCount:10',
                'updateOrderById',
                'commit',
                'release'
            ]);

            // 3. Clear promo ("2" -> NONE): only decrement(2)
            events = [];
            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: { discount_type: 'NONE' },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'findShiftById:tx',
                'decrementUsedCount:2',
                'updateOrderById',
                'commit',
                'release'
            ]);

            // 4. Add promo (NONE -> 10): only increment(10)
            events = [];
            currentOrder = makeExistingOrder();
            lockedCodeIdOverride = null;
            lookupPromo = makePromoRecord(10, 'NEW10');
            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: { discount_code: 'NEW10' },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'findShiftById:tx',
                'incrementUsedCount:10',
                'updateOrderById',
                'commit',
                'release'
            ]);

            // 5. Same promo kept with mixed types (locked "10" vs lookup 10): neither decrement nor increment
            events = [];
            currentOrder = makeExistingOrder({
                discount: { code_id: '10', type: 'PERCENT', value: 10, amount: 0.40, approved_by: { id: 1 }, reason: 'NEW10' }
            });
            lockedCodeIdOverride = '10';
            lookupPromo = makePromoRecord(10, 'NEW10');
            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: { note: 'Keep same promo' },
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'findShiftById:tx',
                'updateOrderById',
                'commit',
                'release'
            ]);

            // 6. Exhausted promo (incrementUsedCount returns false): throws 400 and rolls back
            events = [];
            incrementResult = false;
            lookupPromo = makePromoRecord(20, 'EXHAUSTED');
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 601,
                        user: { id: 1, role: 'OWNER' },
                        orderData: { discount_code: 'EXHAUSTED' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /maximum usage limit/i.test(err.message)
            );
            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'findShiftById:tx',
                'decrementUsedCount:10',
                'incrementUsedCount:20',
                'rollback',
                'release'
            ]);
        });

        it('replaces order_items and addons only after acquiring FOR UPDATE lock and verifying invariants', async (t) => {
            const events = [];
            const existingOrder = makeExistingOrder();
            const txConn = createTrackedTxConnection({ events });

            t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
            t.mock.method(orderModel, 'findOrderForUpdate', async (_id, conn) => {
                assert.equal(conn, txConn);
                events.push('findOrderForUpdate');
                return makeLockedRowFromOrder(existingOrder);
            });
            t.mock.method(shiftModel, 'findShiftById', async (shiftId, conn) => {
                if (conn === txConn) events.push('findShiftById:tx');
                return { id: shiftId, status: 'OPEN' };
            });
            t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
                {
                    variant_id: 100,
                    variant_name: 'Regular',
                    price: 3.00,
                    variant_active: 1,
                    product_id: 50,
                    product_name: 'Latte',
                    product_type: 'DRINK',
                    product_active: 1
                },
                {
                    variant_id: 200,
                    variant_name: 'Regular',
                    price: 0.50,
                    variant_active: 1,
                    product_id: 60,
                    product_name: 'Extra Shot',
                    product_type: 'ADDON',
                    product_active: 1
                }
            ]);
            t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
            t.mock.method(orderModel, 'deleteOrderItemsByOrderId', async (_id, conn) => {
                assert.equal(conn, txConn);
                events.push('deleteOrderItemsByOrderId');
                return 1;
            });
            t.mock.method(orderModel, 'insertOrderItem', async (_item, conn) => {
                assert.equal(conn, txConn);
                events.push('insertOrderItem');
                return 701;
            });
            t.mock.method(orderModel, 'insertOrderItemAddon', async (_addon, conn) => {
                assert.equal(conn, txConn);
                events.push('insertOrderItemAddon');
                return 801;
            });
            t.mock.method(orderModel, 'updateOrderById', async (_payload, conn) => {
                assert.equal(conn, txConn);
                events.push('updateOrderById');
                return 1;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => txConn);

            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    items: [
                        {
                            variant_id: 100,
                            quantity: 1,
                            addons: [{ addon_variant_id: 200, quantity: 1 }]
                        }
                    ]
                },
                ipAddress: '127.0.0.1'
            });

            assert.deepEqual(events, [
                'beginTransaction',
                'findOrderForUpdate',
                'findShiftById:tx',
                'deleteOrderItemsByOrderId',
                'insertOrderItem',
                'insertOrderItemAddon',
                'updateOrderById',
                'commit',
                'release'
            ]);
        });
    });
});
