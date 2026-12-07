const jwt = require('jsonwebtoken');
const ApiError = require('../utils/api-error');
const env = require('../config/env.config');
const { connection: pool } = require('../config/db.config');

const authenticate = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return next(ApiError.unauthorized('Authentication required. No token provided.'));
    }

    const token = authHeader.split(' ')[1];
    try {
        const decoded = jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'] });

        const isPositiveSafeInt = (val) => typeof val === 'number' && Number.isSafeInteger(val) && val >= 1;
        if (
            !decoded ||
            typeof decoded !== 'object' ||
            !isPositiveSafeInt(decoded.id) ||
            !isPositiveSafeInt(decoded.tv) ||
            !isPositiveSafeInt(decoded.sid)
        ) {
            return next(ApiError.unauthorized('Session is no longer valid. Please log in again.'));
        }

        const userId = decoded.id;
        const tokenVersion = decoded.tv;
        const sessionId = decoded.sid;

        const [rows] = await pool.query(
            `SELECT
                u.id,
                u.name,
                u.email,
                u.role,
                u.is_active,
                u.token_version,
                rt.id AS session_id,
                rt.revoked_at AS session_revoked_at,
                (rt.expires_at <= NOW()) AS session_expired
             FROM users u
             LEFT JOIN refresh_tokens rt
               ON rt.id = ? AND rt.user_id = u.id
             WHERE u.id = ?
             LIMIT 1`,
            [sessionId, userId]
        );
        const dbUser = rows[0];
        if (!dbUser) {
            return next(ApiError.unauthorized('User account no longer exists.'));
        }
        if (!dbUser.is_active) {
            return next(ApiError.forbidden('Your account has been deactivated.'));
        }
        if (
            Number(dbUser.token_version) !== tokenVersion ||
            !dbUser.session_id ||
            dbUser.session_revoked_at ||
            Boolean(dbUser.session_expired)
        ) {
            return next(ApiError.unauthorized('Session has been revoked. Please log in again.'));
        }

        req.user = {
            ...decoded,
            id: dbUser.id,
            name: dbUser.name,
            email: dbUser.email,
            role: dbUser.role,
            tokenVersion: Number(dbUser.token_version),
            sessionId: Number(dbUser.session_id)
        };
        next();
    } catch (error) {
        next(error);
    }
};

const authorize = (...roles) => (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
        return next(ApiError.forbidden('Forbidden: You do not have permission to access this resource.'));
    }
    next();
};

module.exports = { authenticate, authorize };
