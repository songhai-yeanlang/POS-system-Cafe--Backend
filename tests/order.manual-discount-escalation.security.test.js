const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const dotenv = require('dotenv');

// Stub dotenv.config so tests never read local .env secrets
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
const { clearApprovalFailures } = require('../src/middlewares/rate-limiter');
const orderModel = require('../src/modules/orders/order.model');
const orderService = require('../src/modules/orders/order.service');
const shiftModel = require('../src/modules/shifts/shift.model');
const discountCodeModel = require('../src/modules/discount-codes/discount-code.model');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

const OWNER_1_PASSWORD = 'OwnerOnePass#2026!';
const OWNER_1_HASH = bcrypt.hashSync(OWNER_1_PASSWORD, 4);
const OWNER_2_PASSWORD = 'OwnerTwoPass#2026!';
const OWNER_2_HASH = bcrypt.hashSync(OWNER_2_PASSWORD, 4);
const WRONG_OWNER_PASSWORD = 'WrongOwnerPass#9999!';

const OWNER_1 = {
    id: 1,
    name: 'Owner One',
    role: 'OWNER',
    is_active: true,
    password_hash: OWNER_1_HASH
};

const OWNER_2 = {
    id: 2,
    name: 'Owner Two',
    role: 'OWNER',
    is_active: true,
    password_hash: OWNER_2_HASH
};

const DEFAULT_STAFF_USER = { id: 10, role: 'STAFF' };
const DEFAULT_ORDER_ID = 701;
const DEFAULT_IP = '10.0.0.55';

const isDiscountForbiddenError = (err) =>
    Boolean(err) &&
    err.statusCode === 403 &&
    !/not authorized to update this order/i.test(err.message);

const makeVariant = (variantId, price, name = 'Latte') => ({
    variant_id: variantId,
    variant_name: 'Regular',
    price,
    variant_active: 1,
    product_id: variantId + 1000,
    product_name: name,
    product_type: 'DRINK',
    product_active: 1
});

const makeExistingOrder = (overrides = {}) => ({
    id: DEFAULT_ORDER_ID,
    receipt_no: 'RCP-20261206-0701',
    status: 'OPEN',
    shift_id: 10,
    order_type: 'TAKEAWAY',
    table_no: null,
    subtotal: 2.00,
    note: 'Less ice',
    updated_at: '2026-12-06T05:00:00.000Z',
    cashier: { id: DEFAULT_STAFF_USER.id, name: 'Staff Cashier' },
    discount: {
        code_id: null,
        type: 'PERCENT',
        value: 50,
        amount: 1.00,
        approved_by: { id: OWNER_1.id, name: OWNER_1.name },
        reason: 'VIP guest'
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
    created_by: { id: OWNER_1.id, name: OWNER_1.name },
    ...overrides
});

const createTrackedTxConnection = () => {
    const conn = {
        beginCount: 0,
        commitCount: 0,
        rollbackCount: 0,
        releaseCount: 0,
        async beginTransaction() {
            conn.beginCount += 1;
        },
        async query() {
            return [[]];
        },
        async commit() {
            conn.commitCount += 1;
        },
        async rollback() {
            conn.rollbackCount += 1;
        },
        release() {
            conn.releaseCount += 1;
        }
    };
    return conn;
};

const setupUpdateOrderMocks = (
    t,
    {
        existingOrder,
        variants = [],
        activeOwners = [OWNER_1, OWNER_2],
        promos = []
    }
) => {
    const txConn = createTrackedTxConnection();
    const updatedPayloads = [];
    const auditEntries = [];

    t.mock.method(orderModel, 'findOrderById', async () => existingOrder);
    t.mock.method(orderModel, 'findOrderForUpdate', async (id, conn) => {
        assert.equal(id, existingOrder.id);
        assert.equal(conn, txConn);
        return makeLockedRowFromOrder(existingOrder);
    });
    t.mock.method(shiftModel, 'findShiftById', async (shiftId) => ({
        id: shiftId,
        status: 'OPEN'
    }));
    t.mock.method(orderModel, 'getVariantsDetailsByIds', async (ids) =>
        variants.filter((v) => ids.includes(v.variant_id))
    );
    t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
    t.mock.method(orderModel, 'findUserRoleById', async (userId) =>
        activeOwners.find((o) => Number(o.id) === Number(userId)) || null
    );
    t.mock.method(orderModel, 'findAllActiveOwners', async () => activeOwners);
    t.mock.method(discountCodeModel, 'findDiscountCodeById', async (id) =>
        promos.find((p) => Number(p.id) === Number(id)) || null
    );
    t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async (code) =>
        promos.find((p) => p.code === code) || null
    );
    const decrementCodeMock = t.mock.method(discountCodeModel, 'decrementUsedCount', async () => true);
    const incrementCodeMock = t.mock.method(discountCodeModel, 'incrementUsedCount', async () => true);
    t.mock.method(orderModel, 'deleteOrderItemsByOrderId', async () => 1);
    t.mock.method(orderModel, 'insertOrderItem', async () => 901);
    t.mock.method(orderModel, 'insertOrderItemAddon', async () => 951);
    const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async (payload, conn) => {
        assert.equal(conn, txConn);
        updatedPayloads.push(payload);
        return 1;
    });
    t.mock.method(auditLogsModel, 'insertAuditLog', async (entry) => {
        auditEntries.push(entry);
        return auditEntries.length;
    });
    const getConnectionMock = t.mock.method(pool, 'getConnection', async () => txConn);

    return {
        txConn,
        getConnectionMock,
        updateOrderMock,
        updatedPayloads,
        auditEntries,
        decrementCodeMock,
        incrementCodeMock
    };
};

describe('Critical Finding C1: updateOrder manual discount escalation prevention', () => {
    describe('1 & 2. Path 2 (discount fields omitted) manual PERCENT subtotal escalation blocked', () => {
        it('rejects STAFF subtotal escalation ($2.00 -> $200.00) on manual PERCENT (50%) without OWNER password before DB connection', async (t) => {
            const existingOrder = makeExistingOrder();
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            items: [{ variant_id: 100, quantity: 100 }]
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects STAFF small rounding-boundary subtotal increase ($1.00 -> $1.04) on manual PERCENT (10%) without OWNER password before DB connection', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 1.00,
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 10,
                    amount: 0.10,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Small courtesy'
                }
            });
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(101, 1.04)]
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            items: [{ variant_id: 101, quantity: 1 }]
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });
    });

    describe('3 & 4. Path 1 (discount fields re-sent) escalation and discount_reason tampering blocked', () => {
        it('rejects STAFF subtotal escalation ($2.00 -> $200.00) when re-sending identical manual PERCENT (50%) fields without OWNER password', async (t) => {
            const existingOrder = makeExistingOrder();
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            items: [{ variant_id: 100, quantity: 100 }],
                            discount_type: 'PERCENT',
                            discount_value: 50,
                            discount_code: null,
                            discount_code_id: null,
                            discount_reason: 'VIP guest'
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects STAFF subtotal escalation ($2.00 -> $200.00) on Path 1 even when spoofing discount_approved_by: 1 without OWNER password', async (t) => {
            const existingOrder = makeExistingOrder();
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            items: [{ variant_id: 100, quantity: 100 }],
                            discount_type: 'PERCENT',
                            discount_value: 50,
                            discount_code: null,
                            discount_code_id: null,
                            discount_reason: 'VIP guest',
                            discount_approved_by: OWNER_1.id
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects STAFF tampering with discount_reason on unchanged subtotal ($2.00) and manual PERCENT (50%) without OWNER password', async (t) => {
            const existingOrder = makeExistingOrder();
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            discount_type: 'PERCENT',
                            discount_value: 50,
                            discount_code: null,
                            discount_code_id: null,
                            discount_reason: 'Altered reason'
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });
    });

    describe('5. Valid OWNER password re-approval succeeds on Path 2 and Path 1', () => {
        it('allows Path 2 subtotal increase ($2.00 -> $20.00) when STAFF provides Owner #2 owner_password and records discountApprovedBy = 2', async (t) => {
            clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`);
            t.after(() => clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`));

            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    owner_password: OWNER_2_PASSWORD
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(txConn.rollbackCount, 0);
            assert.equal(txConn.releaseCount, 1);
            assert.equal(updatedPayloads.length, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountType, 'PERCENT');
            assert.equal(updatedPayloads[0].discountValue, 50);
            assert.equal(updatedPayloads[0].discountAmount, 10);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_2.id);
            assert.equal(updatedPayloads[0].discountReason, 'VIP guest');
        });

        it('allows Path 2 subtotal increase ($2.00 -> $20.00) when STAFF provides Owner #2 approver_password and records discountApprovedBy = 2', async (t) => {
            clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`);
            t.after(() => clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`));

            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    approver_password: OWNER_2_PASSWORD
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(txConn.rollbackCount, 0);
            assert.equal(txConn.releaseCount, 1);
            assert.equal(updatedPayloads.length, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountAmount, 10);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_2.id);
            assert.equal(updatedPayloads[0].discountReason, 'VIP guest');
        });

        it('allows Path 1 subtotal increase ($2.00 -> $20.00) when STAFF provides Owner #2 owner_password and records discountApprovedBy = 2', async (t) => {
            clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`);
            t.after(() => clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`));

            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    discount_type: 'PERCENT',
                    discount_value: 50,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: 'VIP guest',
                    owner_password: OWNER_2_PASSWORD
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(txConn.rollbackCount, 0);
            assert.equal(txConn.releaseCount, 1);
            assert.equal(updatedPayloads.length, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountAmount, 10);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_2.id);
            assert.equal(updatedPayloads[0].discountReason, 'VIP guest');
        });

        it('allows Path 1 subtotal increase ($2.00 -> $20.00) with Owner #2 approver_password even when stale discount_approved_by: 1 is sent', async (t) => {
            clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`);
            t.after(() => clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`));

            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    discount_type: 'PERCENT',
                    discount_value: 50,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: 'VIP guest',
                    discount_approved_by: OWNER_1.id,
                    approver_password: OWNER_2_PASSWORD
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(txConn.rollbackCount, 0);
            assert.equal(txConn.releaseCount, 1);
            assert.equal(updatedPayloads.length, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountAmount, 10);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_2.id);
            assert.equal(updatedPayloads[0].discountReason, 'VIP guest');
        });
    });

    describe('6. Invalid OWNER password rejected, audited with orderId & ipAddress, and rate-limited', () => {
        it('rejects wrong owner_password on Path 2 with 403, logs DISCOUNT_APPROVAL_FAILED with recordId & ipAddress, and rate-limits with 429 after 5 failures', async (t) => {
            const staffUser = { id: 202, role: 'STAFF' };
            clearApprovalFailures(`discount:${staffUser.id}`);
            t.after(() => clearApprovalFailures(`discount:${staffUser.id}`));

            const existingOrder = makeExistingOrder({
                cashier: { id: staffUser.id, name: 'Staff RateLimit Path2' }
            });
            const { getConnectionMock, updateOrderMock, auditEntries } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            for (let attempt = 1; attempt <= 5; attempt += 1) {
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: existingOrder.id,
                            user: staffUser,
                            orderData: {
                                items: [{ variant_id: 100, quantity: 10 }],
                                owner_password: WRONG_OWNER_PASSWORD
                            },
                            ipAddress: DEFAULT_IP
                        }),
                    (err) => err.statusCode === 403 && /invalid owner approval password/i.test(err.message)
                );
            }

            assert.equal(auditEntries.length, 5);
            for (const entry of auditEntries) {
                assert.equal(entry.userId, staffUser.id);
                assert.equal(entry.action, 'DISCOUNT_APPROVAL_FAILED');
                assert.equal(entry.tableName, 'orders');
                assert.equal(entry.recordId, existingOrder.id);
                assert.equal(entry.ipAddress, DEFAULT_IP);
            }

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: staffUser,
                        orderData: {
                            items: [{ variant_id: 100, quantity: 10 }],
                            owner_password: WRONG_OWNER_PASSWORD
                        },
                        ipAddress: DEFAULT_IP
                    }),
                (err) => err.statusCode === 429 && /too many failed owner password approval attempts/i.test(err.message)
            );

            assert.equal(auditEntries.length, 5);
            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects wrong owner_password on Path 1 with 403, logs DISCOUNT_APPROVAL_FAILED with recordId & ipAddress, and rate-limits with 429 after 5 failures', async (t) => {
            const staffUser = { id: 201, role: 'STAFF' };
            clearApprovalFailures(`discount:${staffUser.id}`);
            t.after(() => clearApprovalFailures(`discount:${staffUser.id}`));

            const existingOrder = makeExistingOrder({
                cashier: { id: staffUser.id, name: 'Staff RateLimit Path1' }
            });
            const { getConnectionMock, updateOrderMock, auditEntries } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            for (let attempt = 1; attempt <= 5; attempt += 1) {
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: existingOrder.id,
                            user: staffUser,
                            orderData: {
                                items: [{ variant_id: 100, quantity: 10 }],
                                discount_type: 'PERCENT',
                                discount_value: 50,
                                discount_code: null,
                                discount_code_id: null,
                                discount_reason: 'VIP guest',
                                owner_password: WRONG_OWNER_PASSWORD
                            },
                            ipAddress: DEFAULT_IP
                        }),
                    (err) => err.statusCode === 403 && /invalid owner approval password/i.test(err.message)
                );
            }

            assert.equal(auditEntries.length, 5);
            for (const entry of auditEntries) {
                assert.equal(entry.userId, staffUser.id);
                assert.equal(entry.action, 'DISCOUNT_APPROVAL_FAILED');
                assert.equal(entry.tableName, 'orders');
                assert.equal(entry.recordId, existingOrder.id);
                assert.equal(entry.ipAddress, DEFAULT_IP);
            }

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: staffUser,
                        orderData: {
                            items: [{ variant_id: 100, quantity: 10 }],
                            discount_type: 'PERCENT',
                            discount_value: 50,
                            discount_code: null,
                            discount_code_id: null,
                            discount_reason: 'VIP guest',
                            owner_password: WRONG_OWNER_PASSWORD
                        },
                        ipAddress: DEFAULT_IP
                    }),
                (err) => err.statusCode === 429 && /too many failed owner password approval attempts/i.test(err.message)
            );

            assert.equal(auditEntries.length, 5);
            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });
    });

    describe('7. Legitimate non-escalating STAFF updates still allowed without OWNER password', () => {
        it('allows Path 2 update of note, table_no, and order_type (subtotal unchanged) on manual PERCENT discount while preserving discountApprovedBy', async (t) => {
            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, { existingOrder });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    order_type: 'DINE_IN',
                    table_no: 'T5',
                    note: 'Extra hot'
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads.length, 1);
            assert.equal(updatedPayloads[0].orderType, 'DINE_IN');
            assert.equal(updatedPayloads[0].tableNo, 'T5');
            assert.equal(updatedPayloads[0].note, 'Extra hot');
            assert.equal(updatedPayloads[0].subtotal, 2);
            assert.equal(updatedPayloads[0].discountAmount, 1);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
            assert.equal(updatedPayloads[0].discountReason, 'VIP guest');
        });

        it('allows Path 1 update of note, table_no, and order_type with identical trimmed discount_reason on manual PERCENT discount', async (t) => {
            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, { existingOrder });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    order_type: 'DINE_IN',
                    table_no: 'T5',
                    note: 'Extra hot',
                    discount_type: 'PERCENT',
                    discount_value: 50,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: '  VIP guest  '
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads.length, 1);
            assert.equal(updatedPayloads[0].subtotal, 2);
            assert.equal(updatedPayloads[0].discountAmount, 1);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
            assert.equal(updatedPayloads[0].discountReason, 'VIP guest');
        });

        it('allows Path 2 subtotal reduction ($4.00 -> $1.90) on manual PERCENT (15%), recalculates exact discountAmount (0.29), preserves discountApprovedBy', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 4.00,
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 15,
                    amount: 0.60,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Staff friend'
                }
            });
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(102, 1.90)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 102, quantity: 1 }]
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 1.9);
            assert.equal(updatedPayloads[0].discountAmount, 0.29);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });

        it('allows Path 1 subtotal reduction ($4.00 -> $1.90) on manual PERCENT (15%), recalculates exact discountAmount (0.29), preserves discountApprovedBy', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 4.00,
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 15,
                    amount: 0.60,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Staff friend'
                }
            });
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(102, 1.90)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 102, quantity: 1 }],
                    discount_type: 'PERCENT',
                    discount_value: 15,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: 'Staff friend'
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 1.9);
            assert.equal(updatedPayloads[0].discountAmount, 0.29);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });

        it('allows Path 2 equal-subtotal item replacement ($4.00 -> $4.00) on manual PERCENT (15%), keeps discountAmount (0.60), preserves discountApprovedBy', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 4.00,
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 15,
                    amount: 0.60,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Staff friend'
                }
            });
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(103, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 103, quantity: 2 }]
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 4);
            assert.equal(updatedPayloads[0].discountAmount, 0.6);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });

        it('allows Path 1 equal-subtotal item replacement ($4.00 -> $4.00) on manual PERCENT (15%), keeps discountAmount (0.60), preserves discountApprovedBy', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 4.00,
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 15,
                    amount: 0.60,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Staff friend'
                }
            });
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(103, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 103, quantity: 2 }],
                    discount_type: 'PERCENT',
                    discount_value: 15,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: 'Staff friend'
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 4);
            assert.equal(updatedPayloads[0].discountAmount, 0.6);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });

        it('allows Path 2 subtotal increase ($5.00 -> $20.00) on manual FIXED ($1.00) discount and keeps discountAmount at $1.00', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 5.00,
                discount: {
                    code_id: null,
                    type: 'FIXED',
                    value: 1.00,
                    amount: 1.00,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Loyalty $1 off'
                }
            });
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }]
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountType, 'FIXED');
            assert.equal(updatedPayloads[0].discountValue, 1);
            assert.equal(updatedPayloads[0].discountAmount, 1);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });

        it('allows Path 1 subtotal increase ($5.00 -> $20.00) on manual FIXED ($1.00) discount and keeps discountAmount at $1.00', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 5.00,
                discount: {
                    code_id: null,
                    type: 'FIXED',
                    value: 1.00,
                    amount: 1.00,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Loyalty $1 off'
                }
            });
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    discount_type: 'FIXED',
                    discount_value: 1,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: 'Loyalty $1 off'
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountType, 'FIXED');
            assert.equal(updatedPayloads[0].discountValue, 1);
            assert.equal(updatedPayloads[0].discountAmount, 1);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });

        it('allows Path 2 subtotal increase ($4.00 -> $20.00) on promo code PERCENT discount (VIP10, code_id: 10) without OWNER password', async (t) => {
            const promo = makePromoRecord(10, 'VIP10', { discount_type: 'PERCENT', discount_value: 10 });
            const existingOrder = makeExistingOrder({
                subtotal: 4.00,
                discount: {
                    code_id: 10,
                    type: 'PERCENT',
                    value: 10,
                    amount: 0.40,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'VIP10 - Promo VIP10'
                }
            });
            const { txConn, updatedPayloads, decrementCodeMock, incrementCodeMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)],
                promos: [promo]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }]
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountCodeId, 10);
            assert.equal(updatedPayloads[0].discountAmount, 2);
            assert.equal(decrementCodeMock.mock.callCount(), 0);
            assert.equal(incrementCodeMock.mock.callCount(), 0);
        });

        it('allows Path 1 subtotal increase ($4.00 -> $20.00) on promo code PERCENT discount (VIP10, code_id: 10) without OWNER password', async (t) => {
            const promo = makePromoRecord(10, 'VIP10', { discount_type: 'PERCENT', discount_value: 10 });
            const existingOrder = makeExistingOrder({
                subtotal: 4.00,
                discount: {
                    code_id: 10,
                    type: 'PERCENT',
                    value: 10,
                    amount: 0.40,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'VIP10 - Promo VIP10'
                }
            });
            const { txConn, updatedPayloads, decrementCodeMock, incrementCodeMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)],
                promos: [promo]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    discount_code: 'VIP10',
                    discount_code_id: 10,
                    discount_type: 'PERCENT',
                    discount_value: 10,
                    discount_reason: 'VIP10 - Promo VIP10'
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountCodeId, 10);
            assert.equal(updatedPayloads[0].discountAmount, 2);
            assert.equal(decrementCodeMock.mock.callCount(), 0);
            assert.equal(incrementCodeMock.mock.callCount(), 0);
        });

        it('allows STAFF to clear manual discount (discount_type: NONE) while increasing subtotal ($2.00 -> $20.00) without OWNER password', async (t) => {
            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    discount_type: 'NONE',
                    discount_value: 0,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: null
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 20);
            assert.equal(updatedPayloads[0].discountType, 'NONE');
            assert.equal(updatedPayloads[0].discountValue, 0);
            assert.equal(updatedPayloads[0].discountAmount, 0);
            assert.equal(updatedPayloads[0].discountApprovedBy, null);
            assert.equal(updatedPayloads[0].discountReason, null);
        });
    });

    describe('8. OWNER auto-approval still works on Path 2 and Path 1', () => {
        it('allows OWNER to increase subtotal ($2.00 -> $200.00) on manual PERCENT (50%) via Path 2 without password', async (t) => {
            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: { id: OWNER_1.id, role: 'OWNER' },
                orderData: {
                    items: [{ variant_id: 100, quantity: 100 }]
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 200);
            assert.equal(updatedPayloads[0].discountAmount, 100);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });

        it('allows OWNER to increase subtotal ($2.00 -> $200.00) on manual PERCENT (50%) via Path 1 without password', async (t) => {
            const existingOrder = makeExistingOrder();
            const { txConn, updatedPayloads } = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: { id: OWNER_1.id, role: 'OWNER' },
                orderData: {
                    items: [{ variant_id: 100, quantity: 100 }],
                    discount_type: 'PERCENT',
                    discount_value: 50,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: 'VIP guest'
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(txConn.commitCount, 1);
            assert.equal(updatedPayloads[0].subtotal, 200);
            assert.equal(updatedPayloads[0].discountAmount, 100);
            assert.equal(updatedPayloads[0].discountApprovedBy, OWNER_1.id);
        });
    });

    describe('9. Defensive discount-amount escalation guard on stale/corrupted FIXED rows', () => {
        it('rejects Path 2 STAFF update when stored manual FIXED amount ($1.00) < discount.value ($2.00) without OWNER password before DB connection', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 10.00,
                discount: {
                    code_id: null,
                    type: 'FIXED',
                    value: 2.00,
                    amount: 1.00,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Stale fixed row'
                }
            });
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            note: 'Metadata edit on stale row'
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects Path 1 STAFF update when stored manual FIXED amount ($1.00) < discount.value ($2.00) without OWNER password before DB connection', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 10.00,
                discount: {
                    code_id: null,
                    type: 'FIXED',
                    value: 2.00,
                    amount: 1.00,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'Stale fixed row'
                }
            });
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            note: 'Metadata edit on stale row',
                            discount_type: 'FIXED',
                            discount_value: 2,
                            discount_code: null,
                            discount_code_id: null,
                            discount_reason: 'Stale fixed row'
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });
    });

    describe('10. Code-reviewer mutation & transition edge cases', () => {
        it('blocks STAFF from converting an existing promo code (code_id: 10) into an unapproved manual discount', async (t) => {
            const promo = makePromoRecord(10, 'VIP10', { discount_type: 'PERCENT', discount_value: 10 });
            const existingOrder = makeExistingOrder({
                subtotal: 4.00,
                discount: {
                    code_id: 10,
                    type: 'PERCENT',
                    value: 10,
                    amount: 0.40,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'VIP10 - Promo VIP10'
                }
            });
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, {
                existingOrder,
                promos: [promo]
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            discount_type: 'PERCENT',
                            discount_value: 10,
                            discount_code: null,
                            discount_code_id: null,
                            discount_reason: 'VIP10 - Promo VIP10'
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects Path 2 STAFF tampering with discount_reason when discount_type/discount_value are omitted', async (t) => {
            const existingOrder = makeExistingOrder();
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, { existingOrder });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            discount_reason: 'Altered reason on Path 2'
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects STAFF changing discount_type (PERCENT <-> FIXED) or discount_value (increase, decrease, sub-cent 50.004) without OWNER password', async (t) => {
            const existingOrder = makeExistingOrder({
                subtotal: 100.00,
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 5,
                    amount: 5.00,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'VIP guest'
                }
            });
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, { existingOrder });

            const mutationPayloads = [
                { discount_type: 'FIXED', discount_value: 5, discount_reason: 'VIP guest' },
                { discount_type: 'PERCENT', discount_value: 6, discount_reason: 'VIP guest' },
                { discount_type: 'PERCENT', discount_value: 4, discount_reason: 'VIP guest' },
                { discount_type: 'PERCENT', discount_value: 5.004, discount_reason: 'VIP guest' }
            ];

            for (const payload of mutationPayloads) {
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: existingOrder.id,
                            user: DEFAULT_STAFF_USER,
                            orderData: payload,
                            ipAddress: DEFAULT_IP
                        }),
                    isDiscountForbiddenError,
                    `Expected 403 for mutation payload ${JSON.stringify(payload)}`
                );
            }

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('attributes OWNER #2 Path 2 escalation to OWNER #2 (including UPDATE_ORDER audit log) and falls back to active OWNER #2 if original approver was deactivated', async (t) => {
            const existingOrder = makeExistingOrder();
            const inactiveOwner1 = { ...OWNER_1, is_active: false };

            // 1. OWNER #2 escalates OWNER #1's manual PERCENT discount via Path 2 -> attributed to OWNER #2
            const escalationSetup = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)],
                activeOwners: [OWNER_1, OWNER_2]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: { id: OWNER_2.id, role: 'OWNER' },
                orderData: {
                    items: [{ variant_id: 100, quantity: 100 }]
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(escalationSetup.txConn.commitCount, 1);
            assert.equal(escalationSetup.updatedPayloads[0].discountAmount, 100);
            assert.equal(escalationSetup.updatedPayloads[0].discountApprovedBy, OWNER_2.id);
            assert.equal(escalationSetup.auditEntries[0].details.discount_approved_by, OWNER_2.id);
            assert.equal(escalationSetup.auditEntries[0].details.discount_type, 'PERCENT');
            assert.equal(escalationSetup.auditEntries[0].details.discount_value, 50);

            // 2. Original approver OWNER #1 was deactivated; active OWNER #2 makes non-escalating Path 2 edit -> falls back to OWNER #2
            const fallbackSetup = setupUpdateOrderMocks(t, {
                existingOrder,
                activeOwners: [inactiveOwner1, OWNER_2]
            });

            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: { id: OWNER_2.id, role: 'OWNER' },
                orderData: {
                    note: 'Updated after Owner 1 deactivated'
                },
                ipAddress: DEFAULT_IP
            });

            assert.equal(fallbackSetup.txConn.commitCount, 1);
            assert.equal(fallbackSetup.updatedPayloads[0].discountApprovedBy, OWNER_2.id);
        });

        it('handles Path 1 discount transitions cleanly without inheriting stale promo/manual fields', async (t) => {
            const promoVip = makePromoRecord(10, 'VIP10', { discount_type: 'PERCENT', discount_value: 10 });
            const promoSummer = makePromoRecord(20, 'SUMMER20', { discount_type: 'PERCENT', discount_value: 20 });

            // 1. Promo VIP10 -> Promo SUMMER20 without discount_reason -> defaults to SUMMER20 reason
            const promoOrder = makeExistingOrder({
                subtotal: 10.00,
                discount: {
                    code_id: 10,
                    type: 'PERCENT',
                    value: 10,
                    amount: 1.00,
                    approved_by: { id: OWNER_1.id, name: OWNER_1.name },
                    reason: 'VIP10 - Promo VIP10'
                }
            });
            const s1 = setupUpdateOrderMocks(t, { existingOrder: promoOrder, promos: [promoVip, promoSummer] });
            await orderService.updateOrder({
                orderId: promoOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: { discount_code: 'SUMMER20' },
                ipAddress: DEFAULT_IP
            });
            assert.equal(s1.updatedPayloads[0].discountCodeId, 20);
            assert.equal(s1.updatedPayloads[0].discountReason, 'SUMMER20 - Promo SUMMER20');

            // 2. Manual -> Promo SUMMER20 without discount_reason -> defaults to SUMMER20 reason (not 'VIP guest')
            const manualOrder = makeExistingOrder({ subtotal: 10.00 });
            const s2 = setupUpdateOrderMocks(t, { existingOrder: manualOrder, promos: [promoSummer] });
            await orderService.updateOrder({
                orderId: manualOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: { discount_code: 'SUMMER20' },
                ipAddress: DEFAULT_IP
            });
            assert.equal(s2.updatedPayloads[0].discountCodeId, 20);
            assert.equal(s2.updatedPayloads[0].discountReason, 'SUMMER20 - Promo SUMMER20');

            // 3. Promo VIP10 -> Manual discount without discount_reason (by OWNER) -> 400 (must not inherit promo reason)
            const s3 = setupUpdateOrderMocks(t, { existingOrder: promoOrder, promos: [promoVip] });
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: promoOrder.id,
                        user: { id: OWNER_1.id, role: 'OWNER' },
                        orderData: { discount_type: 'PERCENT', discount_value: 25 },
                        ipAddress: DEFAULT_IP
                    }),
                (err) => err.statusCode === 400 && /discount reason is required/i.test(err.message)
            );
            assert.equal(s3.getConnectionMock.mock.callCount(), 0);

            // 4. Clearing promo via { discount_code: null, discount_code_id: null } clears to NONE for OWNER and STAFF
            for (const actor of [{ id: OWNER_1.id, role: 'OWNER' }, DEFAULT_STAFF_USER]) {
                const s4 = setupUpdateOrderMocks(t, { existingOrder: promoOrder, promos: [promoVip] });
                await orderService.updateOrder({
                    orderId: promoOrder.id,
                    user: actor,
                    orderData: { discount_code: null, discount_code_id: null },
                    ipAddress: DEFAULT_IP
                });
                assert.equal(s4.updatedPayloads[0].discountType, 'NONE');
                assert.equal(s4.updatedPayloads[0].discountCodeId, null);
                assert.equal(s4.updatedPayloads[0].discountAmount, 0);
                assert.equal(s4.decrementCodeMock.mock.callCount(), 1);
            }

            // 5. Changing discount_type without discount_value -> 400 (must not reinterpret 50% as $50 FIXED)
            const s5 = setupUpdateOrderMocks(t, { existingOrder: manualOrder });
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: manualOrder.id,
                        user: { id: OWNER_1.id, role: 'OWNER' },
                        orderData: { discount_type: 'FIXED', discount_reason: 'Flat off' },
                        ipAddress: DEFAULT_IP
                    }),
                (err) => err.statusCode === 400 && /discount value is required/i.test(err.message)
            );
            assert.equal(s5.getConnectionMock.mock.callCount(), 0);
        });

        it('falls back to valid owner_password when approver_password is whitespace-only on both Path 2 and Path 1', async (t) => {
            clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`);
            t.after(() => clearApprovalFailures(`discount:${DEFAULT_STAFF_USER.id}`));

            const existingOrder = makeExistingOrder();

            // Path 2
            const s2 = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });
            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    approver_password: '   ',
                    owner_password: OWNER_2_PASSWORD
                },
                ipAddress: DEFAULT_IP
            });
            assert.equal(s2.txConn.commitCount, 1);
            assert.equal(s2.updatedPayloads[0].discountApprovedBy, OWNER_2.id);

            // Path 1
            const s1 = setupUpdateOrderMocks(t, {
                existingOrder,
                variants: [makeVariant(100, 2.00)]
            });
            await orderService.updateOrder({
                orderId: existingOrder.id,
                user: DEFAULT_STAFF_USER,
                orderData: {
                    items: [{ variant_id: 100, quantity: 10 }],
                    discount_type: 'PERCENT',
                    discount_value: 50,
                    discount_code: null,
                    discount_code_id: null,
                    discount_reason: 'VIP guest',
                    approver_password: '   ',
                    owner_password: OWNER_2_PASSWORD
                },
                ipAddress: DEFAULT_IP
            });
            assert.equal(s1.txConn.commitCount, 1);
            assert.equal(s1.updatedPayloads[0].discountApprovedBy, OWNER_2.id);
        });

        it('rejects wrong owner_password on a non-escalating STAFF update with 403 and writes DISCOUNT_APPROVAL_FAILED audit log', async (t) => {
            const staffUser = { id: 203, role: 'STAFF' };
            clearApprovalFailures(`discount:${staffUser.id}`);
            t.after(() => clearApprovalFailures(`discount:${staffUser.id}`));

            const existingOrder = makeExistingOrder({
                cashier: { id: staffUser.id, name: 'Staff WrongPass NonEsc' }
            });
            const { getConnectionMock, updateOrderMock, auditEntries } = setupUpdateOrderMocks(t, {
                existingOrder
            });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: staffUser,
                        orderData: {
                            note: 'Extra hot',
                            owner_password: WRONG_OWNER_PASSWORD
                        },
                        ipAddress: DEFAULT_IP
                    }),
                (err) => err.statusCode === 403 && /invalid owner approval password/i.test(err.message)
            );

            assert.equal(auditEntries.length, 1);
            assert.equal(auditEntries[0].action, 'DISCOUNT_APPROVAL_FAILED');
            assert.equal(auditEntries[0].recordId, existingOrder.id);
            assert.equal(auditEntries[0].ipAddress, DEFAULT_IP);
            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });

        it('rejects STAFF update when existing manual discount row has approved_by: null without OWNER password', async (t) => {
            const existingOrder = makeExistingOrder({
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 50,
                    amount: 1.00,
                    approved_by: null,
                    reason: 'Orphan manual discount'
                }
            });
            const { getConnectionMock, updateOrderMock } = setupUpdateOrderMocks(t, { existingOrder });

            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: existingOrder.id,
                        user: DEFAULT_STAFF_USER,
                        orderData: {
                            note: 'Edit on unapproved manual discount'
                        },
                        ipAddress: DEFAULT_IP
                    }),
                isDiscountForbiddenError
            );

            assert.equal(getConnectionMock.mock.callCount(), 0);
            assert.equal(updateOrderMock.mock.callCount(), 0);
        });
    });
});
