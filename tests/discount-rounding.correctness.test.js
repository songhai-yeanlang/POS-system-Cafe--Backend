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

// Register restoration immediately so env/dotenv always restore even if a require() throws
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
const {
    MAX_DECIMAL_12_2_USD,
    toCents,
    centsToUsd,
    roundUsd,
    calculatePercentDiscount,
    calculateNetTotal
} = require('../src/utils/money.util');
const discountCodeModel = require('../src/modules/discount-codes/discount-code.model');
const discountCodeService = require('../src/modules/discount-codes/discount-code.service');
const orderModel = require('../src/modules/orders/order.model');
const orderService = require('../src/modules/orders/order.service');
const shiftModel = require('../src/modules/shifts/shift.model');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

// Exact MySQL DECIMAL(12,2) reference: ROUND((subtotal * discount_value) / 100, 2)
const expectedMysqlPercentDiscount = (subtotalCents, percentBp) => {
    const cents = (BigInt(subtotalCents) * BigInt(percentBp) + 5000n) / 10000n;
    return Number(cents) / 100;
};

const createFakeTxConnection = () => ({
    async beginTransaction() {},
    async query(sql) {
        if (String(sql).includes('GET_LOCK')) {
            return [[{ acquired: 1 }]];
        }
        return [[]];
    },
    async commit() {},
    async rollback() {},
    release() {}
});

const stubOrderCreateDeps = (t, { unitPrice, promoCode = null }) => {
    let insertedOrderPayload = null;
    let lastAuditLog = null;

    t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({
        id: 10,
        user_id: 1,
        status: 'OPEN'
    }));
    t.mock.method(shiftModel, 'findShiftForShare', async () => ({
        id: 10,
        user_id: 1,
        status: 'OPEN'
    }));
    t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
        {
            variant_id: 100,
            variant_name: 'Regular',
            price: unitPrice,
            variant_active: 1,
            product_id: 50,
            product_name: 'Iced Latte',
            product_type: 'DRINK',
            product_active: 1
        }
    ]);
    t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
    t.mock.method(orderModel, 'findUserRoleById', async (id) => ({
        id,
        name: 'Shop Owner',
        role: 'OWNER',
        is_active: true
    }));
    t.mock.method(orderModel, 'generateReceiptNo', async () => 'RCP-20261206-0001');
    t.mock.method(orderModel, 'getNextQueueNo', async () => 1);
    const insertOrderMock = t.mock.method(orderModel, 'insertOrder', async (payload) => {
        insertedOrderPayload = payload;
        return 501;
    });
    t.mock.method(orderModel, 'insertOrderItem', async () => 701);
    t.mock.method(orderModel, 'insertOrderItemAddon', async () => 801);
    t.mock.method(orderModel, 'findOrderById', async (id) => ({
        id,
        receipt_no: 'RCP-20261206-0001',
        subtotal: insertedOrderPayload?.subtotal,
        discount: {
            type: insertedOrderPayload?.discountType,
            value: insertedOrderPayload?.discountValue,
            amount: insertedOrderPayload?.discountAmount
        }
    }));
    t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
        lastAuditLog = payload;
        return 1;
    });
    const getConnectionMock = t.mock.method(pool, 'getConnection', async () => createFakeTxConnection());

    if (promoCode) {
        t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => promoCode);
        t.mock.method(discountCodeModel, 'incrementUsedCount', async () => true);
    }

    return {
        getInsertedOrderPayload: () => insertedOrderPayload,
        getLastAuditLog: () => lastAuditLog,
        insertOrderMock,
        getConnectionMock
    };
};

describe('Critical Finding #3: Exact DECIMAL(12,2) percentage discount rounding parity with MySQL CHECK', () => {
    describe('money.util.js exact BigInt decimal arithmetic', () => {
        it('converts numbers and numeric strings to exact BigInt cents with single-pass half-away-from-zero rounding', () => {
            assert.equal(MAX_DECIMAL_12_2_USD, 9999999999.99);
            assert.equal(toCents(0), 0n);
            assert.equal(toCents(-0), 0n);
            assert.equal(toCents('-0'), 0n);
            assert.equal(toCents('0.00'), 0n);
            assert.equal(toCents('1e-500'), 0n);
            assert.equal(toCents(1.45), 145n);
            assert.equal(toCents('1.45'), 145n);
            assert.equal(toCents('  +1.45  '), 145n);
            assert.equal(toCents('.5'), 50n);
            assert.equal(toCents('1.'), 100n);
            assert.equal(toCents('.5e2'), 5000n);
            assert.equal(toCents('1.e2'), 10000n);
            assert.equal(toCents(1.005), 101n);
            assert.equal(toCents(1.004), 100n);
            assert.equal(toCents(1.004999), 100n);
            assert.equal(toCents(-1.005), -101n);
            assert.equal(toCents(-0.004), 0n);
            assert.equal(toCents('0.005'), 1n);
            assert.equal(toCents('0.004'), 0n);
            assert.equal(toCents('0.0009'), 0n);
            assert.equal(toCents('5e-3'), 1n);
            assert.equal(toCents('1e-7'), 0n);
            assert.equal(toCents(5e-324), 0n);
            assert.equal(toCents('1.5e2'), 15000n);
            assert.equal(toCents('0.000000000000000000000000000000001e35'), 10000n);
            assert.equal(toCents(9999999999.99), 999999999999n);

            assert.equal(roundUsd(1.005), 1.01);
            assert.equal(Object.is(roundUsd(-0.004), 0), true);
            assert.equal(Object.is(centsToUsd(0n), 0), true);
            assert.equal(centsToUsd(5n), 0.05);
            assert.equal(centsToUsd(-101n), -1.01);
            assert.equal(centsToUsd(999999999999n), 9999999999.99);
            assert.equal(centsToUsd(999999999999999n), 9999999999999.99);
            assert.equal(centsToUsd(-999999999999999n), -9999999999999.99);
        });

        it('rejects non-finite, malformed, oversized, non-decimal (including hex/bin/oct zeros), or wrong-type inputs', () => {
            for (const bad of [
                null,
                undefined,
                {},
                { valueOf: () => 5 },
                [],
                [10],
                true,
                false,
                NaN,
                Infinity,
                -Infinity,
                '',
                '   ',
                'abc',
                '.',
                '+.',
                'e5',
                '1.5e',
                '0x10',
                '0b10',
                '0o10',
                '0x0',
                '0b0',
                '0o0'
            ]) {
                assert.throws(() => toCents(bad), TypeError, `Expected TypeError for ${String(bad)}`);
            }

            assert.throws(() => toCents('0'.repeat(101)), RangeError);
            assert.throws(() => toCents(`${' '.repeat(101)}1`), RangeError);
            assert.throws(() => centsToUsd(100), TypeError);
            assert.throws(() => centsToUsd('100'), TypeError);
            assert.throws(() => centsToUsd(1000000000000000n), RangeError);
            assert.throws(() => centsToUsd(-1000000000000000n), RangeError);
            assert.throws(() => roundUsd(1e15), RangeError);
        });

        it('enforces exact +5000n half-up boundary, DECIMAL(12,2) scale, and rejects out-of-range inputs', () => {
            // Exact half-up threshold (remainder 4999 vs 5000) kills +5000n constant mutations
            assert.equal(calculatePercentDiscount(0.01, 49.99), 0);
            assert.equal(calculatePercentDiscount(0.01, 50), 0.01);
            assert.equal(calculatePercentDiscount(1.44, 10), 0.14);
            assert.equal(calculatePercentDiscount(1.45, 10), 0.15);
            assert.equal(calculatePercentDiscount(1.46, 10), 0.15);

            assert.equal(calculatePercentDiscount(0, 10), 0);
            assert.equal(calculatePercentDiscount(-0, 10), 0);
            assert.equal(calculatePercentDiscount(10, 0), 0);
            assert.equal(calculatePercentDiscount(10, -0), 0);
            assert.equal(calculatePercentDiscount(10, 100), 10);
            assert.equal(calculatePercentDiscount(0.01, 10), 0);
            assert.equal(calculatePercentDiscount(0.05, 10), 0.01);
            assert.equal(calculatePercentDiscount(19.99, 15.75), 3.15);
            assert.equal(calculatePercentDiscount(9999999999.99, 100), 9999999999.99);
            assert.equal(calculatePercentDiscount(9999999999.99, 10), 1000000000);

            assert.throws(() => calculatePercentDiscount(-1, 10), RangeError);
            assert.throws(() => calculatePercentDiscount(-0.004, 10), RangeError);
            assert.throws(() => calculatePercentDiscount(10, -0.01), RangeError);
            assert.throws(() => calculatePercentDiscount(10, -0.004), RangeError);
            assert.throws(() => calculatePercentDiscount(10, 100.004), RangeError);
            assert.throws(() => calculatePercentDiscount(10, 100.01), RangeError);
            assert.throws(() => calculatePercentDiscount(1e20, 0), RangeError);
        });

        it('computes exact USD net totals (including zero subtotal/discount) and rejects negative or out-of-range inputs', () => {
            assert.equal(calculateNetTotal(0, 0), 0);
            assert.equal(calculateNetTotal(10, 0), 10);
            assert.equal(calculateNetTotal(1.45, 0.15), 1.3);
            assert.equal(calculateNetTotal(19.99, 3.15), 16.84);
            assert.equal(calculateNetTotal(5.00, 5.00), 0);
            assert.equal(calculateNetTotal(5.00, 6.00), 0);

            assert.throws(() => calculateNetTotal(-1, 0), RangeError);
            assert.throws(() => calculateNetTotal(-0.004, 0), RangeError);
            assert.throws(() => calculateNetTotal(10, -0.01), RangeError);
            assert.throws(() => calculateNetTotal(10, -0.004), RangeError);
            assert.throws(() => calculateNetTotal(1e20, 1e20), RangeError);
        });
    });

    const knownFloatFailureCases = [
        { subtotal: 1.45, discountValue: 10, expectedDiscount: 0.15, expectedTotal: 1.30 },
        { subtotal: 1.90, discountValue: 15, expectedDiscount: 0.29, expectedTotal: 1.61 },
        { subtotal: 2.30, discountValue: 25, expectedDiscount: 0.58, expectedTotal: 1.72 },
        { subtotal: 2.85, discountValue: 10, expectedDiscount: 0.29, expectedTotal: 2.56 },
        { subtotal: 2.90, discountValue: 5, expectedDiscount: 0.15, expectedTotal: 2.75 },
        { subtotal: 4.10, discountValue: 15, expectedDiscount: 0.62, expectedTotal: 3.48 },
        { subtotal: 1.00, discountValue: '14.50', expectedDiscount: 0.15, expectedTotal: 0.85 }
    ];

    describe('discountCodeService', () => {
        it('matches MySQL ROUND((subtotal * discount_value) / 100, 2) on known IEEE-754 failure cases and $0 subtotal', async (t) => {
            let activeDiscountValue = 10;
            t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => ({
                id: 1,
                code: 'PROMO',
                name: 'Promo Test',
                discount_type: 'PERCENT',
                discount_value: activeDiscountValue,
                min_order_amount: 0,
                max_uses: null,
                used_count: 0,
                is_active: true,
                is_not_started: false,
                is_expired: false,
                is_exhausted: false
            }));

            for (const c of knownFloatFailureCases) {
                activeDiscountValue = c.discountValue;
                const preview = await discountCodeService.validateAndPreviewDiscountCode({
                    code: 'PROMO',
                    subtotal: c.subtotal
                });

                assert.equal(
                    preview.calculated_discount_amount,
                    c.expectedDiscount,
                    `Expected discount ${c.expectedDiscount} for $${c.subtotal} @ ${c.discountValue}%`
                );
                assert.equal(
                    preview.final_total,
                    c.expectedTotal,
                    `Expected final_total ${c.expectedTotal} for $${c.subtotal} @ ${c.discountValue}%`
                );
            }

            // Zero subtotal preview must succeed when min_order_amount is 0
            activeDiscountValue = 10;
            const zeroPreview = await discountCodeService.validateAndPreviewDiscountCode({
                code: 'PROMO',
                subtotal: 0
            });
            assert.equal(zeroPreview.calculated_discount_amount, 0);
            assert.equal(zeroPreview.final_total, 0);
        });

        it('matches exact MySQL DECIMAL half-up rounding across 1-cent steps and non-5% rates', async (t) => {
            let activeDiscountValue = 10;
            t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => ({
                id: 2,
                code: 'SWEEP',
                name: 'Sweep Test',
                discount_type: 'PERCENT',
                discount_value: activeDiscountValue,
                min_order_amount: 0,
                max_uses: null,
                used_count: 0,
                is_active: true,
                is_not_started: false,
                is_expired: false,
                is_exhausted: false
            }));

            // 1-cent step up to $5.00 with 7% and 10% exercises all remainders 0..9000 mod 10000
            for (let subtotalCents = 1; subtotalCents <= 500; subtotalCents += 1) {
                const subtotal = subtotalCents / 100;
                for (const pct of [7, 10]) {
                    activeDiscountValue = pct;
                    const preview = await discountCodeService.validateAndPreviewDiscountCode({
                        code: 'SWEEP',
                        subtotal
                    });
                    const expected = expectedMysqlPercentDiscount(subtotalCents, pct * 100);
                    assert.equal(
                        preview.calculated_discount_amount,
                        expected,
                        `Mismatch at subtotal=$${subtotal.toFixed(2)}, pct=${pct}%`
                    );
                }
            }

            for (let subtotalCents = 5; subtotalCents <= 2000; subtotalCents += 5) {
                const subtotal = subtotalCents / 100;
                for (const pct of [5, 10, 15, 25]) {
                    activeDiscountValue = pct;
                    const preview = await discountCodeService.validateAndPreviewDiscountCode({
                        code: 'SWEEP',
                        subtotal
                    });
                    const expected = expectedMysqlPercentDiscount(subtotalCents, pct * 100);
                    assert.equal(
                        preview.calculated_discount_amount,
                        expected,
                        `Mismatch at subtotal=$${subtotal.toFixed(2)}, pct=${pct}%`
                    );
                }
            }
        });

        it('computes FIXED preview (including FIXED === subtotal) and rejects FIXED > subtotal or invalid/coerced/overflow subtotals', async (t) => {
            t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => ({
                id: 3,
                code: 'SAVE15',
                name: 'Fixed 15c',
                discount_type: 'FIXED',
                discount_value: 0.15,
                min_order_amount: 0,
                max_uses: null,
                used_count: 0,
                is_active: true,
                is_not_started: false,
                is_expired: false,
                is_exhausted: false
            }));

            const preview = await discountCodeService.validateAndPreviewDiscountCode({
                code: 'SAVE15',
                subtotal: 1.45
            });
            assert.equal(preview.calculated_discount_amount, 0.15);
            assert.equal(preview.final_total, 1.3);

            // Exact comp: FIXED === subtotal must succeed with final_total === 0
            const exactComp = await discountCodeService.validateAndPreviewDiscountCode({
                code: 'SAVE15',
                subtotal: 0.15
            });
            assert.equal(exactComp.calculated_discount_amount, 0.15);
            assert.equal(exactComp.final_total, 0);

            await assert.rejects(
                () => discountCodeService.validateAndPreviewDiscountCode({ code: 'SAVE15', subtotal: 0.10 }),
                (err) => err.statusCode === 400
            );

            for (const badSubtotal of [
                -5,
                -0.004,
                NaN,
                Infinity,
                '',
                '   ',
                [],
                false,
                true,
                '0x10',
                '0x0',
                { valueOf: () => 5 }
            ]) {
                await assert.rejects(
                    () => discountCodeService.validateAndPreviewDiscountCode({ code: 'SAVE15', subtotal: badSubtotal }),
                    (err) => err.statusCode === 400
                );
            }

            for (const overflowSubtotal of [9999999999.995, 10000000000, 1e15]) {
                await assert.rejects(
                    () => discountCodeService.validateAndPreviewDiscountCode({ code: 'SAVE15', subtotal: overflowSubtotal }),
                    (err) => err.statusCode === 400 && /out of valid range/i.test(err.message)
                );
            }
        });

        it('rejects sub-cent, over-100%, negative, coerced, and DECIMAL(12,2)-overflow values in createDiscountCode and updateDiscountCode', async (t) => {
            const insertMock = t.mock.method(discountCodeModel, 'insertDiscountCode', async () => 99);
            const updateMock = t.mock.method(discountCodeModel, 'updateDiscountCodeById', async () => 1);
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => null);
            let existingRecord = {
                id: 5,
                code: 'TINY',
                name: 'Tiny Promo',
                discount_type: 'PERCENT',
                discount_value: 10,
                min_order_amount: 0,
                max_uses: null,
                used_count: 0,
                starts_at: null,
                expires_at: null,
                is_active: true
            };
            t.mock.method(discountCodeModel, 'findDiscountCodeById', async () => existingRecord);

            const invalidPercentValues = [
                0.001,
                0.004,
                100.004,
                -5,
                -0.004,
                NaN,
                Infinity,
                null,
                '',
                '   ',
                [],
                [10],
                true,
                false,
                { valueOf: () => 50 },
                '0x10',
                '0x0',
                '0b0',
                '0o0'
            ];

            for (const badVal of invalidPercentValues) {
                await assert.rejects(
                    () =>
                        discountCodeService.createDiscountCode({
                            user: { id: 1, role: 'OWNER' },
                            data: {
                                code: 'TINY',
                                name: 'Tiny Promo',
                                discount_type: 'PERCENT',
                                discount_value: badVal
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400
                );

                await assert.rejects(
                    () =>
                        discountCodeService.updateDiscountCode({
                            id: 5,
                            user: { id: 1, role: 'OWNER' },
                            updateData: { discount_value: badVal },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400
                );
            }

            // DECIMAL(12,2) overflow (9999999999.995 rounds to 10000000000 > MAX_DECIMAL_12_2_USD)
            for (const overflowVal of [9999999999.995, 10000000000, 1e15]) {
                await assert.rejects(
                    () =>
                        discountCodeService.createDiscountCode({
                            user: { id: 1, role: 'OWNER' },
                            data: {
                                code: 'BIGFIX',
                                name: 'Overflow Fixed',
                                discount_type: 'FIXED',
                                discount_value: overflowVal
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /out of valid range/i.test(err.message)
                );

                await assert.rejects(
                    () =>
                        discountCodeService.updateDiscountCode({
                            id: 5,
                            user: { id: 1, role: 'OWNER' },
                            updateData: { discount_type: 'FIXED', discount_value: overflowVal },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /out of valid range/i.test(err.message)
                );
            }

            // Invalid min_order_amount on create and update
            for (const badMin of [-1, -0.004, NaN, Infinity, null, '', [], true, '0x10', 9999999999.995, 10000000000, 1e15]) {
                await assert.rejects(
                    () =>
                        discountCodeService.createDiscountCode({
                            user: { id: 1, role: 'OWNER' },
                            data: {
                                code: 'TINY',
                                name: 'Tiny Promo',
                                discount_type: 'PERCENT',
                                discount_value: 10,
                                min_order_amount: badMin
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400
                );

                await assert.rejects(
                    () =>
                        discountCodeService.updateDiscountCode({
                            id: 5,
                            user: { id: 1, role: 'OWNER' },
                            updateData: { min_order_amount: badMin },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400
                );
            }

            // Switching existing FIXED 150 -> PERCENT without new value must fail with 400
            existingRecord = { ...existingRecord, discount_type: 'FIXED', discount_value: 150 };
            await assert.rejects(
                () =>
                    discountCodeService.updateDiscountCode({
                        id: 5,
                        user: { id: 1, role: 'OWNER' },
                        updateData: { discount_type: 'PERCENT' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400
            );

            // Corrupt existing record with discount_value <= 0 must reject non-value update with 400
            existingRecord = { ...existingRecord, discount_type: 'PERCENT', discount_value: 0 };
            await assert.rejects(
                () =>
                    discountCodeService.updateDiscountCode({
                        id: 5,
                        user: { id: 1, role: 'OWNER' },
                        updateData: { name: 'Renamed' },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400
            );

            assert.equal(insertMock.mock.callCount(), 0);
            assert.equal(updateMock.mock.callCount(), 0);
        });

        it('handles valid boundary values in createDiscountCode and updateDiscountCode (0.005->0.01, min_order=0, PERCENT=100, FIXED=150 & MAX_DECIMAL_12_2)', async (t) => {
            const insertedPayloads = [];
            const updatedPayloads = [];

            t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => null);
            t.mock.method(discountCodeModel, 'insertDiscountCode', async (payload) => {
                insertedPayloads.push(payload);
                return 100 + insertedPayloads.length;
            });
            t.mock.method(discountCodeModel, 'updateDiscountCodeById', async (id, fields) => {
                updatedPayloads.push({ id, fields });
                return 1;
            });
            t.mock.method(discountCodeModel, 'findDiscountCodeById', async (id) => ({
                id,
                code: 'PROMO',
                name: 'Promo',
                discount_type: 'PERCENT',
                discount_value: 10,
                min_order_amount: 0,
                max_uses: null,
                used_count: 0,
                starts_at: null,
                expires_at: null,
                is_active: true
            }));
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            // 1. 0.005 rounds to 0.01 and omitted min_order_amount defaults to 0
            await discountCodeService.createDiscountCode({
                user: { id: 1, role: 'OWNER' },
                data: {
                    code: 'MINVAL',
                    name: 'Minimum Valid Promo',
                    discount_type: 'PERCENT',
                    discount_value: 0.005
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayloads[0].discountValue, 0.01);
            assert.equal(insertedPayloads[0].minOrderAmount, 0);

            // 2. PERCENT = 100 with explicit min_order_amount = 0
            await discountCodeService.createDiscountCode({
                user: { id: 1, role: 'OWNER' },
                data: {
                    code: 'FREE100',
                    name: 'Full Comp',
                    discount_type: 'PERCENT',
                    discount_value: 100,
                    min_order_amount: 0
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayloads[1].discountValue, 100);
            assert.equal(insertedPayloads[1].minOrderAmount, 0);

            // 3. FIXED = 150 (> 100) with min_order_amount = 1.005 -> 1.01
            await discountCodeService.createDiscountCode({
                user: { id: 1, role: 'OWNER' },
                data: {
                    code: 'BIG150',
                    name: 'Fixed 150',
                    discount_type: 'FIXED',
                    discount_value: 150,
                    min_order_amount: 1.005
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayloads[2].discountValue, 150);
            assert.equal(insertedPayloads[2].minOrderAmount, 1.01);

            // 4. FIXED at exact DECIMAL(12,2) max (9999999999.99)
            await discountCodeService.createDiscountCode({
                user: { id: 1, role: 'OWNER' },
                data: {
                    code: 'MAXDEC',
                    name: 'Max Decimal',
                    discount_type: 'FIXED',
                    discount_value: 9999999999.99
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(insertedPayloads[3].discountValue, 9999999999.99);

            // 5. updateDiscountCode happy paths: 0.005->0.01, min_order 1.005->1.01, min_order 0->0, PERCENT=100, FIXED=150
            await discountCodeService.updateDiscountCode({
                id: 5,
                user: { id: 1, role: 'OWNER' },
                updateData: { discount_value: 0.005, min_order_amount: 1.005 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(updatedPayloads[0].fields.discount_value, 0.01);
            assert.equal(updatedPayloads[0].fields.min_order_amount, 1.01);

            await discountCodeService.updateDiscountCode({
                id: 5,
                user: { id: 1, role: 'OWNER' },
                updateData: { discount_type: 'PERCENT', discount_value: 100, min_order_amount: 0 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(updatedPayloads[1].fields.discount_value, 100);
            assert.equal(updatedPayloads[1].fields.min_order_amount, 0);

            await discountCodeService.updateDiscountCode({
                id: 5,
                user: { id: 1, role: 'OWNER' },
                updateData: { discount_type: 'FIXED', discount_value: 150 },
                ipAddress: '127.0.0.1'
            });
            assert.equal(updatedPayloads[2].fields.discount_type, 'FIXED');
            assert.equal(updatedPayloads[2].fields.discount_value, 150);
        });
    });

    describe('orderService.createOrder (Promo Code discounts)', () => {
        it('passes exact MySQL-matching discountAmount (0.15 for $1.45 @ "10.00"%) and exact audit total (1.30)', async (t) => {
            const { getInsertedOrderPayload, getLastAuditLog } = stubOrderCreateDeps(t, {
                unitPrice: 1.45,
                promoCode: {
                    id: 11,
                    code: 'VIP10',
                    name: 'VIP 10%',
                    discount_type: 'PERCENT',
                    discount_value: '10.00',
                    min_order_amount: 0,
                    max_uses: 100,
                    used_count: 0,
                    is_active: true,
                    is_not_started: false,
                    is_expired: false,
                    is_exhausted: false,
                    created_by: { id: 1, name: 'Shop Owner' }
                }
            });

            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_code: 'VIP10',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });

            const payload = getInsertedOrderPayload();
            assert.equal(payload.subtotal, 1.45);
            assert.equal(payload.discountType, 'PERCENT');
            assert.equal(payload.discountValue, 10);
            assert.equal(payload.discountAmount, 0.15);
            assert.equal(getLastAuditLog().details.total, 1.3);
        });

        it('handles promo FIXED discount and rejects oversized subtotal with 400 (never unhandled RangeError 500)', async (t) => {
            const { getInsertedOrderPayload, getLastAuditLog, insertOrderMock } = stubOrderCreateDeps(t, {
                unitPrice: 2.00,
                promoCode: {
                    id: 12,
                    code: 'SAVE15',
                    name: 'Save 15c',
                    discount_type: 'FIXED',
                    discount_value: '0.15',
                    min_order_amount: 0,
                    max_uses: 100,
                    used_count: 0,
                    is_active: true,
                    is_not_started: false,
                    is_expired: false,
                    is_exhausted: false,
                    created_by: { id: 1, name: 'Shop Owner' }
                }
            });

            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_code: 'SAVE15',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(getInsertedOrderPayload().discountAmount, 0.15);
            assert.equal(getLastAuditLog().details.total, 1.85);
            assert.equal(insertOrderMock.mock.callCount(), 1);

            // Oversized quantity PoC: 900000000000000 * $2.00 = 1.8e15 -> must throw 400, not 500
            await assert.rejects(
                () =>
                    orderService.createOrder({
                        user: { id: 1, role: 'STAFF' },
                        orderData: {
                            order_type: 'TAKEAWAY',
                            discount_code: 'SAVE15',
                            items: [{ variant_id: 100, quantity: 900000000000000 }]
                        },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /exceeds maximum supported amount/i.test(err.message)
            );
            assert.equal(insertOrderMock.mock.callCount(), 1);
        });
    });

    describe('orderService.createOrder (Manual OWNER discounts)', () => {
        it('passes exact MySQL-matching discountAmount (0.29 for $2.85 @ 10%) and audit total (2.56)', async (t) => {
            const case1 = stubOrderCreateDeps(t, { unitPrice: 2.85 });
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'PERCENT',
                    discount_value: 10,
                    discount_reason: 'Regular customer',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(case1.getInsertedOrderPayload().discountAmount, 0.29);
            assert.equal(case1.getLastAuditLog().details.total, 2.56);
        });

        it('passes exact MySQL-matching discountAmount for fractional percentage ($1.00 @ 14.5% -> 0.15)', async (t) => {
            const case2 = stubOrderCreateDeps(t, { unitPrice: 1.00 });
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'PERCENT',
                    discount_value: 14.5,
                    discount_reason: 'Special promo',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(case2.getInsertedOrderPayload().discountAmount, 0.15);
            assert.equal(case2.getLastAuditLog().details.total, 0.85);
        });

        it('rounds half-away-from-zero manual discount values (1.005 -> 1.01, 0.005 -> 0.01) and accepts PERCENT=100 and FIXED=150', async (t) => {
            const deps = stubOrderCreateDeps(t, { unitPrice: 200.00 });

            // 1.005% on $200.00: roundUsd(1.005) = 1.01 -> discountAmount = 2.02 (toFixed(2) would give 1.00 -> 2.00)
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'PERCENT',
                    discount_value: 1.005,
                    discount_reason: 'Half-up rounding check',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(deps.getInsertedOrderPayload().discountValue, 1.01);
            assert.equal(deps.getInsertedOrderPayload().discountAmount, 2.02);

            // 0.005 FIXED -> rounds half-up to 0.01
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'FIXED',
                    discount_value: 0.005,
                    discount_reason: 'Minimum cent rounding check',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(deps.getInsertedOrderPayload().discountValue, 0.01);
            assert.equal(deps.getInsertedOrderPayload().discountAmount, 0.01);

            // PERCENT = 100 boundary
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'PERCENT',
                    discount_value: 100,
                    discount_reason: 'Full comp percent',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(deps.getInsertedOrderPayload().discountAmount, 200);
            assert.equal(deps.getLastAuditLog().details.total, 0);

            // FIXED = 150 (> 100)
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'FIXED',
                    discount_value: 150,
                    discount_reason: 'Large fixed discount',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(deps.getInsertedOrderPayload().discountAmount, 150);
            assert.equal(deps.getLastAuditLog().details.total, 50);
        });

        it('handles manual FIXED discount (including FIXED === subtotal) and rejects FIXED > subtotal with 400', async (t) => {
            const deps = stubOrderCreateDeps(t, { unitPrice: 1.45 });
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'FIXED',
                    discount_value: 0.15,
                    discount_reason: 'Loyalty credit',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(deps.getInsertedOrderPayload().discountAmount, 0.15);
            assert.equal(deps.getLastAuditLog().details.total, 1.3);

            // Exact comp: FIXED === subtotal must succeed with audit total 0
            await orderService.createOrder({
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    order_type: 'TAKEAWAY',
                    discount_type: 'FIXED',
                    discount_value: 1.45,
                    discount_reason: 'Exact comp',
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });
            assert.equal(deps.getInsertedOrderPayload().discountAmount, 1.45);
            assert.equal(deps.getLastAuditLog().details.total, 0);
            assert.equal(deps.insertOrderMock.mock.callCount(), 2);

            await assert.rejects(
                () =>
                    orderService.createOrder({
                        user: { id: 1, role: 'OWNER' },
                        orderData: {
                            order_type: 'TAKEAWAY',
                            discount_type: 'FIXED',
                            discount_value: 2.00,
                            discount_reason: 'Too big',
                            items: [{ variant_id: 100, quantity: 1 }]
                        },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400
            );
            assert.equal(deps.insertOrderMock.mock.callCount(), 2);
        });

        it('rejects sub-cent, over-100%, negative, NaN/non-finite, coerced, and overflow manual discount values with 400 before DB transaction', async (t) => {
            const { getInsertedOrderPayload, getConnectionMock } = stubOrderCreateDeps(t, { unitPrice: 5.00 });

            const invalidCases = [
                { discount_type: 'PERCENT', discount_value: 0.001 },
                { discount_type: 'FIXED', discount_value: 0.004 },
                { discount_type: 'PERCENT', discount_value: 100.004 },
                { discount_type: 'PERCENT', discount_value: -5 },
                { discount_type: 'PERCENT', discount_value: -0.004 },
                { discount_type: 'PERCENT', discount_value: NaN },
                { discount_type: 'FIXED', discount_value: NaN },
                { discount_type: 'PERCENT', discount_value: Infinity },
                { discount_type: 'PERCENT', discount_value: null },
                { discount_type: 'PERCENT', discount_value: '' },
                { discount_type: 'PERCENT', discount_value: '   ' },
                { discount_type: 'PERCENT', discount_value: [] },
                { discount_type: 'PERCENT', discount_value: [10] },
                { discount_type: 'PERCENT', discount_value: true },
                { discount_type: 'PERCENT', discount_value: false },
                { discount_type: 'PERCENT', discount_value: { valueOf: () => 5 } },
                { discount_type: 'PERCENT', discount_value: '0x10' },
                { discount_type: 'PERCENT', discount_value: '0x0' },
                { discount_type: 'PERCENT', discount_value: '0b0' },
                { discount_type: 'PERCENT', discount_value: '0o0' }
            ];

            for (const c of invalidCases) {
                await assert.rejects(
                    () =>
                        orderService.createOrder({
                            user: { id: 1, role: 'OWNER' },
                            orderData: {
                                order_type: 'TAKEAWAY',
                                discount_type: c.discount_type,
                                discount_value: c.discount_value,
                                discount_reason: 'Invalid discount test',
                                items: [{ variant_id: 100, quantity: 1 }]
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400,
                    `Expected 400 for ${c.discount_type} ${String(c.discount_value)}`
                );
            }

            // Prove range guard (not FIXED > subtotal) rejects out-of-range values
            for (const overflowVal of [9999999999.995, 10000000000, 1e15]) {
                await assert.rejects(
                    () =>
                        orderService.createOrder({
                            user: { id: 1, role: 'OWNER' },
                            orderData: {
                                order_type: 'TAKEAWAY',
                                discount_type: 'FIXED',
                                discount_value: overflowVal,
                                discount_reason: 'Overflow test',
                                items: [{ variant_id: 100, quantity: 1 }]
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400 && /out of valid range/i.test(err.message)
                );
            }

            // Oversized manual order subtotal -> 400 before DB
            await assert.rejects(
                () =>
                    orderService.createOrder({
                        user: { id: 1, role: 'OWNER' },
                        orderData: {
                            order_type: 'TAKEAWAY',
                            discount_type: 'PERCENT',
                            discount_value: 10,
                            discount_reason: 'Huge order',
                            items: [{ variant_id: 100, quantity: 900000000000000 }]
                        },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /exceeds maximum supported amount/i.test(err.message)
            );

            assert.equal(getInsertedOrderPayload(), null);
            assert.equal(getConnectionMock.mock.callCount(), 0);
        });
    });

    describe('orderService.updateOrder (recalculate & validate PERCENT discount)', () => {
        it('recalculates exact MySQL-matching discountAmount (0.29 for $1.90 @ 15%) and audit total (1.61) when items are updated', async (t) => {
            let updatedPayload = null;
            let lastAuditLog = null;

            t.mock.method(orderModel, 'findOrderById', async () => ({
                id: 601,
                receipt_no: 'RCP-20261206-0002',
                status: 'OPEN',
                shift_id: 10,
                order_type: 'TAKEAWAY',
                table_no: null,
                subtotal: 4.00,
                note: null,
                cashier: { id: 1, name: 'Shop Owner' },
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 15,
                    amount: 0.60,
                    approved_by: { id: 1, name: 'Shop Owner' },
                    reason: 'VIP guest'
                }
            }));
            t.mock.method(orderModel, 'findOrderForUpdate', async () => ({
                id: 601,
                receipt_no: 'RCP-20261206-0002',
                cashier_id: 1,
                shift_id: 10,
                order_type: 'TAKEAWAY',
                table_no: null,
                status: 'OPEN',
                subtotal: 4.00,
                discount_code_id: null,
                discount_type: 'PERCENT',
                discount_value: 15,
                discount_amount: 0.60,
                discount_approved_by: 1,
                discount_reason: 'VIP guest',
                note: null
            }));
            t.mock.method(shiftModel, 'findShiftById', async () => ({
                id: 10,
                status: 'OPEN'
            }));
            t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
                {
                    variant_id: 100,
                    variant_name: 'Regular',
                    price: 1.90,
                    variant_active: 1,
                    product_id: 50,
                    product_name: 'Espresso',
                    product_type: 'DRINK',
                    product_active: 1
                }
            ]);
            t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
            t.mock.method(orderModel, 'findUserRoleById', async (id) => ({
                id,
                name: 'Shop Owner',
                role: 'OWNER',
                is_active: true
            }));
            t.mock.method(orderModel, 'deleteOrderItemsByOrderId', async () => 1);
            t.mock.method(orderModel, 'insertOrderItem', async () => 702);
            t.mock.method(orderModel, 'updateOrderById', async (payload) => {
                updatedPayload = payload;
                return 1;
            });
            t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
                lastAuditLog = payload;
                return 1;
            });
            t.mock.method(pool, 'getConnection', async () => createFakeTxConnection());

            await orderService.updateOrder({
                orderId: 601,
                user: { id: 1, role: 'OWNER' },
                orderData: {
                    items: [{ variant_id: 100, quantity: 1 }]
                },
                ipAddress: '127.0.0.1'
            });

            assert.equal(updatedPayload.subtotal, 1.90);
            assert.equal(updatedPayload.discountType, 'PERCENT');
            assert.equal(updatedPayload.discountValue, 15);
            assert.equal(updatedPayload.discountAmount, 0.29);
            assert.equal(lastAuditLog.details.total, 1.61);
        });

        it('rejects coerced, sub-cent, over-100%, and oversized-subtotal discount updates in updateOrder with 400 before DB transaction', async (t) => {
            let existingSubtotal = 4.00;
            t.mock.method(orderModel, 'findOrderById', async () => ({
                id: 602,
                receipt_no: 'RCP-20261206-0003',
                status: 'OPEN',
                shift_id: 10,
                order_type: 'TAKEAWAY',
                table_no: null,
                subtotal: existingSubtotal,
                note: null,
                cashier: { id: 1, name: 'Shop Owner' },
                discount: {
                    code_id: null,
                    type: 'PERCENT',
                    value: 15,
                    amount: 0.60,
                    approved_by: { id: 1, name: 'Shop Owner' },
                    reason: 'VIP guest'
                }
            }));
            t.mock.method(shiftModel, 'findShiftById', async () => ({
                id: 10,
                status: 'OPEN'
            }));
            t.mock.method(orderModel, 'findUserRoleById', async (id) => ({
                id,
                name: 'Shop Owner',
                role: 'OWNER',
                is_active: true
            }));
            const updateOrderMock = t.mock.method(orderModel, 'updateOrderById', async () => 1);
            const getConnectionMock = t.mock.method(pool, 'getConnection', async () => createFakeTxConnection());
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            for (const badDiscountValue of ['', null, [], '0x10', '0x0', 0.004, 100.004, NaN]) {
                await assert.rejects(
                    () =>
                        orderService.updateOrder({
                            orderId: 602,
                            user: { id: 1, role: 'OWNER' },
                            orderData: {
                                discount_value: badDiscountValue
                            },
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400,
                    `Expected 400 in updateOrder for discount_value=${String(badDiscountValue)}`
                );
            }

            // Even if an existing order carries an out-of-range subtotal, safeCalculatePercentDiscount returns 400 (never 500)
            existingSubtotal = 1.8e15;
            await assert.rejects(
                () =>
                    orderService.updateOrder({
                        orderId: 602,
                        user: { id: 1, role: 'OWNER' },
                        orderData: {
                            note: 'Trigger recalc'
                        },
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400 && /exceeds maximum supported amount/i.test(err.message)
            );

            assert.equal(updateOrderMock.mock.callCount(), 0);
            assert.equal(getConnectionMock.mock.callCount(), 0);
        });
    });
});
