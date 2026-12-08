const { connection: pool } = require('../../config/db.config');
const ApiError = require('../../utils/api-error');
const { isFkConstraintError } = require('../../utils/db-error.util');

const findActiveShiftByUserId = async (userId, connection = pool) => {
    const [rows] = await connection.query(
        `SELECT 
            s.id,
            s.user_id,
            u.name AS user_name,
            u.email AS user_email,
            u.role AS user_role,
            s.opened_at,
            s.closed_at,
            CAST(s.opening_cash_usd AS DOUBLE) AS opening_cash_usd,
            CAST(s.opening_cash_khr AS DOUBLE) AS opening_cash_khr,
            CAST(s.expected_cash_usd AS DOUBLE) AS expected_cash_usd,
            CAST(s.expected_cash_khr AS DOUBLE) AS expected_cash_khr,
            CAST(s.closing_cash_usd AS DOUBLE) AS closing_cash_usd,
            CAST(s.closing_cash_khr AS DOUBLE) AS closing_cash_khr,
            s.status,
            s.note
         FROM shifts s
         JOIN users u ON u.id = s.user_id
         WHERE s.user_id = ? AND s.status = 'OPEN'
         LIMIT 1`,
        [userId]
    );
    return rows[0] || null;
};

const findShiftById = async (id, connection = pool) => {
    const [rows] = await connection.query(
        `SELECT 
            s.id,
            s.user_id,
            u.name AS user_name,
            u.email AS user_email,
            u.role AS user_role,
            s.opened_at,
            s.closed_at,
            CAST(s.opening_cash_usd AS DOUBLE) AS opening_cash_usd,
            CAST(s.opening_cash_khr AS DOUBLE) AS opening_cash_khr,
            CAST(s.expected_cash_usd AS DOUBLE) AS expected_cash_usd,
            CAST(s.expected_cash_khr AS DOUBLE) AS expected_cash_khr,
            CAST(s.closing_cash_usd AS DOUBLE) AS closing_cash_usd,
            CAST(s.closing_cash_khr AS DOUBLE) AS closing_cash_khr,
            s.status,
            s.note
         FROM shifts s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = ?
         LIMIT 1`,
        [id]
    );
    return rows[0] || null;
};

const findShiftForShare = async (id, connection = pool) => {
    const [rows] = await connection.query(
        `SELECT id, user_id, status
         FROM shifts
         WHERE id = ?
         LIMIT 1
         LOCK IN SHARE MODE`,
        [id]
    );
    return rows[0] || null;
};

const findShiftForUpdate = async (id, connection = pool) => {
    const [rows] = await connection.query(
        `SELECT
            id,
            user_id,
            opened_at,
            CAST(opening_cash_usd AS DOUBLE) AS opening_cash_usd,
            CAST(opening_cash_khr AS DOUBLE) AS opening_cash_khr,
            status,
            note
         FROM shifts
         WHERE id = ?
         LIMIT 1
         FOR UPDATE`,
        [id]
    );
    return rows[0] || null;
};

const calculateShiftSummary = async (shiftId, connection = pool) => {
    // 1. Orders summary (paid, open, cancelled)
    const [orderRows] = await connection.query(
        `SELECT 
            CAST(COALESCE(SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END), 0) AS SIGNED) AS paid_orders_count,
            CAST(COALESCE(SUM(CASE WHEN status = 'PAID' THEN total ELSE 0 END), 0) AS DOUBLE) AS total_sales_usd,
            CAST(COALESCE(SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END), 0) AS SIGNED) AS open_orders_count,
            CAST(COALESCE(SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END), 0) AS SIGNED) AS cancelled_orders_count
         FROM orders
         WHERE shift_id = ?`,
        [shiftId]
    );

    // 2. Payments summary (received_amount for cash drawer accuracy, plus change and KHQR)
    const [paymentRows] = await connection.query(
        `SELECT 
            method,
            currency,
            CAST(COALESCE(SUM(amount), 0) AS DOUBLE) AS total_amount,
            CAST(COALESCE(SUM(COALESCE(received_amount, amount)), 0) AS DOUBLE) AS total_received_amount,
            CAST(COALESCE(SUM(change_usd), 0) AS DOUBLE) AS total_change_usd,
            CAST(COALESCE(SUM(change_khr), 0) AS DOUBLE) AS total_change_khr
         FROM payments
         WHERE shift_id = ? AND status = 'COMPLETED'
         GROUP BY method, currency`,
        [shiftId]
    );

    // 3. Cash Expenses
    const [expenseRows] = await connection.query(
        `SELECT 
            payment_method,
            currency,
            CAST(COALESCE(SUM(amount), 0) AS DOUBLE) AS total_amount
         FROM expenses
         WHERE shift_id = ? AND status = 'ACTIVE'
         GROUP BY payment_method, currency`,
        [shiftId]
    );

    // 4. Cash Refunds
    const [refundRows] = await connection.query(
        `SELECT 
            method,
            currency,
            CAST(COALESCE(SUM(amount), 0) AS DOUBLE) AS total_amount
         FROM refunds
         WHERE shift_id = ? AND status = 'COMPLETED'
         GROUP BY method, currency`,
        [shiftId]
    );

    return {
        orders: orderRows[0] || { paid_orders_count: 0, total_sales_usd: 0, open_orders_count: 0, cancelled_orders_count: 0 },
        payments: paymentRows,
        expenses: expenseRows,
        refunds: refundRows
    };
};

const countOpenOrdersByShiftId = async (shiftId, connection = pool) => {
    const [rows] = await connection.query(
        `SELECT COUNT(*) AS total FROM orders WHERE shift_id = ? AND status = 'OPEN'`,
        [shiftId]
    );
    return Number(rows[0]?.total || 0);
};

const insertShift = async ({ userId, openingCashUsd = 0, openingCashKhr = 0, note = null }, connection = pool) => {
    const [result] = await connection.query(
        `INSERT INTO shifts (user_id, opening_cash_usd, opening_cash_khr, status, note)
         VALUES (?, ?, ?, 'OPEN', ?)`,
        [userId, openingCashUsd, openingCashKhr, note]
    );
    return result.insertId;
};

const closeShiftById = async ({
    shiftId,
    expectedCashUsd,
    expectedCashKhr,
    closingCashUsd,
    closingCashKhr,
    note = null
}, connection = pool) => {
    const [result] = await connection.query(
        `UPDATE shifts SET
            closed_at = CURRENT_TIMESTAMP,
            expected_cash_usd = ?,
            expected_cash_khr = ?,
            closing_cash_usd = ?,
            closing_cash_khr = ?,
            status = 'CLOSED',
            note = ?
         WHERE id = ? AND status = 'OPEN'`,
        [expectedCashUsd, expectedCashKhr, closingCashUsd, closingCashKhr, note, shiftId]
    );
    return result.affectedRows;
};

const findAllShifts = async ({ userId, status, startDate, endDate, limit, offset } = {}, connection = pool) => {
    let sql = `
        SELECT 
            s.id,
            s.user_id,
            u.name AS user_name,
            u.email AS user_email,
            u.role AS user_role,
            s.opened_at,
            s.closed_at,
            CAST(s.opening_cash_usd AS DOUBLE) AS opening_cash_usd,
            CAST(s.opening_cash_khr AS DOUBLE) AS opening_cash_khr,
            CAST(s.expected_cash_usd AS DOUBLE) AS expected_cash_usd,
            CAST(s.expected_cash_khr AS DOUBLE) AS expected_cash_khr,
            CAST(s.closing_cash_usd AS DOUBLE) AS closing_cash_usd,
            CAST(s.closing_cash_khr AS DOUBLE) AS closing_cash_khr,
            s.status,
            s.note
        FROM shifts s
        JOIN users u ON u.id = s.user_id
        WHERE 1=1
    `;
    const params = [];

    if (userId) {
        sql += ` AND s.user_id = ?`;
        params.push(userId);
    }

    if (status) {
        sql += ` AND s.status = ?`;
        params.push(status);
    }

    if (startDate) {
        sql += ` AND s.opened_at >= ?`;
        params.push(startDate);
    }

    if (endDate) {
        sql += ` AND s.opened_at <= ?`;
        params.push(endDate);
    }

    sql += ` ORDER BY s.opened_at DESC, s.id DESC`;

    if (limit !== undefined && limit !== null && offset !== undefined && offset !== null) {
        sql += ` LIMIT ? OFFSET ?`;
        params.push(Number(limit), Number(offset));
    }

    const [rows] = await connection.query(sql, params);
    return rows;
};

const countAllShifts = async ({ userId, status, startDate, endDate } = {}, connection = pool) => {
    let sql = `SELECT COUNT(*) AS total FROM shifts s WHERE 1=1`;
    const params = [];

    if (userId) {
        sql += ` AND s.user_id = ?`;
        params.push(userId);
    }

    if (status) {
        sql += ` AND s.status = ?`;
        params.push(status);
    }

    if (startDate) {
        sql += ` AND s.opened_at >= ?`;
        params.push(startDate);
    }

    if (endDate) {
        sql += ` AND s.opened_at <= ?`;
        params.push(endDate);
    }

    const [rows] = await connection.query(sql, params);
    return rows[0].total;
};

const syncClosedShiftExpectedCash = async (shiftId, connection = pool) => {
    const shift = await findShiftForUpdate(shiftId, connection);
    if (!shift || shift.status !== 'CLOSED') return false;

    const rawSummary = await calculateShiftSummary(shiftId, connection);
    let cashUsdIn = 0;
    let cashKhrIn = 0;
    let cashUsdChange = 0;
    let cashKhrChange = 0;

    for (const p of rawSummary.payments) {
        cashUsdChange += p.total_change_usd || 0;
        cashKhrChange += p.total_change_khr || 0;
        if (p.method === 'CASH') {
            const cashReceived = (p.total_received_amount !== undefined && p.total_received_amount !== null)
                ? p.total_received_amount
                : p.total_amount;
            if (p.currency === 'USD') cashUsdIn += cashReceived;
            if (p.currency === 'KHR') cashKhrIn += cashReceived;
        }
    }

    let cashExpensesUsd = 0;
    let cashExpensesKhr = 0;
    for (const e of rawSummary.expenses) {
        if (e.payment_method === 'CASH') {
            if (e.currency === 'USD') cashExpensesUsd += e.total_amount;
            if (e.currency === 'KHR') cashExpensesKhr += e.total_amount;
        }
    }

    let cashRefundsUsd = 0;
    let cashRefundsKhr = 0;
    for (const r of rawSummary.refunds) {
        if (r.method === 'CASH') {
            if (r.currency === 'USD') cashRefundsUsd += r.total_amount;
            if (r.currency === 'KHR') cashRefundsKhr += r.total_amount;
        }
    }

    const netCashUsd = Math.round((cashUsdIn - cashUsdChange) * 100) / 100;
    const netCashKhr = Math.round((cashKhrIn - cashKhrChange) * 100) / 100;

    const expectedCashUsd = Math.round((shift.opening_cash_usd + netCashUsd - cashExpensesUsd - cashRefundsUsd) * 100) / 100;
    const expectedCashKhr = Math.round((shift.opening_cash_khr + netCashKhr - cashExpensesKhr - cashRefundsKhr) * 100) / 100;

    await connection.query(
        `UPDATE shifts SET expected_cash_usd = ?, expected_cash_khr = ? WHERE id = ? AND status = 'CLOSED'`,
        [expectedCashUsd, expectedCashKhr, shiftId]
    );
    return true;
};

const deleteShiftById = async (shiftId) => {
    const connection = await pool.getConnection();
    let txStarted = false;
    let hasSeqLock = false;
    try {
        await connection.beginTransaction();
        txStarted = true;

        // Global lock hierarchy: GET_LOCK('coffee_pos_order_seq') -> orders (ASC) -> shifts -> {discount_codes, ingredients, expenses}
        const [lockRows] = await connection.query("SELECT GET_LOCK('coffee_pos_order_seq', 5) AS acquired");
        hasSeqLock = Number(lockRows[0]?.acquired) === 1;
        if (!hasSeqLock) {
            throw ApiError.conflict('Server is busy processing orders. Please try again.');
        }

        const [orderRows] = await connection.query(
            'SELECT id FROM orders WHERE shift_id = ? ORDER BY id ASC FOR UPDATE',
            [shiftId]
        );
        const [shiftRows] = await connection.query(
            'SELECT id, status FROM shifts WHERE id = ? LIMIT 1 FOR UPDATE',
            [shiftId]
        );
        if (shiftRows.length === 0) {
            await connection.rollback();
            txStarted = false;
            return false;
        }

        // Prevent cross-shift financial corruption (e.g., deleting Shift 2 must not wipe payments/refunds of Shift 1's orders, nor vice versa)
        const [crossShiftPaymentsInShift] = await connection.query(
            `SELECT COUNT(*) AS total
             FROM payments p
             JOIN orders o ON o.id = p.order_id
             WHERE p.shift_id = ? AND o.shift_id <> ?`,
            [shiftId, shiftId]
        );
        const [crossShiftRefundsInShift] = await connection.query(
            `SELECT COUNT(*) AS total
             FROM refunds r
             JOIN orders o ON o.id = r.order_id
             WHERE r.shift_id = ? AND o.shift_id <> ?`,
            [shiftId, shiftId]
        );
        const [crossShiftOrderPayments] = await connection.query(
            `SELECT COUNT(*) AS total
             FROM payments p
             JOIN orders o ON o.id = p.order_id
             WHERE o.shift_id = ? AND p.shift_id <> ?`,
            [shiftId, shiftId]
        );
        const [crossShiftOrderRefunds] = await connection.query(
            `SELECT COUNT(*) AS total
             FROM refunds r
             JOIN orders o ON o.id = r.order_id
             WHERE o.shift_id = ? AND r.shift_id <> ?`,
            [shiftId, shiftId]
        );

        const crossShiftTotal =
            Number(crossShiftPaymentsInShift[0]?.total || 0) +
            Number(crossShiftRefundsInShift[0]?.total || 0) +
            Number(crossShiftOrderPayments[0]?.total || 0) +
            Number(crossShiftOrderRefunds[0]?.total || 0);

        if (crossShiftTotal > 0) {
            throw ApiError.conflict(
                'Cannot delete shift because it has cross-shift payments or refunds linked to orders in another shift. Delete the linked orders first to preserve financial integrity.'
            );
        }

        if (orderRows.length > 0) {
            const orderIds = orderRows.map((o) => o.id);

            // Reverse any net stock change caused by orders in this shift (lock ingredients ASC BEFORE locking stock_movements rows)
            const [stockIngredientRows] = await connection.query(
                `SELECT DISTINCT ingredient_id
                 FROM stock_movements
                 WHERE order_id IN (?)
                 ORDER BY ingredient_id ASC`,
                [orderIds]
            );
            if (stockIngredientRows.length > 0) {
                const ingredientIds = stockIngredientRows.map((row) => Number(row.ingredient_id));
                await connection.query(
                    'SELECT id FROM ingredients WHERE id IN (?) ORDER BY id ASC FOR UPDATE',
                    [ingredientIds]
                );
                const [movementRows] = await connection.query(
                    `SELECT ingredient_id, CAST(quantity_change AS DOUBLE) AS quantity_change
                     FROM stock_movements
                     WHERE order_id IN (?)
                     ORDER BY id ASC
                     FOR UPDATE`,
                    [orderIds]
                );
                const netByIngredient = new Map();
                for (const row of movementRows) {
                    const ingId = Number(row.ingredient_id);
                    const prev = netByIngredient.get(ingId) || 0;
                    netByIngredient.set(ingId, Number((prev + Number(row.quantity_change || 0)).toFixed(4)));
                }
                for (const ingId of ingredientIds) {
                    const netChange = netByIngredient.get(ingId) || 0;
                    if (netChange !== 0) {
                        await connection.query(
                            `UPDATE ingredients
                             SET current_stock = GREATEST(0, current_stock - ?)
                             WHERE id = ?`,
                            [netChange, ingId]
                        );
                    }
                }
            }

            // Delete strictly leaf-to-parent with FK constraints enforced
            await connection.query(
                `DELETE child FROM stock_movements child
                 JOIN stock_movements parent ON child.source_movement_id = parent.id
                 WHERE parent.order_id IN (?)`,
                [orderIds]
            );
            await connection.query('DELETE FROM stock_movements WHERE order_id IN (?)', [orderIds]);
            await connection.query('DELETE FROM refunds WHERE order_id IN (?)', [orderIds]);
            await connection.query('DELETE FROM payments WHERE order_id IN (?)', [orderIds]);
            await connection.query(
                `DELETE oia FROM order_item_addons oia
                 JOIN order_items oi ON oi.id = oia.order_item_id
                 WHERE oi.order_id IN (?)`,
                [orderIds]
            );
            await connection.query('DELETE FROM order_items WHERE order_id IN (?)', [orderIds]);

            // Restore discount_codes.used_count for non-cancelled orders in this shift (ascending ID order)
            const [discountRows] = await connection.query(
                `SELECT discount_code_id, COUNT(*) AS used_in_shift
                 FROM orders
                 WHERE shift_id = ? AND status != 'CANCELLED' AND discount_code_id IS NOT NULL
                 GROUP BY discount_code_id
                 ORDER BY discount_code_id ASC`,
                [shiftId]
            );
            for (const dRow of discountRows) {
                const decCount = Number(dRow.used_in_shift || 0);
                if (decCount > 0) {
                    await connection.query(
                        `UPDATE discount_codes
                         SET used_count = GREATEST(0, CAST(used_count AS SIGNED) - ?)
                         WHERE id = ?`,
                        [decCount, dRow.discount_code_id]
                    );
                }
            }

            await connection.query('DELETE FROM orders WHERE shift_id = ?', [shiftId]);
        }

        await connection.query('DELETE FROM expenses WHERE shift_id = ?', [shiftId]);
        const [result] = await connection.query('DELETE FROM shifts WHERE id = ?', [shiftId]);

        await connection.commit();
        return result.affectedRows > 0;
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback deleteShiftById transaction:', rollbackError.message);
            }
        }
        if (isFkConstraintError(error)) {
            throw ApiError.conflict(
                'Cannot delete shift because it is still referenced by dependent payments, refunds, orders, or expenses.'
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
    findActiveShiftByUserId,
    findShiftById,
    findShiftForShare,
    findShiftForUpdate,
    calculateShiftSummary,
    countOpenOrdersByShiftId,
    insertShift,
    closeShiftById,
    findAllShifts,
    countAllShifts,
    syncClosedShiftExpectedCash,
    deleteShiftById
};
