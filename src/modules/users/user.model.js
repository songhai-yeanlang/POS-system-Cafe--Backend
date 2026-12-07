const { connection: pool } = require('../../config/db.config');
const authModel = require('../auth/auth.model');
const ApiError = require('../../utils/api-error');
const { isFkConstraintError } = require('../../utils/db-error.util');

const findUsers = async ({ role, isActive, search, limit, offset }) => {
    let sql = `
        SELECT id, name, email, role, is_active, last_login_at, created_at, updated_at
        FROM users
        WHERE 1=1
    `;
    const params = [];

    if (role) {
        sql += ` AND role = ?`;
        params.push(role);
    }
    if (isActive !== undefined && isActive !== null && isActive !== '') {
        const activeVal = (isActive === true || isActive === 'true' || isActive === 1 || isActive === '1') ? 1 : 0;
        sql += ` AND is_active = ?`;
        params.push(activeVal);
    }
    if (search) {
        sql += ` AND (name LIKE ? OR email LIKE ?)`;
        params.push(`%${search}%`, `%${search}%`);
    }

    sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));

    const [rows] = await pool.query(sql, params);
    return rows.map((row) => ({
        ...row,
        is_active: Boolean(row.is_active)
    }));
};

const countUsers = async ({ role, isActive, search }) => {
    let sql = `SELECT COUNT(*) AS total FROM users WHERE 1=1`;
    const params = [];

    if (role) {
        sql += ` AND role = ?`;
        params.push(role);
    }
    if (isActive !== undefined && isActive !== null && isActive !== '') {
        const activeVal = (isActive === true || isActive === 'true' || isActive === 1 || isActive === '1') ? 1 : 0;
        sql += ` AND is_active = ?`;
        params.push(activeVal);
    }
    if (search) {
        sql += ` AND (name LIKE ? OR email LIKE ?)`;
        params.push(`%${search}%`, `%${search}%`);
    }

    const [rows] = await pool.query(sql, params);
    return rows[0].total;
};

const findUserByEmail = async (email) => {
    const [rows] = await pool.query(
        'SELECT id, name, email FROM users WHERE email = ? LIMIT 1',
        [email]
    );
    return rows[0] || null;
};

const findUserByEmailExcludeId = async (email, excludeId) => {
    const [rows] = await pool.query(
        'SELECT id, name, email FROM users WHERE email = ? AND id != ? LIMIT 1',
        [email, excludeId]
    );
    return rows[0] || null;
};

const findUserById = async (id) => {
    const [rows] = await pool.query(
        'SELECT id, name, email, role, is_active, last_login_at, created_at, updated_at FROM users WHERE id = ? LIMIT 1',
        [id]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active)
    };
};

const insertUser = async ({ name, email, passwordHash, role, isActive }) => {
    const [result] = await pool.query(
        `INSERT INTO users (name, email, password_hash, role, is_active)
         VALUES (?, ?, ?, ?, ?)`,
        [name, email, passwordHash, role, isActive]
    );
    return result.insertId;
};

const updateUserById = async (id, updateData, { revokeSessions = false, invalidateResets = false } = {}) => {
    const fields = [];
    const values = [];

    if (updateData.name !== undefined) {
        fields.push('name = ?');
        values.push(updateData.name);
    }
    if (updateData.email !== undefined) {
        fields.push('email = ?');
        values.push(updateData.email);
    }
    if (updateData.passwordHash !== undefined) {
        fields.push('password_hash = ?');
        values.push(updateData.passwordHash);
    }
    if (updateData.role !== undefined) {
        fields.push('role = ?');
        values.push(updateData.role);
    }
    if (updateData.isActive !== undefined) {
        fields.push('is_active = ?');
        values.push(updateData.isActive);
    }

    const shouldInvalidateResets =
        invalidateResets ||
        updateData.passwordHash !== undefined ||
        updateData.isActive === false ||
        updateData.email !== undefined;

    if (fields.length === 0 && !revokeSessions && !shouldInvalidateResets) return 0;

    if (!revokeSessions && !shouldInvalidateResets) {
        values.push(id);
        const sql = `UPDATE users SET ${fields.join(', ')} WHERE id = ?`;
        const [result] = await pool.query(sql, values);
        return result.affectedRows;
    }

    const connection = await pool.getConnection();
    let txStarted = false;
    try {
        await connection.beginTransaction();
        txStarted = true;

        // Strict lock hierarchy: users (FOR UPDATE) -> password_resets -> refresh_tokens
        await connection.query(
            'SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE',
            [id]
        );

        if (revokeSessions) {
            fields.push('token_version = token_version + 1');
        }

        let affectedRows = 0;
        if (fields.length > 0) {
            values.push(id);
            const sql = `UPDATE users SET ${fields.join(', ')} WHERE id = ?`;
            const [result] = await connection.query(sql, values);
            affectedRows = result.affectedRows;
        }

        if (shouldInvalidateResets) {
            await connection.query(
                'UPDATE password_resets SET is_used = TRUE WHERE user_id = ? AND is_used = FALSE',
                [id]
            );
        }

        if (revokeSessions) {
            await connection.query(
                'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL',
                [id]
            );
        }

        await connection.commit();
        txStarted = false;
        return affectedRows;
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback updateUserById transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }
};

const revokeUserSessions = async (userId) => {
    await authModel.revokeAllUserSessions(userId);
};

const deleteUserById = async (id) => {
    const connection = await pool.getConnection();
    let txStarted = false;
    try {
        await connection.beginTransaction();
        txStarted = true;

        // Lock target user and all active OWNER rows in ascending ID order (prevents concurrent mutual-delete deadlock & last-owner TOCTOU)
        const [lockedRows] = await connection.query(
            "SELECT id, role, is_active FROM users WHERE id = ? OR (role = 'OWNER' AND is_active = TRUE) ORDER BY id ASC FOR UPDATE",
            [id]
        );
        const targetUser = lockedRows.find((row) => Number(row.id) === Number(id));
        if (!targetUser) {
            await connection.rollback();
            txStarted = false;
            return 0;
        }

        if (targetUser.role === 'OWNER' && Boolean(targetUser.is_active)) {
            const activeOwners = lockedRows.filter((row) => row.role === 'OWNER' && Boolean(row.is_active));
            if (activeOwners.length <= 1) {
                throw ApiError.badRequest('Cannot delete the only remaining active OWNER in the system');
            }
        }

        const hasTransactions = await checkUserHasTransactions(id, connection);
        if (hasTransactions) {
            throw ApiError.conflict(
                'Cannot delete user because this account has existing transaction history. Please deactivate the user instead.'
            );
        }

        // Preserve historical audit logs by setting nullable user_id to NULL before deleting user
        await connection.query('UPDATE audit_logs SET user_id = NULL WHERE user_id = ?', [id]);

        const [result] = await connection.query('DELETE FROM users WHERE id = ?', [id]);

        await connection.commit();
        txStarted = false;
        return result.affectedRows;
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback deleteUserById transaction:', rollbackError.message);
            }
        }
        if (isFkConstraintError(error)) {
            throw ApiError.conflict(
                'Cannot delete user because this account has existing transaction history. Please deactivate the user instead.'
            );
        }
        throw error;
    } finally {
        connection.release();
    }
};

const countActiveOwners = async () => {
    const [rows] = await pool.query(
        "SELECT COUNT(*) AS total FROM users WHERE role = 'OWNER' AND is_active = TRUE"
    );
    return rows[0].total;
};

const checkUserHasTransactions = async (id, connection = pool) => {
    // 1. Check orders (cashier, canceller, discount approver)
    const [orders] = await connection.query(
        'SELECT id FROM orders WHERE cashier_id = ? OR cancelled_by = ? OR discount_approved_by = ? LIMIT 1',
        [id, id, id]
    );
    if (orders.length > 0) return true;

    // 2. Check cashier shifts
    const [shifts] = await connection.query(
        'SELECT id FROM shifts WHERE user_id = ? LIMIT 1',
        [id]
    );
    if (shifts.length > 0) return true;

    // 3. Check expenses created or voided
    const [expenses] = await connection.query(
        'SELECT id FROM expenses WHERE created_by = ? OR voided_by = ? LIMIT 1',
        [id, id]
    );
    if (expenses.length > 0) return true;

    // 4. Check discount codes created
    const [discountCodes] = await connection.query(
        'SELECT id FROM discount_codes WHERE created_by = ? LIMIT 1',
        [id]
    );
    if (discountCodes.length > 0) return true;

    // 5. Check payments received
    const [payments] = await connection.query(
        'SELECT id FROM payments WHERE received_by = ? LIMIT 1',
        [id]
    );
    if (payments.length > 0) return true;

    // 6. Check refunds approved
    const [refunds] = await connection.query(
        'SELECT id FROM refunds WHERE approved_by = ? LIMIT 1',
        [id]
    );
    if (refunds.length > 0) return true;

    // 7. Check stock movements
    const [stocks] = await connection.query(
        'SELECT id FROM stock_movements WHERE created_by = ? LIMIT 1',
        [id]
    );
    if (stocks.length > 0) return true;

    return false;
};

module.exports = {
    findUsers,
    countUsers,
    findUserByEmail,
    findUserByEmailExcludeId,
    findUserById,
    insertUser,
    updateUserById,
    revokeUserSessions,
    deleteUserById,
    countActiveOwners,
    checkUserHasTransactions
};
