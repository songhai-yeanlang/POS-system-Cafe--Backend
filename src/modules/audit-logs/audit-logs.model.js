const { connection: pool } = require('../../config/db.config');
const { MAX_EXPORT_ROWS } = require('./audit-logs.validation');

const AUDIT_LOG_SELECT_COLUMNS = `
        SELECT 
            al.id,
            al.user_id,
            u.name AS user_name,
            u.email AS user_email,
            u.role AS user_role,
            al.action,
            al.table_name,
            al.record_id,
            al.details,
            al.ip_address,
            al.created_at
        FROM audit_logs al
        LEFT JOIN users u ON al.user_id = u.id
`;

const buildAuditLogWhereClause = ({ userId, action, tableName, search, startDate, endDate } = {}) => {
    let whereSql = ' WHERE 1=1';
    const params = [];

    if (userId) {
        whereSql += ' AND al.user_id = ?';
        params.push(userId);
    }
    if (action) {
        whereSql += ' AND al.action = ?';
        params.push(action);
    }
    if (tableName) {
        whereSql += ' AND al.table_name = ?';
        params.push(tableName);
    }
    if (search) {
        whereSql += ` AND (
            CAST(al.id AS CHAR) LIKE ? OR
            CAST(al.record_id AS CHAR) LIKE ? OR
            u.name LIKE ? OR
            u.email LIKE ? OR
            al.action LIKE ? OR
            al.table_name LIKE ? OR
            al.ip_address LIKE ? OR
            CAST(al.details AS CHAR) LIKE ?
        )`;
        const likeTerm = `%${search}%`;
        params.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
    }
    if (startDate) {
        whereSql += ' AND al.created_at >= ?';
        params.push(startDate);
    }
    if (endDate) {
        whereSql += ' AND al.created_at <= ?';
        params.push(endDate);
    }

    return { whereSql, params };
};

const findAuditLogs = async ({ userId, action, tableName, search, startDate, endDate, limit, offset }) => {
    const { whereSql, params } = buildAuditLogWhereClause({
        userId,
        action,
        tableName,
        search,
        startDate,
        endDate
    });

    const sql = `${AUDIT_LOG_SELECT_COLUMNS}${whereSql} ORDER BY al.created_at DESC LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));

    const [rows] = await pool.query(sql, params);
    return rows;
};

const countAuditLogs = async ({ userId, action, tableName, search, startDate, endDate }) => {
    const { whereSql, params } = buildAuditLogWhereClause({
        userId,
        action,
        tableName,
        search,
        startDate,
        endDate
    });

    const userJoinSql = search ? 'LEFT JOIN users u ON al.user_id = u.id' : '';
    const sql = `
        SELECT COUNT(*) AS total
        FROM audit_logs al
        ${userJoinSql}
        ${whereSql}
    `;

    const [rows] = await pool.query(sql, params);
    return rows[0].total;
};

const findAuditLogsForExport = async ({ userId, action, tableName, search, startDate, endDate, limit }) => {
    const parsedLimit = typeof limit === 'number'
        ? limit
        : (typeof limit === 'string' && limit.trim() !== '' ? Number(limit) : NaN);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_EXPORT_ROWS) {
        throw new Error(`Export limit must be an integer between 1 and ${MAX_EXPORT_ROWS}`);
    }

    const { whereSql, params } = buildAuditLogWhereClause({
        userId,
        action,
        tableName,
        search,
        startDate,
        endDate
    });

    const sql = `${AUDIT_LOG_SELECT_COLUMNS}${whereSql} ORDER BY al.created_at DESC, al.id DESC LIMIT ?`;
    params.push(parsedLimit);

    const [rows] = await pool.query(sql, params);
    return rows;
};

const findAuditLogById = async (id) => {
    const sql = `
        ${AUDIT_LOG_SELECT_COLUMNS}
        WHERE al.id = ?
        LIMIT 1
    `;
    const [rows] = await pool.query(sql, [id]);
    return rows[0] || null;
};

const insertAuditLog = async ({ userId = null, action, tableName, recordId = null, details = null, ipAddress = null }) => {
    const detailsJson = details ? (typeof details === 'string' ? details : JSON.stringify(details)) : null;
    const [result] = await pool.query(
        `INSERT INTO audit_logs (user_id, action, table_name, record_id, details, ip_address)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [userId, action, tableName, recordId, detailsJson, ipAddress]
    );
    return result.insertId;
};

module.exports = {
    findAuditLogs,
    countAuditLogs,
    findAuditLogsForExport,
    findAuditLogById,
    insertAuditLog
};
