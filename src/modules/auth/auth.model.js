const { connection: pool } = require('../../config/db.config');

const findUserByEmail = async (email) => {
    const [rows] = await pool.query(
        'SELECT id, name, email, password_hash, role, is_active, token_version FROM users WHERE email = ? LIMIT 1',
        [email]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active),
        token_version: Number(rows[0].token_version)
    };
};

const updateLastLogin = async (userId, connection = pool) => {
    await connection.query(
        'UPDATE users SET last_login_at = NOW() WHERE id = ?',
        [userId]
    );
};

const findUserById = async (id) => {
    const [rows] = await pool.query(
        'SELECT id, name, email, role, is_active, last_login_at, created_at FROM users WHERE id = ? LIMIT 1',
        [id]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active)
    };
};

const findUserByIdWithPassword = async (id, connection = pool) => {
    const [rows] = await connection.query(
        'SELECT id, name, email, password_hash, role, is_active, token_version FROM users WHERE id = ? LIMIT 1',
        [id]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active),
        token_version: Number(rows[0].token_version)
    };
};

const findUserByIdForUpdate = async (id, connection) => {
    if (!connection || connection === pool) {
        throw new Error('FOR UPDATE query requires an explicit transaction connection');
    }
    const [rows] = await connection.query(
        'SELECT id, name, email, password_hash, role, is_active, token_version FROM users WHERE id = ? LIMIT 1 FOR UPDATE',
        [id]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active),
        token_version: Number(rows[0].token_version)
    };
};

const updateProfile = async (userId, { name }) => {
    await pool.query(
        'UPDATE users SET name = ? WHERE id = ?',
        [name, userId]
    );
};

const updatePassword = async (userId, newPasswordHash, connection = pool, { bumpTokenVersion = false } = {}) => {
    const sql = bumpTokenVersion
        ? 'UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?'
        : 'UPDATE users SET password_hash = ? WHERE id = ?';
    await connection.query(sql, [newPasswordHash, userId]);
};

const incrementTokenVersion = async (userId, connection = pool) => {
    const [result] = await connection.query(
        'UPDATE users SET token_version = token_version + 1 WHERE id = ?',
        [userId]
    );
    return result.affectedRows > 0;
};

const saveRefreshToken = async ({ userId, tokenHash, userAgent, ipAddress, expiryDays = 7 }, connection = pool) => {
    const safeUserAgent = userAgent ? String(userAgent).slice(0, 255) : null;
    const [result] = await connection.query(
        `INSERT INTO refresh_tokens (user_id, token_hash, user_agent, ip_address, expires_at)
         VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))`,
        [userId, tokenHash, safeUserAgent, ipAddress, Number(expiryDays) || 7]
    );
    return result.insertId;
};

const findRefreshToken = async (tokenHash, connection = pool, { forUpdate = false } = {}) => {
    if (forUpdate && connection === pool) {
        throw new Error('FOR UPDATE query requires an explicit transaction connection');
    }
    const lockClause = forUpdate ? ' FOR UPDATE' : '';
    const [rows] = await connection.query(
        `SELECT id, user_id, token_hash, user_agent, ip_address, expires_at, revoked_at, created_at,
                (expires_at <= NOW()) AS is_expired
         FROM refresh_tokens
         WHERE token_hash = ?
         LIMIT 1${lockClause}`,
        [tokenHash]
    );
    return rows[0] || null;
};

const revokeRefreshToken = async (id, connection = pool) => {
    const [result] = await connection.query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL',
        [id]
    );
    return result.affectedRows > 0;
};

const revokeAllUserRefreshTokens = async (userId, connection = pool) => {
    const [result] = await connection.query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL',
        [userId]
    );
    return result.affectedRows;
};

const revokeAllUserSessions = async (userId, connection = null) => {
    if (connection) {
        await incrementTokenVersion(userId, connection);
        await revokeAllUserRefreshTokens(userId, connection);
        return true;
    }

    const txConn = await pool.getConnection();
    let txStarted = false;
    try {
        await txConn.beginTransaction();
        txStarted = true;

        await txConn.query(
            'SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE',
            [userId]
        );
        await incrementTokenVersion(userId, txConn);
        await revokeAllUserRefreshTokens(userId, txConn);

        await txConn.commit();
        txStarted = false;
        return true;
    } catch (error) {
        if (txStarted) {
            try {
                await txConn.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback revokeAllUserSessions transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        txConn.release();
    }
};

const deleteExpiredRefreshTokens = async () => {
    const [result] = await pool.query(
        'DELETE FROM refresh_tokens WHERE expires_at < NOW() OR (revoked_at IS NOT NULL AND revoked_at < DATE_SUB(NOW(), INTERVAL 30 DAY))'
    );
    return result.affectedRows;
};

// ==================== PASSWORD RESETS ====================

const invalidatePreviousResets = async (userId, excludeId = null, connection = pool) => {
    if (excludeId) {
        await connection.query(
            'UPDATE password_resets SET is_used = TRUE WHERE user_id = ? AND is_used = FALSE AND id != ?',
            [userId, excludeId]
        );
    } else {
        await connection.query(
            'UPDATE password_resets SET is_used = TRUE WHERE user_id = ? AND is_used = FALSE',
            [userId]
        );
    }
};

const deletePasswordResetById = async (id) => {
    await pool.query('DELETE FROM password_resets WHERE id = ?', [id]);
};

const createPasswordReset = async ({ userId, email, otpHash, expiryMinutes = 10 }) => {
    const [result] = await pool.query(
        `INSERT INTO password_resets (user_id, email, otp_hash, expires_at)
         VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
        [userId, email, otpHash, Number(expiryMinutes) || 10]
    );
    return result.insertId;
};

const findActiveResetByEmail = async (email, connection = pool, { forUpdate = false } = {}) => {
    if (forUpdate && connection === pool) {
        throw new Error('FOR UPDATE query requires an explicit transaction connection');
    }
    const lockClause = forUpdate ? ' FOR UPDATE' : '';
    const [rows] = await connection.query(
        `SELECT id, user_id, email, otp_hash, reset_token, attempts, expires_at, is_used, created_at,
                TIMESTAMPDIFF(SECOND, created_at, NOW()) AS seconds_since_created
         FROM password_resets
         WHERE email = ? AND is_used = FALSE AND reset_token IS NULL AND expires_at > NOW()
         ORDER BY id DESC
         LIMIT 1${lockClause}`,
        [email]
    );
    return rows[0] || null;
};

const findLatestResetByEmail = async (email) => {
    const [rows] = await pool.query(
        `SELECT id, user_id, email, created_at,
                TIMESTAMPDIFF(SECOND, created_at, NOW()) AS seconds_since_created
         FROM password_resets
         WHERE email = ?
         ORDER BY id DESC
         LIMIT 1`,
        [email]
    );
    return rows[0] || null;
};

const incrementResetAttempts = async (id, connection = pool) => {
    const [result] = await connection.query(
        'UPDATE password_resets SET attempts = attempts + 1 WHERE id = ? AND is_used = FALSE AND reset_token IS NULL',
        [id]
    );
    return result.affectedRows > 0;
};

const saveResetToken = async (id, resetTokenHash, connection = pool) => {
    // Refresh expires_at to 15 minutes from now for password reset step (atomic single-use OTP check)
    const [result] = await connection.query(
        'UPDATE password_resets SET reset_token = ?, expires_at = DATE_ADD(NOW(), INTERVAL 15 MINUTE) WHERE id = ? AND is_used = FALSE AND reset_token IS NULL AND attempts < 5 AND expires_at > NOW()',
        [resetTokenHash, id]
    );
    return result.affectedRows > 0;
};

const findResetByToken = async (resetTokenHash, connection = pool, { forUpdate = false } = {}) => {
    if (forUpdate && connection === pool) {
        throw new Error('FOR UPDATE query requires an explicit transaction connection');
    }
    const lockClause = forUpdate ? ' FOR UPDATE' : '';
    const [rows] = await connection.query(
        `SELECT id, user_id, email, reset_token, expires_at, is_used
         FROM password_resets
         WHERE reset_token = ? AND is_used = FALSE AND expires_at > NOW()
         LIMIT 1${lockClause}`,
        [resetTokenHash]
    );
    return rows[0] || null;
};

const markResetAsUsed = async (id, connection = pool) => {
    const [result] = await connection.query(
        'UPDATE password_resets SET is_used = TRUE WHERE id = ? AND is_used = FALSE AND expires_at > NOW()',
        [id]
    );
    return result.affectedRows > 0;
};

module.exports = {
    findUserByEmail,
    updateLastLogin,
    findUserById,
    findUserByIdWithPassword,
    findUserByIdForUpdate,
    updateProfile,
    updatePassword,
    incrementTokenVersion,
    saveRefreshToken,
    findRefreshToken,
    revokeRefreshToken,
    revokeAllUserRefreshTokens,
    revokeAllUserSessions,
    deleteExpiredRefreshTokens,
    invalidatePreviousResets,
    deletePasswordResetById,
    createPasswordReset,
    findActiveResetByEmail,
    findLatestResetByEmail,
    incrementResetAttempts,
    saveResetToken,
    findResetByToken,
    markResetAsUsed
};

