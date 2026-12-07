const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
const { isFkConstraintError } = require('../src/utils/db-error.util');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');
const userModel = require('../src/modules/users/user.model');
const userService = require('../src/modules/users/user.service');
const productModel = require('../src/modules/products/product.model');
const productService = require('../src/modules/products/product.service');
const inventoryModel = require('../src/modules/inventory/inventory.model');
const inventoryService = require('../src/modules/inventory/inventory.service');
const orderModel = require('../src/modules/orders/order.model');
const orderService = require('../src/modules/orders/order.service');
const shiftModel = require('../src/modules/shifts/shift.model');
const settingModel = require('../src/modules/settings/setting.model');

const listJsFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listJsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
};

const forbidPoolQuery = (t) => {
    t.mock.method(pool, 'query', async (sql) => {
        throw new Error(`LIVE_DB_POOL_QUERY_FORBIDDEN: ${sql}`);
    });
};

const assertOrdered = (sqls, patterns) => {
    let prev = -1;
    for (const pattern of patterns) {
        const idx = sqls.findIndex((s, i) => i > prev && (pattern instanceof RegExp ? pattern.test(s) : s === pattern));
        assert.ok(
            idx > prev,
            `Expected SQL matching ${pattern} after index ${prev}. Executed SQL:\n${sqls.map((s, i) => `  [${i}] ${s}`).join('\n')}`
        );
        prev = idx;
    }
};

const createSqlMockConn = (handler, { beginTransactionError = null, rollbackError = null, seqLockAcquired = 1 } = {}) => {
    const executed = [];
    const conn = {
        executed,
        beginCount: 0,
        commitCount: 0,
        rollbackCount: 0,
        releaseCount: 0,
        async beginTransaction() {
            conn.beginCount += 1;
            executed.push({ sql: 'BEGIN', params: [] });
            if (beginTransactionError) throw beginTransactionError;
        },
        async query(sql, params = []) {
            const clean = String(sql).replace(/\s+/g, ' ').trim();
            executed.push({ sql: clean, params });
            if (/SELECT GET_LOCK\('coffee_pos_order_seq', 5\) AS acquired/i.test(clean)) {
                return [[{ acquired: seqLockAcquired }]];
            }
            if (/SELECT RELEASE_LOCK\('coffee_pos_order_seq'\)/i.test(clean)) {
                return [[{ released: 1 }]];
            }
            return handler ? await handler(clean, params, executed) : [[]];
        },
        async commit() {
            conn.commitCount += 1;
            executed.push({ sql: 'COMMIT', params: [] });
        },
        async rollback() {
            conn.rollbackCount += 1;
            executed.push({ sql: 'ROLLBACK', params: [] });
            if (rollbackError) throw rollbackError;
        },
        release() {
            conn.releaseCount += 1;
        }
    };
    return conn;
};

const fkErrorVariants = () => [
    Object.assign(new Error('FK code 2'), { code: 'ER_ROW_IS_REFERENCED_2' }),
    Object.assign(new Error('FK code 1'), { code: 'ER_ROW_IS_REFERENCED' }),
    Object.assign(new Error('FK errno'), { errno: 1451 })
];

const deadlockError = () => Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 });

describe('Critical Finding #7: Eliminate SET FOREIGN_KEY_CHECKS = 0 / TRUNCATE TABLE & preserve referential integrity', () => {
    describe('Codebase-wide invariants & shared db-error helper', () => {
        it('contains zero occurrences of FOREIGN_KEY_CHECKS or TRUNCATE TABLE anywhere under src/', () => {
            const srcRoot = path.resolve(__dirname, '../src');
            const violations = [];
            for (const file of listJsFiles(srcRoot)) {
                const content = fs.readFileSync(file, 'utf8');
                if (/FOREIGN_KEY_CHECKS|\bTRUNCATE\s+TABLE\b/i.test(content)) {
                    violations.push(path.relative(srcRoot, file));
                }
            }
            assert.deepEqual(violations, [], `Found forbidden FOREIGN_KEY_CHECKS or TRUNCATE TABLE in: ${violations.join(', ')}`);
        });

        it('auditLogsModel exposes no delete/clear methods (append-only; bulk clear is exclusively via settingModel.clearSystemData)', () => {
            assert.equal(auditLogsModel.clearAllAuditLogs, undefined);
            assert.equal(auditLogsModel.deleteAuditLogById, undefined);
        });

        it('isFkConstraintError matches each FK error code/errno independently and rejects non-FK errors', () => {
            assert.equal(isFkConstraintError({ code: 'ER_ROW_IS_REFERENCED_2' }), true);
            assert.equal(isFkConstraintError({ code: 'ER_ROW_IS_REFERENCED' }), true);
            assert.equal(isFkConstraintError({ errno: 1451 }), true);
            assert.equal(isFkConstraintError(deadlockError()), false);
            assert.equal(isFkConstraintError(null), false);
            assert.equal(isFkConstraintError(undefined), false);
            assert.equal(isFkConstraintError({}), false);
        });
    });

    describe('Users: reject hard-delete with transaction history & enforce atomic last-owner guard', () => {
        it('userModel.checkUserHasTransactions inspects all 7 transactional tables and all 3 order user columns', async (t) => {
            forbidPoolQuery(t);
            const tableMatchPatterns = [
                /FROM orders WHERE cashier_id = \? OR cancelled_by = \? OR discount_approved_by = \? LIMIT 1/i,
                /FROM shifts WHERE user_id = \? LIMIT 1/i,
                /FROM expenses WHERE created_by = \? OR voided_by = \? LIMIT 1/i,
                /FROM discount_codes WHERE created_by = \? LIMIT 1/i,
                /FROM payments WHERE received_by = \? LIMIT 1/i,
                /FROM refunds WHERE approved_by = \? LIMIT 1/i,
                /FROM stock_movements WHERE created_by = \? LIMIT 1/i
            ];

            for (const targetPattern of tableMatchPatterns) {
                const conn = createSqlMockConn((sql) => [targetPattern.test(sql) ? [{ id: 1 }] : []]);
                assert.equal(await userModel.checkUserHasTransactions(5, conn), true, `Expected true when matched ${targetPattern}`);
            }

            const emptyConn = createSqlMockConn(() => [[]]);
            assert.equal(await userModel.checkUserHasTransactions(5, emptyConn), false);
            assert.equal(emptyConn.executed.length, 7);
        });

        it('userService.deleteUser blocks users with transactions (409), blocks last active OWNER (400), allows inactive OWNER & clean STAFF deletion', async (t) => {
            forbidPoolQuery(t);
            let foundUser = { id: 5, name: 'Cashier', email: 'c@shop.com', role: 'STAFF', is_active: true };
            let activeOwners = 1;
            let hasTx = true;

            t.mock.method(userModel, 'findUserById', async () => foundUser);
            t.mock.method(userModel, 'countActiveOwners', async () => activeOwners);
            t.mock.method(userModel, 'checkUserHasTransactions', async () => hasTx);
            const revokeMock = t.mock.method(userModel, 'revokeUserSessions', async () => {});
            const deleteMock = t.mock.method(userModel, 'deleteUserById', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            // 1. User with transaction history -> 409 before delete/revoke/audit
            await assert.rejects(
                () => userService.deleteUser({ id: 5, removerId: 1, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409 && /deactivate/i.test(err.message)
            );
            assert.equal(revokeMock.mock.callCount(), 0);
            assert.equal(deleteMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            // 2. Last active OWNER -> 400
            foundUser = { id: 2, name: 'Owner', email: 'o@shop.com', role: 'OWNER', is_active: true };
            hasTx = false;
            activeOwners = 1;
            await assert.rejects(
                () => userService.deleteUser({ id: 2, removerId: 1, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /remaining active OWNER/i.test(err.message)
            );
            assert.equal(deleteMock.mock.callCount(), 0);

            // 3. Inactive OWNER with zero transactions -> allowed even when activeOwners === 1
            foundUser = { id: 3, name: 'Old Owner', email: 'old@shop.com', role: 'OWNER', is_active: false };
            assert.equal(await userService.deleteUser({ id: 3, removerId: 1, ipAddress: '127.0.0.1' }), true);
            assert.equal(deleteMock.mock.callCount(), 1);
            assert.equal(revokeMock.mock.callCount(), 0);

            // 4. Clean STAFF user -> succeeds
            foundUser = { id: 5, name: 'Cashier', email: 'c@shop.com', role: 'STAFF', is_active: true };
            assert.equal(await userService.deleteUser({ id: 5, removerId: 1, ipAddress: '127.0.0.1' }), true);
            assert.equal(deleteMock.mock.callCount(), 2);
            assert.equal(auditMock.mock.callCount(), 2);
        });

        it('userModel.deleteUserById locks users in ASC order, enforces last-active-OWNER & transactions under lock, deletes cleanly, and handles all error paths', async (t) => {
            forbidPoolQuery(t);
            let lockedRows = [{ id: 1, role: 'OWNER', is_active: 1 }, { id: 5, role: 'STAFF', is_active: 1 }];
            let hasOrder = false;
            let deleteError = null;
            let activeConn = null;
            let connFactory = () =>
                createSqlMockConn((sql) => {
                    if (/SELECT id, role, is_active FROM users WHERE id = \? OR \(role = 'OWNER' AND is_active = TRUE\) ORDER BY id ASC FOR UPDATE/i.test(sql)) {
                        return [lockedRows];
                    }
                    if (/FROM orders WHERE cashier_id/i.test(sql)) return [hasOrder ? [{ id: 100 }] : []];
                    if (/^DELETE FROM users WHERE id = \?$/i.test(sql)) {
                        if (deleteError) throw deleteError;
                        return [{ affectedRows: 1 }];
                    }
                    return [[]];
                });

            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. Clean delete obeys strict order: lock -> audit_logs null -> delete user -> commit
            assert.equal(await userModel.deleteUserById(5), 1);
            const sqls = activeConn.executed.map((e) => e.sql);
            assert.equal(sqls.some((s) => /FOREIGN_KEY_CHECKS/i.test(s)), false);
            assert.equal(sqls.some((s) => /UPDATE\s+(shifts|orders|payments|refunds|expenses|discount_codes|stock_movements)\b/i.test(s)), false);
            assertOrdered(sqls, [
                'BEGIN',
                /SELECT id, role, is_active FROM users WHERE id = \? OR \(role = 'OWNER' AND is_active = TRUE\) ORDER BY id ASC FOR UPDATE/i,
                /^UPDATE audit_logs SET user_id = NULL WHERE user_id = \?$/i,
                /^DELETE FROM users WHERE id = \?$/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 2. Last active OWNER under lock -> 400; inactive OWNER -> allowed
            lockedRows = [{ id: 1, role: 'OWNER', is_active: 1 }];
            await assert.rejects(() => userModel.deleteUserById(1), (err) => err.statusCode === 400);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            lockedRows = [{ id: 1, role: 'OWNER', is_active: 1 }, { id: 3, role: 'OWNER', is_active: 0 }];
            assert.equal(await userModel.deleteUserById(3), 1);
            assert.equal(activeConn.commitCount, 1);

            // 3. Transaction detected under lock -> 409
            lockedRows = [{ id: 1, role: 'OWNER', is_active: 1 }, { id: 5, role: 'STAFF', is_active: 1 }];
            hasOrder = true;
            await assert.rejects(() => userModel.deleteUserById(5), (err) => err.statusCode === 409);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.commitCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            // 4. Every FK error variant -> 409; non-FK error rethrown raw
            hasOrder = false;
            for (const fkErr of fkErrorVariants()) {
                deleteError = fkErr;
                await assert.rejects(() => userModel.deleteUserById(5), (err) => err.statusCode === 409);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            deleteError = deadlockError();
            await assert.rejects(() => userModel.deleteUserById(5), (err) => err.code === 'ER_LOCK_DEADLOCK');
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 5. Missing user -> 0 & rollback; beginTransaction & rollback error safety
            deleteError = null;
            lockedRows = [{ id: 1, role: 'OWNER', is_active: 1 }];
            assert.equal(await userModel.deleteUserById(999), 0);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            connFactory = () => createSqlMockConn(() => [[]], { beginTransactionError: new Error('USR_BEGIN_ERR') });
            await assert.rejects(() => userModel.deleteUserById(5), /USR_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            lockedRows = [{ id: 1, role: 'OWNER', is_active: 1 }, { id: 5, role: 'STAFF', is_active: 1 }];
            hasOrder = true;
            connFactory = () =>
                createSqlMockConn(
                    (sql) => {
                        if (/FROM users WHERE id = \?/i.test(sql)) return [lockedRows];
                        if (/FROM orders WHERE cashier_id/i.test(sql)) return [[{ id: 100 }]];
                        return [[]];
                    },
                    { rollbackError: new Error('USR_RB_ERR') }
                );
            await assert.rejects(() => userModel.deleteUserById(5), (err) => err.statusCode === 409);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });
    });

    describe('Products, Variants & Categories: preserve order_items / order_item_addons references', () => {
        it('productService.deleteCategory rejects used categories (409) and deletes unused categories cleanly', async (t) => {
            forbidPoolQuery(t);
            let used = true;
            t.mock.method(productModel, 'findCategoryById', async () => ({ id: 2, name: 'Coffee', sort_order: 1 }));
            t.mock.method(productModel, 'isCategoryUsedInOrders', async () => used);
            t.mock.method(productModel, 'countProductsByCategoryId', async () => 1);
            const delMock = t.mock.method(productModel, 'deleteCategoryById', async () => ({ deleted: true, removedImages: [] }));
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            await assert.rejects(
                () => productService.deleteCategory({ id: 2, deleterId: 1, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409 && /deactivate/i.test(err.message)
            );
            assert.equal(delMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            used = false;
            assert.equal(await productService.deleteCategory({ id: 2, deleterId: 1, ipAddress: '127.0.0.1' }), true);
            assert.equal(delMock.mock.callCount(), 1);
            assert.equal(auditMock.mock.callCount(), 1);
        });

        it('productService.deleteProduct rejects used products (409) and deletes unused products cleanly', async (t) => {
            forbidPoolQuery(t);
            let used = true;
            t.mock.method(productModel, 'findProductById', async () => ({ id: 10, name: 'Latte', category_id: 2, product_type: 'DRINK', image: null }));
            t.mock.method(productModel, 'isProductUsedInOrders', async () => used);
            const delMock = t.mock.method(productModel, 'deleteProductById', async () => true);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            await assert.rejects(
                () => productService.deleteProduct({ id: 10, deleterId: 1, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409 && /deactivate/i.test(err.message)
            );
            assert.equal(delMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            used = false;
            assert.equal(await productService.deleteProduct({ id: 10, deleterId: 1, ipAddress: '127.0.0.1' }), true);
            assert.equal(delMock.mock.callCount(), 1);
            assert.equal(auditMock.mock.callCount(), 1);
        });

        it('productService.updateProduct checks isVariantUsedInOrders on txConn, defers image unlink until commit, and removes unused variants cleanly', async (t) => {
            forbidPoolQuery(t);
            let variantUsed = true;
            let activeConn = null;
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn(() => [[]]);
                return activeConn;
            });
            t.mock.method(productModel, 'findProductById', async () => ({ id: 10, name: 'Latte', category_id: 2, product_type: 'DRINK', image: '/uploads/products/old.png' }));
            t.mock.method(productModel, 'updateProductById', async () => 1);
            t.mock.method(productModel, 'findVariantsByProductId', async () => [{ id: 101, name: 'Regular' }, { id: 102, name: 'Large' }]);
            t.mock.method(productModel, 'updateVariantById', async () => 1);
            const usedMock = t.mock.method(productModel, 'isVariantUsedInOrders', async (vid, conn) => {
                assert.equal(conn, activeConn, 'isVariantUsedInOrders must run on txConn');
                return vid === 102 && variantUsed;
            });
            const delVarMock = t.mock.method(productModel, 'deleteVariantById', async () => 1);
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const existsMock = t.mock.method(fs, 'existsSync', () => true);
            const unlinkMock = t.mock.method(fs, 'unlinkSync', () => {});

            // 1. Variant with order history -> 409, rolls back, old image NOT unlinked
            await assert.rejects(
                () =>
                    productService.updateProduct({
                        id: 10,
                        updateData: { image: '/uploads/products/new.png', variants: [{ id: 101, name: 'Regular', price: 3.0 }] },
                        updaterId: 1,
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 409 && /deactivate/i.test(err.message)
            );
            assert.equal(usedMock.mock.callCount(), 1);
            assert.equal(delVarMock.mock.callCount(), 0);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(unlinkMock.mock.callCount(), 0);

            // 2. Unused variant -> deleted, commits, old image unlinked AFTER commit
            variantUsed = false;
            await productService.updateProduct({
                id: 10,
                updateData: { image: '/uploads/products/new.png', variants: [{ id: 101, name: 'Regular', price: 3.0 }] },
                updaterId: 1,
                ipAddress: '127.0.0.1'
            });
            assert.equal(delVarMock.mock.callCount(), 1);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(existsMock.mock.callCount(), 1);
            assert.equal(unlinkMock.mock.callCount(), 1);
        });

        it('productModel.deleteCategoryById enforces FOR UPDATE, all-orders check (incl. addons), leaf-to-parent order, empty products, missing row & error paths', async (t) => {
            forbidPoolQuery(t);
            let catExists = true;
            let usedCount = 0;
            let products = [{ id: 10, image: '/uploads/products/latte.png' }];
            let delErr = null;
            let activeConn = null;
            let connFactory = () =>
                createSqlMockConn((sql) => {
                    if (/^SELECT id FROM categories WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(sql)) return [catExists ? [{ id: 2 }] : []];
                    if (/FROM order_items/i.test(sql) && /order_item_addons/i.test(sql) && !/status\s*=\s*'OPEN'/i.test(sql)) return [[{ total: usedCount }]];
                    if (/^SELECT id, image FROM products WHERE category_id = \? ORDER BY id ASC FOR UPDATE$/i.test(sql)) return [products];
                    if (/^DELETE FROM categories WHERE id = \?$/i.test(sql)) {
                        if (delErr) throw delErr;
                        return [{ affectedRows: 1 }];
                    }
                    if (/^DELETE\b/i.test(sql)) return [{ affectedRows: 1 }];
                    return [[]];
                });

            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. Clean delete with products -> strict leaf-to-parent order
            const res = await productModel.deleteCategoryById(2);
            assert.deepEqual(res, { deleted: true, removedImages: ['/uploads/products/latte.png'] });
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /^SELECT id FROM categories WHERE id = \? LIMIT 1 FOR UPDATE$/i,
                /order_item_addons/i,
                /^SELECT id, image FROM products WHERE category_id = \? ORDER BY id ASC FOR UPDATE$/i,
                /^DELETE r FROM recipes r JOIN product_variants pv/i,
                /^DELETE FROM product_variants WHERE product_id IN \(\?\)$/i,
                /^DELETE FROM products WHERE category_id = \?$/i,
                /^DELETE FROM categories WHERE id = \?$/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 2. Empty category (products = []) skips IN (?) child deletes
            products = [];
            const emptyRes = await productModel.deleteCategoryById(2);
            assert.deepEqual(emptyRes, { deleted: true, removedImages: [] });
            assert.equal(activeConn.executed.some((e) => /IN \(\?\)/i.test(e.sql)), false);
            assert.equal(activeConn.commitCount, 1);

            // 3. Missing category -> rollback & { deleted: false, removedImages: [] }
            catExists = false;
            assert.deepEqual(await productModel.deleteCategoryById(999), { deleted: false, removedImages: [] });
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 4. In-tx usage -> 409, zero DELETEs; FK error variants -> 409; non-FK error -> rethrown raw
            catExists = true;
            usedCount = 1;
            await assert.rejects(() => productModel.deleteCategoryById(2), (err) => err.statusCode === 409);
            assert.equal(activeConn.executed.some((e) => /^DELETE\b/i.test(e.sql)), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            usedCount = 0;
            for (const fkErr of fkErrorVariants()) {
                delErr = fkErr;
                await assert.rejects(() => productModel.deleteCategoryById(2), (err) => err.statusCode === 409);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            delErr = deadlockError();
            await assert.rejects(() => productModel.deleteCategoryById(2), (err) => err.code === 'ER_LOCK_DEADLOCK');
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 5. beginTransaction & rollback error safety
            connFactory = () => createSqlMockConn(() => [[]], { beginTransactionError: new Error('CAT_BEGIN_ERR') });
            await assert.rejects(() => productModel.deleteCategoryById(2), /CAT_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            connFactory = () =>
                createSqlMockConn(
                    (sql) => {
                        if (/^SELECT id FROM categories WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(sql)) return [[{ id: 2 }]];
                        if (/order_item_addons/i.test(sql)) return [[{ total: 1 }]];
                        return [[]];
                    },
                    { rollbackError: new Error('CAT_RB_ERR') }
                );
            await assert.rejects(() => productModel.deleteCategoryById(2), (err) => err.statusCode === 409);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('productModel.deleteProductById and deleteVariantById enforce FOR UPDATE, all-orders check, standalone vs caller-tx semantics, missing row & error paths', async (t) => {
            forbidPoolQuery(t);
            let exists = true;
            let usedCount = 0;
            let delErr = null;
            let activeConn = null;
            const makeHandler = () => (sql) => {
                if (/^SELECT id FROM (products|product_variants) WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(sql)) return [exists ? [{ id: 10 }] : []];
                if (/FROM order_items/i.test(sql) && /order_item_addons/i.test(sql) && !/status\s*=\s*'OPEN'/i.test(sql)) return [[{ total: usedCount }]];
                if (/^DELETE FROM (products|product_variants) WHERE id = \?$/i.test(sql)) {
                    if (delErr) throw delErr;
                    return [{ affectedRows: 1 }];
                }
                if (/^DELETE\b/i.test(sql)) return [{ affectedRows: 1 }];
                return [[]];
            };
            let connFactory = () => createSqlMockConn(makeHandler());

            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. deleteProductById standalone happy path
            assert.equal(await productModel.deleteProductById(10), true);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /^SELECT id FROM products WHERE id = \? LIMIT 1 FOR UPDATE$/i,
                /order_item_addons/i,
                /^DELETE r FROM recipes r JOIN product_variants pv/i,
                /^DELETE FROM product_variants WHERE product_id = \?$/i,
                /^DELETE FROM products WHERE id = \?$/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 2. deleteProductById caller-owned tx (happy, missing, error) never touches begin/commit/rollback/release
            let callerConn = createSqlMockConn(makeHandler());
            assert.equal(await productModel.deleteProductById(10, callerConn), true);
            assert.equal(callerConn.beginCount, 0);
            assert.equal(callerConn.commitCount, 0);
            assert.equal(callerConn.releaseCount, 0);

            exists = false;
            callerConn = createSqlMockConn(makeHandler());
            assert.equal(await productModel.deleteProductById(999, callerConn), false);
            assert.equal(callerConn.rollbackCount, 0);
            assert.equal(callerConn.releaseCount, 0);
            assert.equal(await productModel.deleteProductById(999), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            exists = true;
            usedCount = 1;
            callerConn = createSqlMockConn(makeHandler());
            await assert.rejects(() => productModel.deleteProductById(10, callerConn), (err) => err.statusCode === 409);
            assert.equal(callerConn.rollbackCount, 0);
            assert.equal(callerConn.releaseCount, 0);
            await assert.rejects(() => productModel.deleteProductById(10), (err) => err.statusCode === 409);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 3. deleteVariantById standalone + caller-owned tx (happy, missing, used, FK variants, non-FK)
            usedCount = 0;
            assert.equal(await productModel.deleteVariantById(101), 1);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /^SELECT id FROM product_variants WHERE id = \? LIMIT 1 FOR UPDATE$/i,
                /order_item_addons/i,
                /^DELETE FROM recipes WHERE variant_id = \?$/i,
                /^DELETE FROM product_variants WHERE id = \?$/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            callerConn = createSqlMockConn(makeHandler());
            assert.equal(await productModel.deleteVariantById(101, callerConn), 1);
            assert.equal(callerConn.beginCount, 0);
            assert.equal(callerConn.commitCount, 0);
            assert.equal(callerConn.releaseCount, 0);

            exists = false;
            callerConn = createSqlMockConn(makeHandler());
            assert.equal(await productModel.deleteVariantById(999, callerConn), 0);
            assert.equal(callerConn.rollbackCount, 0);
            assert.equal(await productModel.deleteVariantById(999), 0);
            assert.equal(activeConn.rollbackCount, 1);

            exists = true;
            usedCount = 1;
            callerConn = createSqlMockConn(makeHandler());
            await assert.rejects(() => productModel.deleteVariantById(101, callerConn), (err) => err.statusCode === 409);
            assert.equal(callerConn.rollbackCount, 0);
            await assert.rejects(() => productModel.deleteVariantById(101), (err) => err.statusCode === 409);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            usedCount = 0;
            for (const fkErr of fkErrorVariants()) {
                delErr = fkErr;
                await assert.rejects(() => productModel.deleteProductById(10), (err) => err.statusCode === 409);
                await assert.rejects(() => productModel.deleteVariantById(101), (err) => err.statusCode === 409);
            }
            delErr = deadlockError();
            await assert.rejects(() => productModel.deleteProductById(10), (err) => err.code === 'ER_LOCK_DEADLOCK');
            await assert.rejects(() => productModel.deleteVariantById(101), (err) => err.code === 'ER_LOCK_DEADLOCK');

            // 4. beginTransaction & rollback error safety for both standalone paths
            delErr = null;
            connFactory = () => createSqlMockConn(makeHandler(), { beginTransactionError: new Error('PV_BEGIN_ERR') });
            await assert.rejects(() => productModel.deleteProductById(10), /PV_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);
            await assert.rejects(() => productModel.deleteVariantById(101), /PV_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            usedCount = 1;
            connFactory = () => createSqlMockConn(makeHandler(), { rollbackError: new Error('PV_RB_ERR') });
            await assert.rejects(() => productModel.deleteProductById(10), (err) => err.statusCode === 409);
            await assert.rejects(() => productModel.deleteVariantById(101), (err) => err.statusCode === 409);
            assert.equal(consoleErrMock.mock.callCount(), 2);
        });
    });

    describe('Inventory: reject referenced ingredients & lock ingredients->stock_movements safely', () => {
        it('inventoryService.deleteIngredient enforces boundary count=1 guards (409) and deletes unused ingredients cleanly', async (t) => {
            forbidPoolQuery(t);
            let moveCount = 1;
            let recipeCount = 0;
            t.mock.method(inventoryModel, 'findIngredientById', async () => ({ id: 7, name: 'Coffee Beans', unit: 'G' }));
            t.mock.method(inventoryModel, 'countStockMovementsByIngredientId', async () => moveCount);
            t.mock.method(inventoryModel, 'countRecipesByIngredientId', async () => recipeCount);
            const delMock = t.mock.method(inventoryModel, 'deleteIngredientById', async () => 1);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            await assert.rejects(
                () => inventoryService.deleteIngredient({ id: 7, deleterId: 1, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409 && /stock movement|deactivate/i.test(err.message)
            );

            moveCount = 0;
            recipeCount = 1;
            await assert.rejects(
                () => inventoryService.deleteIngredient({ id: 7, deleterId: 1, ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 409 && /recipe/i.test(err.message)
            );
            assert.equal(delMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            recipeCount = 0;
            assert.equal(await inventoryService.deleteIngredient({ id: 7, deleterId: 1, ipAddress: '127.0.0.1' }), true);
            assert.equal(delMock.mock.callCount(), 1);
            assert.equal(auditMock.mock.callCount(), 1);
        });

        it('inventoryModel.deleteIngredientById locks FOR UPDATE, enforces boundary checks, missing row, FK variants & tx error safety', async (t) => {
            forbidPoolQuery(t);
            let exists = true;
            let moveCount = 0;
            let recipeCount = 0;
            let delErr = null;
            let activeConn = null;
            const makeHandler = () => (sql) => {
                if (/FROM ingredients WHERE id = \? FOR UPDATE/i.test(sql)) return [exists ? [{ id: 7, name: 'Milk', unit: 'ML', current_stock: 0, is_active: 1 }] : []];
                if (/FROM stock_movements WHERE ingredient_id/i.test(sql)) return [[{ total: moveCount }]];
                if (/FROM recipes WHERE ingredient_id/i.test(sql)) return [[{ total: recipeCount }]];
                if (/^DELETE FROM ingredients WHERE id = \?$/i.test(sql)) {
                    if (delErr) throw delErr;
                    return [{ affectedRows: 1 }];
                }
                return [[]];
            };
            let connFactory = () => createSqlMockConn(makeHandler());

            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. Clean delete
            assert.equal(await inventoryModel.deleteIngredientById(7), 1);
            const sqls = activeConn.executed.map((e) => e.sql);
            assert.equal(sqls.some((s) => /DELETE FROM (recipes|stock_movements)/i.test(s)), false);
            assertOrdered(sqls, [
                'BEGIN',
                /FROM ingredients WHERE id = \? FOR UPDATE/i,
                /FROM stock_movements WHERE ingredient_id/i,
                /FROM recipes WHERE ingredient_id/i,
                /^DELETE FROM ingredients WHERE id = \?$/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 2. Missing ingredient -> 0 & rollback
            exists = false;
            assert.equal(await inventoryModel.deleteIngredientById(999), 0);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 3. Under-lock movement=1 & recipe=1 -> 409, zero DELETEs
            exists = true;
            moveCount = 1;
            await assert.rejects(() => inventoryModel.deleteIngredientById(7), (err) => err.statusCode === 409);
            assert.equal(activeConn.executed.some((e) => /^DELETE\b/i.test(e.sql)), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            moveCount = 0;
            recipeCount = 1;
            await assert.rejects(() => inventoryModel.deleteIngredientById(7), (err) => err.statusCode === 409);
            assert.equal(activeConn.executed.some((e) => /^DELETE\b/i.test(e.sql)), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 4. FK error variants -> 409; non-FK rethrown raw; beginTransaction & rollback error safety
            recipeCount = 0;
            for (const fkErr of fkErrorVariants()) {
                delErr = fkErr;
                await assert.rejects(() => inventoryModel.deleteIngredientById(7), (err) => err.statusCode === 409);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            delErr = deadlockError();
            await assert.rejects(() => inventoryModel.deleteIngredientById(7), (err) => err.code === 'ER_LOCK_DEADLOCK');

            delErr = null;
            connFactory = () => createSqlMockConn(makeHandler(), { beginTransactionError: new Error('ING_BEGIN_ERR') });
            await assert.rejects(() => inventoryModel.deleteIngredientById(7), /ING_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            moveCount = 1;
            connFactory = () => createSqlMockConn(makeHandler(), { rollbackError: new Error('ING_RB_ERR') });
            await assert.rejects(() => inventoryModel.deleteIngredientById(7), (err) => err.statusCode === 409);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('inventoryService.deleteStockMovement and inventoryModel.deleteStockMovementById block SALE/RETURN movements and lock ingredients -> stock_movements', async (t) => {
            let serviceMov = { id: 30, ingredient_id: 7, order_id: 100, movement_type: 'SALE', quantity_change: -18 };
            t.mock.method(inventoryModel, 'findStockMovementById', async () => serviceMov);
            const delSmMock = t.mock.method(inventoryModel, 'deleteStockMovementById', async () => true);
            const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            for (const blocked of [
                { id: 30, ingredient_id: 7, order_id: 100, movement_type: 'SALE', quantity_change: -18 },
                { id: 31, ingredient_id: 7, order_id: 100, movement_type: 'RETURN', quantity_change: 18 }
            ]) {
                serviceMov = blocked;
                await assert.rejects(
                    () => inventoryService.deleteStockMovement({ id: blocked.id, deleterId: 1, ipAddress: '127.0.0.1' }),
                    (err) => err.statusCode === 409 && /order-linked/i.test(err.message)
                );
            }
            assert.equal(delSmMock.mock.callCount(), 0);
            assert.equal(auditMock.mock.callCount(), 0);

            serviceMov = { id: 32, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE', quantity_change: 500 };
            assert.equal(await inventoryService.deleteStockMovement({ id: 32, deleterId: 1, ipAddress: '127.0.0.1' }), true);
            assert.equal(delSmMock.mock.callCount(), 1);
        });

        it('inventoryModel.deleteStockMovementById enforces ingredients(X)->stock_movements(X) lock order, rejects order-linked & concurrent mutations, and handles FK/tx errors', async (t) => {
            let hintRows = [{ id: 32, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE' }];
            let lockedMovRows = [{ id: 32, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE', quantity_change: 500 }];
            let delErr = null;
            let activeConn = null;

            t.mock.method(pool, 'query', async (sql) => {
                assert.match(sql, /SELECT id, ingredient_id, order_id, movement_type FROM stock_movements WHERE id = \? LIMIT 1/i);
                return [hintRows];
            });
            const makeHandler = () => (sql) => {
                if (/^SELECT id, name, unit, CAST\(current_stock AS CHAR\) AS current_stock FROM ingredients WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(sql)) {
                    return [[{ id: 7, name: 'Coffee Beans', unit: 'G', current_stock: '1000.0000' }]];
                }
                if (/^SELECT id, ingredient_id, order_id, movement_type, CAST\(quantity_change AS CHAR\) AS quantity_change FROM stock_movements WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(sql)) {
                    return [lockedMovRows];
                }
                if (/^DELETE FROM stock_movements WHERE id = \?$/i.test(sql)) {
                    if (delErr) throw delErr;
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 1 }];
            };
            let connFactory = () => createSqlMockConn(makeHandler());
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. Pre-read missing -> false without acquiring tx connection; pre-read SALE -> 409 without tx connection
            hintRows = [];
            assert.equal(await inventoryModel.deleteStockMovementById(999), false);
            hintRows = [{ id: 30, ingredient_id: 7, order_id: 100, movement_type: 'SALE' }];
            await assert.rejects(() => inventoryModel.deleteStockMovementById(30), (err) => err.statusCode === 409);
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. Clean PURCHASE movement -> locks ingredients BEFORE stock_movements, reverses stock, deletes row
            hintRows = [{ id: 32, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE' }];
            assert.equal(await inventoryModel.deleteStockMovementById(32), true);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /^SELECT id, name, unit, CAST\(current_stock AS CHAR\) AS current_stock FROM ingredients WHERE id = \? LIMIT 1 FOR UPDATE$/i,
                /^SELECT id, ingredient_id, order_id, movement_type, CAST\(quantity_change AS CHAR\) AS quantity_change FROM stock_movements WHERE id = \? LIMIT 1 FOR UPDATE$/i,
                /UPDATE ingredients SET current_stock = current_stock - CAST\(\? AS DECIMAL\(14,4\)\) WHERE id = \? AND current_stock >= CAST\(\? AS DECIMAL\(14,4\)\)/i,
                /^DELETE FROM stock_movements WHERE id = \?$/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 3. Under-lock guards: missing (-> false), ingredient_id changed (-> 409), became order-linked (-> 409)
            lockedMovRows = [];
            assert.equal(await inventoryModel.deleteStockMovementById(32), false);
            assert.equal(activeConn.rollbackCount, 1);

            lockedMovRows = [{ id: 32, ingredient_id: 99, order_id: null, movement_type: 'PURCHASE', quantity_change: 500 }];
            await assert.rejects(() => inventoryModel.deleteStockMovementById(32), (err) => err.statusCode === 409);

            lockedMovRows = [{ id: 32, ingredient_id: 7, order_id: 100, movement_type: 'SALE', quantity_change: -18 }];
            await assert.rejects(() => inventoryModel.deleteStockMovementById(32), (err) => err.statusCode === 409);

            // 4. FK error variants -> 409; non-FK rethrown; beginTransaction & rollback error safety
            lockedMovRows = [{ id: 32, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE', quantity_change: 500 }];
            for (const fkErr of fkErrorVariants()) {
                delErr = fkErr;
                await assert.rejects(() => inventoryModel.deleteStockMovementById(32), (err) => err.statusCode === 409);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            delErr = deadlockError();
            await assert.rejects(() => inventoryModel.deleteStockMovementById(32), (err) => err.code === 'ER_LOCK_DEADLOCK');

            delErr = null;
            connFactory = () => createSqlMockConn(makeHandler(), { beginTransactionError: new Error('SM_BEGIN_ERR') });
            await assert.rejects(() => inventoryModel.deleteStockMovementById(32), /SM_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            lockedMovRows = [{ id: 32, ingredient_id: 7, order_id: 100, movement_type: 'SALE', quantity_change: -18 }];
            connFactory = () => createSqlMockConn(makeHandler(), { rollbackError: new Error('SM_RB_ERR') });
            await assert.rejects(() => inventoryModel.deleteStockMovementById(32), (err) => err.statusCode === 409);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });
    });

    describe('Orders & Shifts: global lock order, cross-shift cash sync & FK-safe leaf-to-parent deletion', () => {
        it('orderModel.deleteOrderById locks orders->shifts(ASC)->ingredients(ASC)->stock_movements, deletes leaf-to-parent, syncs cross-shift CLOSED shifts atomically, and handles all edge/error paths', async (t) => {
            forbidPoolQuery(t);
            let orderMeta = { id: 100, shift_id: 2, status: 'PAID', discount_code_id: 9 };
            let paymentShifts = [{ shift_id: 1 }];
            let refundShifts = [{ shift_id: 2 }];
            let lockedShifts = [{ id: 1, status: 'CLOSED' }, { id: 2, status: 'OPEN' }];
            let stockIngredientRows = [{ ingredient_id: 2 }, { ingredient_id: 5 }];
            let movementRows = [{ ingredient_id: 2, quantity_change: -18 }, { ingredient_id: 5, quantity_change: -200 }];
            let delErr = null;
            let activeConn = null;
            const syncedShifts = [];

            t.mock.method(shiftModel, 'syncClosedShiftExpectedCash', async (sId, conn) => {
                assert.equal(conn, activeConn, 'syncClosedShiftExpectedCash must run inside deleteOrderById transaction');
                syncedShifts.push(sId);
                activeConn.executed.push({ sql: `SYNC_CLOSED_SHIFT:${sId}`, params: [] });
                return true;
            });

            const makeHandler = () => (sql, params) => {
                if (/^SELECT id, shift_id, status, discount_code_id FROM orders WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(sql)) {
                    return [orderMeta ? [orderMeta] : []];
                }
                if (/^SELECT DISTINCT shift_id FROM payments WHERE order_id = \?$/i.test(sql)) return [paymentShifts];
                if (/^SELECT DISTINCT shift_id FROM refunds WHERE order_id = \?$/i.test(sql)) return [refundShifts];
                if (/^SELECT id, status FROM shifts WHERE id IN \(\?\) ORDER BY id ASC FOR UPDATE$/i.test(sql)) {
                    assert.deepEqual(params[0], [1, 2], 'Affected shifts must be locked in ASC order');
                    return [lockedShifts];
                }
                if (/^SELECT DISTINCT ingredient_id FROM stock_movements WHERE order_id = \? ORDER BY ingredient_id ASC$/i.test(sql)) return [stockIngredientRows];
                if (/^SELECT ingredient_id, CAST\(quantity_change AS DOUBLE\) AS quantity_change FROM stock_movements WHERE order_id = \? ORDER BY id ASC FOR UPDATE$/i.test(sql)) {
                    return [movementRows];
                }
                if (/^DELETE FROM orders WHERE id = \?$/i.test(sql)) {
                    if (delErr) throw delErr;
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 1 }];
            };
            let connFactory = () => createSqlMockConn(makeHandler());
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. PAID cross-shift order -> strict global lock order + leaf-to-parent delete + stock/discount reversal + atomic sync for CLOSED shift 1 only
            assert.equal(await orderModel.deleteOrderById(100), true);
            assert.deepEqual(syncedShifts, [1]);
            const sqls = activeConn.executed.map((e) => e.sql);
            assert.equal(sqls.some((s) => /FOREIGN_KEY_CHECKS/i.test(s)), false);
            assertOrdered(sqls, [
                'BEGIN',
                /^SELECT id, shift_id, status, discount_code_id FROM orders WHERE id = \? LIMIT 1 FOR UPDATE$/i,
                /^SELECT id, status FROM shifts WHERE id IN \(\?\) ORDER BY id ASC FOR UPDATE$/i,
                /^SELECT id FROM ingredients WHERE id IN \(\?\) ORDER BY id ASC FOR UPDATE$/i,
                /^SELECT ingredient_id, CAST\(quantity_change AS DOUBLE\) AS quantity_change FROM stock_movements WHERE order_id = \? ORDER BY id ASC FOR UPDATE$/i,
                /UPDATE ingredients SET current_stock = GREATEST\(0, current_stock - \?\) WHERE id = \?/i,
                /^DELETE child FROM stock_movements child JOIN stock_movements parent/i,
                /^DELETE FROM stock_movements WHERE order_id = \?$/i,
                /^DELETE FROM refunds WHERE order_id = \?$/i,
                /^DELETE FROM payments WHERE order_id = \?$/i,
                /^DELETE oia FROM order_item_addons oia/i,
                /^DELETE FROM order_items WHERE order_id = \?$/i,
                /^DELETE FROM orders WHERE id = \?$/i,
                /^UPDATE discount_codes SET used_count/i,
                'SYNC_CLOSED_SHIFT:1',
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 2. CANCELLED order with no stock movements -> skips ingredients lock/update & skips discount_codes decrement
            syncedShifts.length = 0;
            orderMeta = { id: 101, shift_id: 2, status: 'CANCELLED', discount_code_id: 9 };
            paymentShifts = [{ shift_id: 1 }];
            refundShifts = [];
            stockIngredientRows = [];
            movementRows = [];
            assert.equal(await orderModel.deleteOrderById(101), true);
            assert.equal(activeConn.executed.some((e) => /FROM ingredients/i.test(e.sql)), false);
            assert.equal(activeConn.executed.some((e) => /UPDATE discount_codes/i.test(e.sql)), false);

            // 3. Missing order -> false & rollback
            orderMeta = null;
            assert.equal(await orderModel.deleteOrderById(999), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 4. FK error variants -> 409; non-FK rethrown; beginTransaction & rollback error safety
            orderMeta = { id: 100, shift_id: 2, status: 'PAID', discount_code_id: null };
            for (const fkErr of fkErrorVariants()) {
                delErr = fkErr;
                await assert.rejects(() => orderModel.deleteOrderById(100), (err) => err.statusCode === 409);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            delErr = deadlockError();
            await assert.rejects(() => orderModel.deleteOrderById(100), (err) => err.code === 'ER_LOCK_DEADLOCK');

            delErr = null;
            connFactory = () => createSqlMockConn(makeHandler(), { beginTransactionError: new Error('ORD_BEGIN_ERR') });
            await assert.rejects(() => orderModel.deleteOrderById(100), /ORD_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            delErr = fkErrorVariants()[0];
            connFactory = () => createSqlMockConn(makeHandler(), { rollbackError: new Error('ORD_RB_ERR') });
            await assert.rejects(() => orderModel.deleteOrderById(100), (err) => err.statusCode === 409);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });

        it('orderService.deleteOrder delegates atomic shift sync to orderModel.deleteOrderById without post-commit autocommit sync calls', async (t) => {
            forbidPoolQuery(t);
            t.mock.method(orderModel, 'findOrderById', async () => ({ id: 100, shift_id: 1, receipt_no: 'RCP-1', status: 'PAID', total: 5 }));
            const delMock = t.mock.method(orderModel, 'deleteOrderById', async () => true);
            const syncMock = t.mock.method(shiftModel, 'syncClosedShiftExpectedCash', async () => true);
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            assert.equal(await orderService.deleteOrder({ orderId: 100, user: { id: 1, role: 'OWNER' }, ipAddress: '127.0.0.1' }), true);
            assert.equal(delMock.mock.callCount(), 1);
            assert.equal(syncMock.mock.callCount(), 0);
        });

        it('shiftModel.deleteShiftById acquires GET_LOCK -> orders(ASC) -> shifts, blocks all 4 cross-shift directions (409), deletes leaf-to-parent, and handles empty/missing/error paths', async (t) => {
            forbidPoolQuery(t);
            let orderRows = [{ id: 100 }];
            let shiftRows = [{ id: 2, status: 'CLOSED' }];
            let crossCounts = { pIn: 0, rIn: 0, pOut: 0, rOut: 0 };
            let stockIngredientRows = [{ ingredient_id: 2 }];
            let movementRows = [{ ingredient_id: 2, quantity_change: -18 }];
            let discountRows = [{ discount_code_id: 9, used_in_shift: 1 }];
            let delErr = null;
            let activeConn = null;

            const makeHandler = () => (sql) => {
                if (/^SELECT id FROM orders WHERE shift_id = \? ORDER BY id ASC FOR UPDATE$/i.test(sql)) return [orderRows];
                if (/^SELECT id, status FROM shifts WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(sql)) return [shiftRows];
                if (/FROM payments p JOIN orders o ON o\.id = p\.order_id WHERE p\.shift_id = \? AND o\.shift_id <> \?/i.test(sql)) return [[{ total: crossCounts.pIn }]];
                if (/FROM refunds r JOIN orders o ON o\.id = r\.order_id WHERE r\.shift_id = \? AND o\.shift_id <> \?/i.test(sql)) return [[{ total: crossCounts.rIn }]];
                if (/FROM payments p JOIN orders o ON o\.id = p\.order_id WHERE o\.shift_id = \? AND p\.shift_id <> \?/i.test(sql)) return [[{ total: crossCounts.pOut }]];
                if (/FROM refunds r JOIN orders o ON o\.id = r\.order_id WHERE o\.shift_id = \? AND r\.shift_id <> \?/i.test(sql)) return [[{ total: crossCounts.rOut }]];
                if (/^SELECT DISTINCT ingredient_id FROM stock_movements WHERE order_id IN \(\?\) ORDER BY ingredient_id ASC$/i.test(sql)) return [stockIngredientRows];
                if (/^SELECT ingredient_id, CAST\(quantity_change AS DOUBLE\) AS quantity_change FROM stock_movements WHERE order_id IN \(\?\) ORDER BY id ASC FOR UPDATE$/i.test(sql)) return [movementRows];
                if (/SELECT discount_code_id, COUNT\(\*\) AS used_in_shift/i.test(sql)) return [discountRows];
                if (/^DELETE FROM shifts WHERE id = \?$/i.test(sql)) {
                    if (delErr) throw delErr;
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 1 }];
            };
            let connFactory = () => createSqlMockConn(makeHandler());
            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. All 4 cross-shift directions reject 409, rollback, release GET_LOCK & connection, zero DELETEs
            for (const key of ['pIn', 'rIn', 'pOut', 'rOut']) {
                crossCounts = { pIn: 0, rIn: 0, pOut: 0, rOut: 0, [key]: 1 };
                await assert.rejects(() => shiftModel.deleteShiftById(2), (err) => err.statusCode === 409 && /cross-shift/i.test(err.message));
                const errSqls = activeConn.executed.map((e) => e.sql);
                assert.equal(errSqls.some((s) => /^DELETE\b/i.test(s)), false);
                assertOrdered(errSqls, ['BEGIN', /GET_LOCK/, 'ROLLBACK', /RELEASE_LOCK/]);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }

            // 2. Self-contained shift -> strict global lock order & leaf-to-parent deletes & RELEASE_LOCK after COMMIT
            crossCounts = { pIn: 0, rIn: 0, pOut: 0, rOut: 0 };
            assert.equal(await shiftModel.deleteShiftById(2), true);
            const sqls = activeConn.executed.map((e) => e.sql);
            assert.equal(sqls.some((s) => /FOREIGN_KEY_CHECKS/i.test(s)), false);
            assertOrdered(sqls, [
                'BEGIN',
                /SELECT GET_LOCK\('coffee_pos_order_seq', 5\)/i,
                /^SELECT id FROM orders WHERE shift_id = \? ORDER BY id ASC FOR UPDATE$/i,
                /^SELECT id, status FROM shifts WHERE id = \? LIMIT 1 FOR UPDATE$/i,
                /^SELECT id FROM ingredients WHERE id IN \(\?\) ORDER BY id ASC FOR UPDATE$/i,
                /^SELECT ingredient_id, CAST\(quantity_change AS DOUBLE\) AS quantity_change FROM stock_movements WHERE order_id IN \(\?\) ORDER BY id ASC FOR UPDATE$/i,
                /UPDATE ingredients SET current_stock/i,
                /^DELETE child FROM stock_movements child JOIN stock_movements parent/i,
                /^DELETE FROM stock_movements WHERE order_id IN \(\?\)$/i,
                /^DELETE FROM refunds WHERE order_id IN \(\?\)$/i,
                /^DELETE FROM payments WHERE order_id IN \(\?\)$/i,
                /^DELETE oia FROM order_item_addons oia/i,
                /^DELETE FROM order_items WHERE order_id IN \(\?\)$/i,
                /^UPDATE discount_codes SET used_count/i,
                /^DELETE FROM orders WHERE shift_id = \?$/i,
                /^DELETE FROM expenses WHERE shift_id = \?$/i,
                /^DELETE FROM shifts WHERE id = \?$/i,
                'COMMIT',
                /SELECT RELEASE_LOCK\('coffee_pos_order_seq'\)/i
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 3. Empty shift (orderRows = []) skips order-child IN (?) deletes, still deletes expenses & shifts
            orderRows = [];
            assert.equal(await shiftModel.deleteShiftById(2), true);
            assert.equal(activeConn.executed.some((e) => /IN \(\?\)/i.test(e.sql)), false);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /GET_LOCK/,
                /^DELETE FROM expenses WHERE shift_id = \?$/i,
                /^DELETE FROM shifts WHERE id = \?$/i,
                'COMMIT',
                /RELEASE_LOCK/
            ]);

            // 4. Missing shift -> false, rollback, RELEASE_LOCK
            shiftRows = [];
            assert.equal(await shiftModel.deleteShiftById(999), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);
            assert.ok(activeConn.executed.some((e) => /RELEASE_LOCK/i.test(e.sql)));

            // 5. GET_LOCK contention (acquired=0) -> 409, NO RELEASE_LOCK
            shiftRows = [{ id: 2, status: 'CLOSED' }];
            connFactory = () => createSqlMockConn(makeHandler(), { seqLockAcquired: 0 });
            await assert.rejects(() => shiftModel.deleteShiftById(2), (err) => err.statusCode === 409);
            assert.equal(activeConn.executed.some((e) => /RELEASE_LOCK/i.test(e.sql)), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 6. FK error variants -> 409; non-FK rethrown; beginTransaction & rollback error safety
            connFactory = () => createSqlMockConn(makeHandler());
            for (const fkErr of fkErrorVariants()) {
                delErr = fkErr;
                await assert.rejects(() => shiftModel.deleteShiftById(2), (err) => err.statusCode === 409);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            delErr = deadlockError();
            await assert.rejects(() => shiftModel.deleteShiftById(2), (err) => err.code === 'ER_LOCK_DEADLOCK');

            delErr = null;
            connFactory = () => createSqlMockConn(makeHandler(), { beginTransactionError: new Error('SHF_BEGIN_ERR') });
            await assert.rejects(() => shiftModel.deleteShiftById(2), /SHF_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            delErr = fkErrorVariants()[0];
            connFactory = () => createSqlMockConn(makeHandler(), { rollbackError: new Error('SHF_RB_ERR') });
            await assert.rejects(() => shiftModel.deleteShiftById(2), (err) => err.statusCode === 409);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });
    });

    describe('Settings clearSystemData: global-order pre-locking, topological DELETEs & all target subsets', () => {
        it('executes ALL with strict global pre-locking -> leaf-to-parent DELETEs -> COMMIT -> RELEASE_LOCK (zero TRUNCATE / FOREIGN_KEY_CHECKS)', async (t) => {
            forbidPoolQuery(t);
            let activeConn = null;
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql) => {
                    if (/SELECT image FROM products/i.test(sql)) return [[{ image: '/uploads/products/a.png' }]];
                    return [[]];
                });
                return activeConn;
            });

            const res = await settingModel.clearSystemData(['ALL']);
            assert.deepEqual(res.removedProductImages, ['/uploads/products/a.png']);
            assert.ok(res.clearedTables.includes('orders'));
            assert.ok(res.clearedTables.includes('categories'));
            assert.ok(res.clearedTables.includes('audit_logs'));

            const sqls = activeConn.executed.map((e) => e.sql);
            assert.equal(sqls.some((s) => /FOREIGN_KEY_CHECKS|\bTRUNCATE\b/i.test(s)), false);
            assert.equal(sqls.filter((s) => s === 'DELETE FROM stock_movements').length, 1, 'stock_movements must not be deleted twice');
            assert.equal(sqls.filter((s) => s === 'DELETE FROM recipes').length, 1, 'recipes must not be deleted twice');

            assertOrdered(sqls, [
                'BEGIN',
                /SELECT GET_LOCK\('coffee_pos_order_seq', 5\)/i,
                'SELECT id FROM orders ORDER BY id ASC FOR UPDATE',
                'SELECT id FROM shifts ORDER BY id ASC FOR UPDATE',
                'SELECT id FROM discount_codes ORDER BY id ASC FOR UPDATE',
                'SELECT id FROM ingredients ORDER BY id ASC FOR UPDATE',
                'SELECT id FROM expenses ORDER BY id ASC FOR UPDATE',
                'DELETE FROM stock_movements WHERE source_movement_id IS NOT NULL',
                'DELETE FROM stock_movements',
                'DELETE FROM refunds',
                'DELETE FROM payments',
                'DELETE FROM order_item_addons',
                'DELETE FROM order_items',
                'DELETE FROM orders',
                'DELETE FROM discount_codes',
                'DELETE FROM expenses',
                'DELETE FROM shifts',
                'DELETE FROM recipes',
                'DELETE FROM ingredients',
                'DELETE FROM product_variants',
                'DELETE FROM products',
                'DELETE FROM categories',
                'DELETE FROM audit_logs',
                'COMMIT',
                /SELECT RELEASE_LOCK\('coffee_pos_order_seq'\)/i
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);
        });

        it('covers every subset target (ORDERS, SHIFTS, EXPENSES, DISCOUNT_CODES, INVENTORY, STOCK_MOVEMENTS, RECIPES, PRODUCTS, CATEGORIES) + closed-shift resync + product/category guards', async (t) => {
            forbidPoolQuery(t);
            let openOrderCount = 0;
            let orderItemRefCount = 0;
            let closedShiftRows = [{ id: 11 }];
            let activeConn = null;
            const syncedShifts = [];

            t.mock.method(shiftModel, 'syncClosedShiftExpectedCash', async (sId, conn) => {
                assert.equal(conn, activeConn);
                syncedShifts.push(sId);
                return true;
            });
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql) => {
                    if (/FROM orders WHERE status = 'OPEN'/i.test(sql)) return [[{ total: openOrderCount }]];
                    if (/FROM order_items/i.test(sql) && /order_item_addons/i.test(sql)) return [[{ total: orderItemRefCount }]];
                    if (/SELECT image FROM products/i.test(sql)) return [[{ image: '/uploads/products/c.png' }]];
                    if (/SELECT id FROM shifts WHERE status = 'CLOSED' ORDER BY id ASC/i.test(sql)) return [closedShiftRows];
                    return [[]];
                });
                return activeConn;
            });

            // 1. PRODUCTS & CATEGORIES standalone guards: open orders -> 400; historical order_items -> 409
            openOrderCount = 1;
            for (const target of ['PRODUCTS', 'CATEGORIES']) {
                await assert.rejects(() => settingModel.clearSystemData([target]), (err) => err.statusCode === 400 && /open\/unpaid/i.test(err.message));
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }

            openOrderCount = 0;
            orderItemRefCount = 2;
            for (const target of ['PRODUCTS', 'CATEGORIES']) {
                await assert.rejects(() => settingModel.clearSystemData([target]), (err) => err.statusCode === 409 && /referential integrity/i.test(err.message));
                assert.equal(activeConn.executed.some((e) => /^DELETE\b/i.test(e.sql)), false);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }

            // 2. Guard exclusions: ['PRODUCTS', 'ORDERS'], ['PRODUCTS', 'SHIFTS'], and ['ALL'] succeed even with openOrderCount/orderItemRefCount > 0
            openOrderCount = 2;
            orderItemRefCount = 5;
            for (const combo of [['PRODUCTS', 'ORDERS'], ['PRODUCTS', 'SHIFTS'], ['ALL']]) {
                const res = await settingModel.clearSystemData(combo);
                assert.ok(res.clearedTables.includes('products'));
                assert.equal(activeConn.commitCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }

            // 3. Clean ['PRODUCTS'] (0 refs) deletes recipes -> product_variants -> products (NOT categories) and returns images
            openOrderCount = 0;
            orderItemRefCount = 0;
            const prodOnly = await settingModel.clearSystemData(['PRODUCTS']);
            assert.deepEqual(prodOnly.removedProductImages, ['/uploads/products/c.png']);
            assert.equal(prodOnly.clearedTables.includes('categories'), false);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'DELETE FROM recipes',
                'DELETE FROM product_variants',
                'DELETE FROM products',
                'COMMIT'
            ]);

            // 4. Clean ['CATEGORIES'] (0 refs) deletes recipes -> product_variants -> products -> categories
            const catOnly = await settingModel.clearSystemData(['CATEGORIES']);
            assert.ok(catOnly.clearedTables.includes('categories'));
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'DELETE FROM recipes',
                'DELETE FROM product_variants',
                'DELETE FROM products',
                'DELETE FROM categories',
                'COMMIT'
            ]);

            // 5. ['ORDERS'] clears order stock_movements before orders, resets discount_codes.used_count, and syncs CLOSED shifts
            syncedShifts.length = 0;
            await settingModel.clearSystemData(['ORDERS']);
            assert.deepEqual(syncedShifts, [11]);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'DELETE FROM stock_movements WHERE order_id IS NOT NULL AND source_movement_id IS NOT NULL',
                'DELETE FROM stock_movements WHERE order_id IS NOT NULL',
                'DELETE FROM refunds',
                'DELETE FROM payments',
                'DELETE FROM order_item_addons',
                'DELETE FROM order_items',
                'DELETE FROM orders',
                'UPDATE discount_codes SET used_count = 0',
                'COMMIT'
            ]);

            // 6. ['ORDERS', 'DISCOUNT_CODES'] skips UPDATE discount_codes SET used_count = 0; ['ORDERS', 'STOCK_MOVEMENTS'] deduplicates stock_movements
            await settingModel.clearSystemData(['ORDERS', 'DISCOUNT_CODES']);
            assert.equal(activeConn.executed.some((e) => /UPDATE discount_codes SET used_count = 0/i.test(e.sql)), false);
            assert.ok(activeConn.executed.some((e) => e.sql === 'DELETE FROM discount_codes'));

            await settingModel.clearSystemData(['ORDERS', 'STOCK_MOVEMENTS']);
            assert.equal(activeConn.executed.filter((e) => e.sql === 'DELETE FROM stock_movements').length, 1);

            // 7. ['SHIFTS'] clears orders + expenses + shifts and skips closed-shift resync
            syncedShifts.length = 0;
            const shiftsRes = await settingModel.clearSystemData(['SHIFTS']);
            assert.deepEqual(syncedShifts, []);
            assert.ok(shiftsRes.clearedTables.includes('shifts'));
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'DELETE FROM orders',
                'DELETE FROM expenses',
                'DELETE FROM shifts',
                'COMMIT'
            ]);

            // 8. ['EXPENSES'] deletes expenses and resyncs remaining CLOSED shifts
            syncedShifts.length = 0;
            await settingModel.clearSystemData(['EXPENSES']);
            assert.deepEqual(syncedShifts, [11]);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'SELECT id FROM shifts ORDER BY id ASC FOR UPDATE',
                'SELECT id FROM expenses ORDER BY id ASC FOR UPDATE',
                'DELETE FROM expenses',
                'COMMIT'
            ]);

            // 9. ['DISCOUNT_CODES'], ['INVENTORY'], ['STOCK_MOVEMENTS'], ['RECIPES']
            await settingModel.clearSystemData(['DISCOUNT_CODES']);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'UPDATE orders SET discount_code_id = NULL WHERE discount_code_id IS NOT NULL',
                'DELETE FROM discount_codes',
                'COMMIT'
            ]);

            await settingModel.clearSystemData(['INVENTORY']);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'SELECT id FROM ingredients ORDER BY id ASC FOR UPDATE',
                'DELETE FROM stock_movements WHERE source_movement_id IS NOT NULL',
                'DELETE FROM stock_movements',
                'DELETE FROM recipes',
                'DELETE FROM ingredients',
                'COMMIT'
            ]);

            await settingModel.clearSystemData(['STOCK_MOVEMENTS']);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                'SELECT id FROM ingredients ORDER BY id ASC FOR UPDATE',
                'DELETE FROM stock_movements WHERE source_movement_id IS NOT NULL',
                'DELETE FROM stock_movements',
                'COMMIT'
            ]);

            const recRes = await settingModel.clearSystemData(['RECIPES']);
            assert.deepEqual(recRes.clearedTables, ['recipes']);
            assertOrdered(activeConn.executed.map((e) => e.sql), ['BEGIN', 'DELETE FROM recipes', 'COMMIT']);
        });

        it('clearSystemData handles GET_LOCK contention (409), FK error variants (409), non-FK rethrow, and beginTransaction/rollback error safety', async (t) => {
            forbidPoolQuery(t);
            let queryErr = null;
            let activeConn = null;
            let connFactory = () =>
                createSqlMockConn((sql) => {
                    if (/^DELETE FROM audit_logs$/i.test(sql) && queryErr) throw queryErr;
                    return [[]];
                });

            const consoleErrMock = t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });

            // 1. GET_LOCK contention -> 409, NO RELEASE_LOCK
            connFactory = () => createSqlMockConn(() => [[]], { seqLockAcquired: 0 });
            await assert.rejects(() => settingModel.clearSystemData(['ORDERS']), (err) => err.statusCode === 409);
            assert.equal(activeConn.executed.some((e) => /RELEASE_LOCK/i.test(e.sql)), false);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 2. FK error variants -> 409; non-FK error rethrown raw
            connFactory = () =>
                createSqlMockConn((sql) => {
                    if (/^DELETE FROM audit_logs$/i.test(sql) && queryErr) throw queryErr;
                    return [[]];
                });
            for (const fkErr of fkErrorVariants()) {
                queryErr = fkErr;
                await assert.rejects(() => settingModel.clearSystemData(['AUDIT_LOGS']), (err) => err.statusCode === 409);
                assert.equal(activeConn.rollbackCount, 1);
                assert.equal(activeConn.releaseCount, 1);
            }
            queryErr = deadlockError();
            await assert.rejects(() => settingModel.clearSystemData(['AUDIT_LOGS']), (err) => err.code === 'ER_LOCK_DEADLOCK');
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 3. beginTransaction & rollback error safety
            queryErr = null;
            connFactory = () => createSqlMockConn(() => [[]], { beginTransactionError: new Error('CLR_BEGIN_ERR') });
            await assert.rejects(() => settingModel.clearSystemData(['AUDIT_LOGS']), /CLR_BEGIN_ERR/);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseCount, 1);

            queryErr = fkErrorVariants()[0];
            connFactory = () =>
                createSqlMockConn(
                    (sql) => {
                        if (/^DELETE FROM audit_logs$/i.test(sql)) throw queryErr;
                        return [[]];
                    },
                    { rollbackError: new Error('CLR_RB_ERR') }
                );
            await assert.rejects(() => settingModel.clearSystemData(['AUDIT_LOGS']), (err) => err.statusCode === 409);
            assert.equal(activeConn.releaseCount, 1);
            assert.equal(consoleErrMock.mock.callCount(), 1);
        });
    });
});
