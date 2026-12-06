const { connection: pool } = require('../../config/db.config');
const ApiError = require('../../utils/api-error');
const { isFkConstraintError } = require('../../utils/db-error.util');
const shiftModel = require('../shifts/shift.model');
const { VALID_CLEAR_TARGETS } = require('./setting.validation');

const VALID_CLEAR_TARGET_SET = new Set(VALID_CLEAR_TARGETS);

/**
 * Pure SQL: Fetch settings singleton row (id = 1)
 */
const findSettings = async (connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT 
            id, 
            shop_name, 
            address, 
            phone, 
            logo, 
            base_currency, 
            exchange_rate, 
            receipt_footer, 
            receipt_width, 
            updated_at 
         FROM settings 
         WHERE id = 1 
         LIMIT 1`
    );
    return rows[0] || null;
};

/**
 * Pure SQL: Insert default settings if id = 1 does not exist
 */
const insertDefaultSettings = async (connection = null) => {
    const db = connection || pool;
    const [result] = await db.query(
        `INSERT IGNORE INTO settings (id, shop_name, exchange_rate) 
         VALUES (1, 'Coffee Shop', 4100.000000)`
    );
    return result.affectedRows;
};

/**
 * Pure SQL: Update settings fields by id
 */
const updateSettingsById = async (id = 1, data = {}, connection = null) => {
    const allowedFields = [
        'shop_name',
        'address',
        'phone',
        'logo',
        'exchange_rate',
        'receipt_footer',
        'receipt_width'
    ];

    const fields = [];
    const params = [];

    for (const key of allowedFields) {
        if (data[key] !== undefined) {
            fields.push(`${key} = ?`);
            params.push(data[key]);
        }
    }

    if (fields.length === 0) {
        return 0;
    }

    params.push(id);
    const db = connection || pool;
    const sql = `UPDATE settings SET ${fields.join(', ')} WHERE id = ?`;
    const [result] = await db.query(sql, params);

    return result.affectedRows;
};

/**
 * Pure SQL: Clear selected data modules atomically in leaf-to-parent order with FK constraints enforced
 */
const clearSystemData = async (targets) => {
    if (!Array.isArray(targets) || targets.length === 0) {
        throw ApiError.badRequest('At least one valid target must be specified to clear system data');
    }

    const rawNormalized = targets.map((t) => (typeof t === 'string' ? t.trim().toUpperCase() : null));
    if (rawNormalized.some((t) => !t || !VALID_CLEAR_TARGET_SET.has(t))) {
        throw ApiError.badRequest('Invalid target specified for clearing system data');
    }

    const targetSet = new Set(rawNormalized);
    if (targetSet.has('ALL') && targetSet.size > 1) {
        throw ApiError.badRequest('"ALL" cannot be combined with other targets');
    }
    const isAll = targetSet.has('ALL');

    const connection = await pool.getConnection();
    let txStarted = false;
    let hasSeqLock = false;
    const clearedTables = [];
    let removedProductImages = [];

    try {
        await connection.beginTransaction();
        txStarted = true;

        // Pre-lock affected parent tables in strict global lock hierarchy:
        // GET_LOCK('coffee_pos_order_seq') -> orders (ASC) -> shifts (ASC) -> {discount_codes (ASC), ingredients (ASC), expenses (ASC)}
        const touchesOrders =
            isAll ||
            targetSet.has('ORDERS') ||
            targetSet.has('SHIFTS') ||
            targetSet.has('PRODUCTS') ||
            targetSet.has('CATEGORIES') ||
            targetSet.has('DISCOUNT_CODES');
        const touchesShifts =
            isAll ||
            targetSet.has('SHIFTS') ||
            targetSet.has('EXPENSES') ||
            targetSet.has('ORDERS');
        const touchesDiscountCodes =
            isAll ||
            targetSet.has('DISCOUNT_CODES') ||
            targetSet.has('ORDERS') ||
            targetSet.has('SHIFTS');
        const touchesIngredients =
            isAll ||
            targetSet.has('INVENTORY') ||
            targetSet.has('STOCK_MOVEMENTS') ||
            targetSet.has('ORDERS') ||
            targetSet.has('SHIFTS');
        const touchesExpenses =
            isAll ||
            targetSet.has('EXPENSES') ||
            targetSet.has('SHIFTS');

        if (touchesOrders) {
            const [lockRows] = await connection.query("SELECT GET_LOCK('coffee_pos_order_seq', 5) AS acquired");
            hasSeqLock = Number(lockRows[0]?.acquired) === 1;
            if (!hasSeqLock) {
                throw ApiError.conflict('Server is busy processing orders. Please try again.');
            }
            await connection.query('SELECT id FROM orders ORDER BY id ASC FOR UPDATE');
        }
        if (touchesShifts) {
            await connection.query('SELECT id FROM shifts ORDER BY id ASC FOR UPDATE');
        }
        if (touchesDiscountCodes) {
            await connection.query('SELECT id FROM discount_codes ORDER BY id ASC FOR UPDATE');
        }
        if (touchesIngredients) {
            await connection.query('SELECT id FROM ingredients ORDER BY id ASC FOR UPDATE');
        }
        if (touchesExpenses) {
            await connection.query('SELECT id FROM expenses ORDER BY id ASC FOR UPDATE');
        }

        // Prevent clearing products/categories when orders still reference product_variants (preserves FK referential integrity)
        if (
            (targetSet.has('PRODUCTS') || targetSet.has('CATEGORIES')) &&
            !isAll &&
            !targetSet.has('ORDERS') &&
            !targetSet.has('SHIFTS')
        ) {
            const [openOrderRows] = await connection.query(
                "SELECT COUNT(*) AS total FROM orders WHERE status = 'OPEN'"
            );
            if (Number(openOrderRows[0]?.total || 0) > 0) {
                throw ApiError.badRequest(
                    'Cannot clear products or categories while there are open/unpaid orders. Please complete, cancel, or clear orders first.'
                );
            }

            const [orderItemRefRows] = await connection.query(
                `SELECT
                    (SELECT COUNT(*) FROM order_items) +
                    (SELECT COUNT(*) FROM order_item_addons) AS total`
            );
            if (Number(orderItemRefRows[0]?.total || 0) > 0) {
                throw ApiError.conflict(
                    'Cannot clear products or categories while order history references product variants. Clear orders/shifts together (or use "ALL") to preserve referential integrity.'
                );
            }
        }

        // Collect product images before clearing products so files can be removed from disk after commit
        if (isAll || targetSet.has('PRODUCTS') || targetSet.has('CATEGORIES')) {
            const [imgRows] = await connection.query(
                `SELECT image FROM products WHERE image IS NOT NULL AND image != ''`
            );
            removedProductImages = imgRows.map((r) => r.image).filter(Boolean);
        }

        let stockMovementsCleared = false;

        // 1. Orders, Receipts, Payments, Refunds & Order-linked Stock Movements (strict leaf-to-parent order)
        if (isAll || targetSet.has('ORDERS') || targetSet.has('SHIFTS')) {
            if (isAll || targetSet.has('INVENTORY') || targetSet.has('STOCK_MOVEMENTS')) {
                await connection.query('DELETE FROM stock_movements WHERE source_movement_id IS NOT NULL');
                await connection.query('DELETE FROM stock_movements');
                clearedTables.push('stock_movements');
                stockMovementsCleared = true;
            } else {
                await connection.query(
                    'DELETE FROM stock_movements WHERE order_id IS NOT NULL AND source_movement_id IS NOT NULL'
                );
                await connection.query('DELETE FROM stock_movements WHERE order_id IS NOT NULL');
            }

            await connection.query('DELETE FROM refunds');
            await connection.query('DELETE FROM payments');
            await connection.query('DELETE FROM order_item_addons');
            await connection.query('DELETE FROM order_items');
            await connection.query('DELETE FROM orders');
            clearedTables.push('refunds', 'payments', 'order_item_addons', 'order_items', 'orders');

            // Reset discount_codes.used_count to 0 since all orders were cleared
            if (!isAll && !targetSet.has('DISCOUNT_CODES')) {
                await connection.query('UPDATE discount_codes SET used_count = 0');
            }
        }

        // 1b. Discount Codes
        if (isAll || targetSet.has('DISCOUNT_CODES')) {
            if (!isAll && !targetSet.has('ORDERS') && !targetSet.has('SHIFTS')) {
                await connection.query('UPDATE orders SET discount_code_id = NULL WHERE discount_code_id IS NOT NULL');
            }
            await connection.query('DELETE FROM discount_codes');
            clearedTables.push('discount_codes');
        }

        // 2. Expenses
        if (isAll || targetSet.has('EXPENSES') || targetSet.has('SHIFTS')) {
            await connection.query('DELETE FROM expenses');
            clearedTables.push('expenses');
        }

        // 3. Shifts (children refunds, payments, orders, expenses already cleared above)
        if (isAll || targetSet.has('SHIFTS')) {
            await connection.query('DELETE FROM shifts');
            clearedTables.push('shifts');
        } else if (!isAll && (targetSet.has('ORDERS') || targetSet.has('EXPENSES'))) {
            // Keep remaining CLOSED shifts' expected_cash_usd/khr consistent with remaining cash ledger
            const [closedShiftRows] = await connection.query(
                "SELECT id FROM shifts WHERE status = 'CLOSED' ORDER BY id ASC"
            );
            for (const row of closedShiftRows) {
                await shiftModel.syncClosedShiftExpectedCash(row.id, connection);
            }
        }

        // 4. Inventory, Stock Movements & Recipes
        if ((isAll || targetSet.has('INVENTORY') || targetSet.has('STOCK_MOVEMENTS')) && !stockMovementsCleared) {
            await connection.query('DELETE FROM stock_movements WHERE source_movement_id IS NOT NULL');
            await connection.query('DELETE FROM stock_movements');
            clearedTables.push('stock_movements');
            stockMovementsCleared = true;
        }

        if (isAll || targetSet.has('INVENTORY') || targetSet.has('RECIPES') || targetSet.has('PRODUCTS') || targetSet.has('CATEGORIES')) {
            await connection.query('DELETE FROM recipes');
            clearedTables.push('recipes');
        }

        if (isAll || targetSet.has('INVENTORY')) {
            await connection.query('DELETE FROM ingredients');
            clearedTables.push('ingredients');
        }

        // 5. Products & Categories
        if (isAll || targetSet.has('PRODUCTS') || targetSet.has('CATEGORIES')) {
            await connection.query('DELETE FROM product_variants');
            await connection.query('DELETE FROM products');
            clearedTables.push('product_variants', 'products');

            if (isAll || targetSet.has('CATEGORIES')) {
                await connection.query('DELETE FROM categories');
                clearedTables.push('categories');
            }
        }

        // 6. Audit Logs
        if (isAll || targetSet.has('AUDIT_LOGS')) {
            await connection.query('DELETE FROM audit_logs');
            clearedTables.push('audit_logs');
        }

        await connection.commit();
        return {
            clearedTables: Array.from(new Set(clearedTables)),
            removedProductImages
        };
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback clearSystemData transaction:', rollbackError.message);
            }
        }
        if (isFkConstraintError(error)) {
            throw ApiError.conflict(
                'Cannot clear requested data because dependent records still reference it. Include dependent targets or use "ALL".'
            );
        }
        throw error;
    } finally {
        if (hasSeqLock) {
            try {
                await connection.query("SELECT RELEASE_LOCK('coffee_pos_order_seq')");
            } catch (_) {}
        }
        connection.release();
    }
};

module.exports = {
    findSettings,
    insertDefaultSettings,
    updateSettingsById,
    clearSystemData
};
