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
process.env.JWT_SECRET = 'test-only-c4-jwt-secret-placeholder';
process.env.NODE_ENV = 'test';

const { connection: pool } = require('../src/config/db.config');
const inventoryModel = require('../src/modules/inventory/inventory.model');
const inventoryService = require('../src/modules/inventory/inventory.service');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
});

const createSqlMockConn = (queryHandler, { beginError = null, rollbackError = null } = {}) => {
    const executed = [];
    let commitCount = 0;
    let rollbackCount = 0;
    let releaseCount = 0;

    return {
        executed,
        get commitCount() { return commitCount; },
        get rollbackCount() { return rollbackCount; },
        get releaseCount() { return releaseCount; },
        async beginTransaction() {
            executed.push({ sql: 'BEGIN', params: [] });
            if (beginError) throw beginError;
        },
        async query(sql, params = []) {
            const normalized = String(sql).replace(/\s+/g, ' ').trim();
            executed.push({ sql: normalized, params });
            return queryHandler(normalized, params);
        },
        async commit() {
            commitCount += 1;
            executed.push({ sql: 'COMMIT', params: [] });
        },
        async rollback() {
            rollbackCount += 1;
            executed.push({ sql: 'ROLLBACK', params: [] });
            if (rollbackError) throw rollbackError;
        },
        release() {
            releaseCount += 1;
        }
    };
};

describe('Critical Finding C4: Prevent Phantom Inventory on Stock Movement Deletion (No GREATEST(0, ...))', () => {
    it('inventory.model.js never uses GREATEST(0, ...) when reversing stock in deleteStockMovementById', () => {
        const src = fs.readFileSync(
            path.join(__dirname, '../src/modules/inventory/inventory.model.js'),
            'utf8'
        );
        assert.equal(
            /SET\s+current_stock\s*=\s*GREATEST\s*\(/i.test(src),
            false,
            'inventory.model.js must not clamp stock with GREATEST(0, ...) on movement reversal'
        );
    });

    it('rejects deleting a PURCHASE (+1000g) when current_stock is 200g (would become -800g) with 409 Conflict, rolls back, and executes zero UPDATE/DELETE', async (t) => {
        let activeConn = null;
        t.mock.method(pool, 'query', async () => [[{ id: 50, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE' }]]);
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = createSqlMockConn((sql) => {
                if (/FROM ingredients WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) {
                    return [[{ id: 7, name: 'Coffee Beans', unit: 'G', current_stock: '200.0000' }]];
                }
                if (/FROM stock_movements WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) {
                    return [[{ id: 50, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE', quantity_change: '1000.0000' }]];
                }
                return [{ affectedRows: 1 }];
            });
            return activeConn;
        });

        await assert.rejects(
            () => inventoryModel.deleteStockMovementById(50),
            (err) => err.statusCode === 409 && /negative|insufficient|ADJUSTMENT/i.test(err.message)
        );
        assert.equal(activeConn.rollbackCount, 1);
        assert.equal(activeConn.commitCount, 0);
        assert.equal(activeConn.releaseCount, 1);
        assert.equal(activeConn.executed.some((e) => /^UPDATE ingredients/i.test(e.sql)), false);
        assert.equal(activeConn.executed.some((e) => /^DELETE FROM stock_movements/i.test(e.sql)), false);
    });

    it('enforces exact 4-decimal DECIMAL(14,4) boundaries: rejects 0.0001 deficit, allows exact 0.0000 remainder without float drift, and reverses WASTE (+stock) cleanly', async (t) => {
        let ingRow = { id: 7, name: 'Syrup', unit: 'ML', current_stock: '99.9999' };
        let movRow = { id: 51, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT', quantity_change: '100.0000' };
        let updateAffected = 1;
        let activeConn = null;

        t.mock.method(pool, 'query', async () => [[{ id: movRow.id, ingredient_id: 7, order_id: null, movement_type: movRow.movement_type }]]);
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = createSqlMockConn((sql) => {
                if (/FROM ingredients WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [[ingRow]];
                if (/FROM stock_movements WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [[movRow]];
                if (/^UPDATE ingredients/i.test(sql)) return [{ affectedRows: updateAffected }];
                if (/^DELETE FROM stock_movements/i.test(sql)) return [{ affectedRows: 1 }];
                return [[]];
            });
            return activeConn;
        });

        // 1. 0.0001 deficit -> 409 Conflict
        await assert.rejects(() => inventoryModel.deleteStockMovementById(51), (e) => e.statusCode === 409);
        assert.equal(activeConn.rollbackCount, 1);

        // 2. Exact zero boundary (0.3000 - 0.3000 = 0.0000) -> succeeds with conditional SQL DECIMAL CAST guard (no GREATEST)
        ingRow = { id: 7, name: 'Syrup', unit: 'ML', current_stock: '0.3000' };
        movRow = { id: 52, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE', quantity_change: '0.3000' };
        assert.equal(await inventoryModel.deleteStockMovementById(52), true);
        const updateQuery = activeConn.executed.find((e) => /^UPDATE ingredients/i.test(e.sql));
        assert.ok(updateQuery, 'Expected UPDATE ingredients');
        assert.match(updateQuery.sql, /SET current_stock = current_stock - CAST\(\? AS DECIMAL\(14,4\)\) WHERE id = \? AND current_stock >= CAST\(\? AS DECIMAL\(14,4\)\)/i);
        assert.deepEqual(updateQuery.params, ['0.3000', 7, '0.3000']);
        assert.equal(activeConn.commitCount, 1);

        // 3. Defense-in-depth: conditional SQL UPDATE affectedRows === 0 -> 409 Conflict & rollback (movement NOT deleted)
        updateAffected = 0;
        await assert.rejects(() => inventoryModel.deleteStockMovementById(52), (e) => e.statusCode === 409);
        assert.equal(activeConn.rollbackCount, 1);
        assert.equal(activeConn.executed.some((e) => /^DELETE FROM stock_movements/i.test(e.sql)), false);

        // 4. Reversing negative movement (WASTE -50.2500 from current_stock 0.0000 -> +50.2500) -> succeeds
        updateAffected = 1;
        ingRow = { id: 7, name: 'Syrup', unit: 'ML', current_stock: '0.0000' };
        movRow = { id: 53, ingredient_id: 7, order_id: null, movement_type: 'WASTE', quantity_change: '-50.2500' };
        assert.equal(await inventoryModel.deleteStockMovementById(53), true);
        const wasteUpdate = activeConn.executed.find((e) => /^UPDATE ingredients/i.test(e.sql));
        assert.match(wasteUpdate.sql, /SET current_stock = current_stock - CAST\(\? AS DECIMAL\(14,4\)\) WHERE id = \?$/i);
        assert.deepEqual(wasteUpdate.params, ['-50.2500', 7]);
        assert.equal(activeConn.commitCount, 1);

        // 5. Exact MAX DECIMAL(14,4) boundary: 9999999999.9998 + 0.0001 succeeds; 9999999999.9999 + 0.0001 rejects 409 with zero UPDATE/DELETE
        ingRow = { id: 7, name: 'Syrup', unit: 'ML', current_stock: '9999999999.9998' };
        movRow = { id: 54, ingredient_id: 7, order_id: null, movement_type: 'WASTE', quantity_change: '-0.0001' };
        assert.equal(await inventoryModel.deleteStockMovementById(54), true);
        assert.equal(activeConn.commitCount, 1);

        ingRow = { id: 7, name: 'Syrup', unit: 'ML', current_stock: '9999999999.9999' };
        movRow = { id: 55, ingredient_id: 7, order_id: null, movement_type: 'WASTE', quantity_change: '-0.0001' };
        await assert.rejects(() => inventoryModel.deleteStockMovementById(55), (e) => e.statusCode === 409);
        assert.equal(activeConn.rollbackCount, 1);
        assert.equal(activeConn.executed.some((e) => /^UPDATE ingredients/i.test(e.sql)), false);
        assert.equal(activeConn.executed.some((e) => /^DELETE FROM stock_movements/i.test(e.sql)), false);
    });

    it('handles missing locked ingredient (409), zero-change movement (skips UPDATE), and DELETE affectedRows=0 rollback (409)', async (t) => {
        let ingRows = [];
        let movRow = { id: 56, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT', quantity_change: '0.0000' };
        let deleteAffected = 1;
        let activeConn = null;

        t.mock.method(pool, 'query', async () => [[{ id: movRow.id, ingredient_id: 7, order_id: null, movement_type: movRow.movement_type }]]);
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = createSqlMockConn((sql) => {
                if (/FROM ingredients WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [ingRows];
                if (/FROM stock_movements WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [[movRow]];
                if (/^UPDATE ingredients/i.test(sql)) return [{ affectedRows: 1 }];
                if (/^DELETE FROM stock_movements/i.test(sql)) return [{ affectedRows: deleteAffected }];
                return [[]];
            });
            return activeConn;
        });

        // 1. Missing ingredient under lock -> 409, rollback, zero UPDATE/DELETE
        ingRows = [];
        await assert.rejects(() => inventoryModel.deleteStockMovementById(56), (e) => e.statusCode === 409);
        assert.equal(activeConn.rollbackCount, 1);
        assert.equal(activeConn.executed.some((e) => /^UPDATE|^DELETE/i.test(e.sql)), false);

        // 2. Zero quantity_change -> skips UPDATE ingredients, deletes movement cleanly
        ingRows = [{ id: 7, name: 'Milk', unit: 'ML', current_stock: '100.0000' }];
        assert.equal(await inventoryModel.deleteStockMovementById(56), true);
        assert.equal(activeConn.executed.some((e) => /^UPDATE ingredients/i.test(e.sql)), false);
        assert.equal(activeConn.commitCount, 1);

        // 3. DELETE affectedRows === 0 -> throws 409 & rolls back already-executed stock UPDATE
        movRow = { id: 57, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE', quantity_change: '10.0000' };
        deleteAffected = 0;
        await assert.rejects(() => inventoryModel.deleteStockMovementById(57), (e) => e.statusCode === 409);
        assert.equal(activeConn.rollbackCount, 1);
        assert.equal(activeConn.commitCount, 0);
    });

    it('inventoryService.deleteStockMovement throws 404 and skips audit log if concurrent delete already removed movement', async (t) => {
        t.mock.method(inventoryModel, 'findStockMovementById', async () => ({
            id: 60,
            ingredient_id: 7,
            ingredient_name: 'Milk',
            order_id: null,
            movement_type: 'PURCHASE',
            quantity_change: 100
        }));
        t.mock.method(inventoryModel, 'deleteStockMovementById', async () => false);
        const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

        await assert.rejects(
            () => inventoryService.deleteStockMovement({ id: 60, deleterId: 1, ipAddress: '127.0.0.1' }),
            (err) => err.statusCode === 404
        );
        assert.equal(auditMock.mock.callCount(), 0);
    });

    it('inventoryService.deleteStockMovement propagates C4 409 Conflict and skips audit log', async (t) => {
        const ApiError = require('../src/utils/api-error');
        t.mock.method(inventoryModel, 'findStockMovementById', async () => ({
            id: 61,
            ingredient_id: 7,
            ingredient_name: 'Coffee Beans',
            order_id: null,
            movement_type: 'PURCHASE',
            quantity_change: 1000
        }));
        t.mock.method(inventoryModel, 'deleteStockMovementById', async () => {
            throw ApiError.conflict('Cannot delete stock movement... negative stock (-800.0000 G)');
        });
        const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

        await assert.rejects(
            () => inventoryService.deleteStockMovement({ id: 61, deleterId: 1, ipAddress: '127.0.0.1' }),
            (err) => err.statusCode === 409 && /negative/i.test(err.message)
        );
        assert.equal(auditMock.mock.callCount(), 0);
    });

    it('rejects lossy/over-precision JS numbers and malformed decimals, normalizes -0/-0.0000, formats sub-unit negatives cleanly, and avoids double rollback', async (t) => {
        const consoleErrMock = t.mock.method(console, 'error', () => {});
        let activeConn = null;

        // 1. Lossy/over-precision numbers and malformed values must fail closed & roll back with zero writes
        for (const badVal of [1e-7, 0.00001, 0.00006, 1.23456, -0.00004, 1e20, 1e21, null, undefined, true, NaN, Infinity, '', 'abc', '1.23456']) {
            t.mock.method(pool, 'query', async () => [[{ id: 71, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT' }]]);
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql) => {
                    if (/^SELECT .* FROM ingredients/i.test(sql)) return [[{ id: 7, name: 'Syrup', unit: 'ML', current_stock: '100.0000' }]];
                    if (/^SELECT .* FROM stock_movements/i.test(sql)) return [[{ id: 71, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT', quantity_change: badVal }]];
                    return [{ affectedRows: 1 }];
                });
                return activeConn;
            });
            await assert.rejects(() => inventoryModel.deleteStockMovementById(71), /decimal/i);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.commitCount, 0);
            assert.equal(activeConn.executed.some((e) => /^(UPDATE|DELETE)/i.test(e.sql)), false);
        }

        // 2. -0 and '-0.0000' normalize cleanly to 0n (skip UPDATE ingredients)
        for (const zeroQty of ['-0.0000', -0]) {
            t.mock.method(pool, 'query', async () => [[{ id: 75, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT' }]]);
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql) => {
                    if (/^SELECT .* FROM ingredients/i.test(sql)) return [[{ id: 7, name: 'Sugar', unit: 'G', current_stock: '0.0000' }]];
                    if (/^SELECT .* FROM stock_movements/i.test(sql)) return [[{ id: 75, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT', quantity_change: zeroQty }]];
                    return [{ affectedRows: 1 }];
                });
                return activeConn;
            });
            assert.equal(await inventoryModel.deleteStockMovementById(75), true);
            assert.equal(activeConn.executed.some((e) => /^UPDATE ingredients/i.test(e.sql)), false);
            assert.equal(activeConn.commitCount, 1);
        }

        // 3. Negative movement UPDATE affectedRows === 0 gives accurate (non-"insufficient stock") 409 message
        t.mock.method(pool, 'query', async () => [[{ id: 74, ingredient_id: 7, order_id: null, movement_type: 'WASTE' }]]);
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = createSqlMockConn((sql) => {
                if (/^SELECT .* FROM ingredients/i.test(sql)) return [[{ id: 7, name: 'Syrup', unit: 'ML', current_stock: '10.0000' }]];
                if (/^SELECT .* FROM stock_movements/i.test(sql)) return [[{ id: 74, ingredient_id: 7, order_id: null, movement_type: 'WASTE', quantity_change: '-5.0000' }]];
                if (/^UPDATE ingredients/i.test(sql)) return [{ affectedRows: 0 }];
                return [{ affectedRows: 1 }];
            });
            return activeConn;
        });
        await assert.rejects(() => inventoryModel.deleteStockMovementById(74), (err) => err.statusCode === 409 && !/insufficient/i.test(err.message));

        // 4. Error formatting: sub-unit -0.0001, missing name/unit fallback, no "+-" on legacy negative stock
        t.mock.method(pool, 'query', async () => [[{ id: 76, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT' }]]);
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = createSqlMockConn((sql) => {
                if (/^SELECT .* FROM ingredients/i.test(sql)) return [[{ id: 7, name: '', unit: null, current_stock: '-50.0000' }]];
                if (/^SELECT .* FROM stock_movements/i.test(sql)) return [[{ id: 76, ingredient_id: 7, order_id: null, movement_type: 'ADJUSTMENT', quantity_change: '-10.0000' }]];
                return [{ affectedRows: 1 }];
            });
            return activeConn;
        });
        await assert.rejects(
            () => inventoryModel.deleteStockMovementById(76),
            (err) => err.statusCode === 409 && /'#7'/.test(err.message) && !/\+-/.test(err.message) && !/null/i.test(err.message)
        );

        // 5. Early movRows-missing rollback failure does not double-rollback
        t.mock.method(pool, 'query', async () => [[{ id: 79, ingredient_id: 7, order_id: null, movement_type: 'PURCHASE' }]]);
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = createSqlMockConn((sql) => {
                if (/^SELECT .* FROM ingredients/i.test(sql)) return [[{ id: 7, name: 'Beans', unit: 'G', current_stock: '10.0000' }]];
                if (/^SELECT .* FROM stock_movements/i.test(sql)) return [[]];
                return [{ affectedRows: 1 }];
            }, { rollbackError: new Error('EARLY_RB_ERR') });
            return activeConn;
        });
        await assert.rejects(() => inventoryModel.deleteStockMovementById(79), /EARLY_RB_ERR/);
        assert.equal(activeConn.rollbackCount, 1, 'Must not invoke rollback() twice when early rollback throws');
        assert.equal(activeConn.releaseCount, 1);
        void consoleErrMock;
    });
});
