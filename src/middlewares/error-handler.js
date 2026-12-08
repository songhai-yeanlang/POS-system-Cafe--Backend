const env = require('../config/env.config');
const ApiError = require('../utils/api-error');
const logger = require('../utils/logger.util');

const MULTER_ERROR_MESSAGES = Object.freeze({
    LIMIT_PART_COUNT: 'Too many multipart form parts',
    LIMIT_FILE_SIZE: 'File size is too large for upload',
    LIMIT_FILE_COUNT: 'Too many files uploaded',
    LIMIT_FIELD_KEY: 'Upload field name is too long',
    LIMIT_FIELD_VALUE: 'Upload field value is too long',
    LIMIT_FIELD_COUNT: 'Too many form fields uploaded',
    LIMIT_UNEXPECTED_FILE: 'Unexpected upload field'
});

const MYSQL_CLIENT_ERROR_MAP = Object.freeze({
    ER_DUP_ENTRY: { statusCode: 409, message: 'Duplicate entry: Record already exists' },
    ER_NO_REFERENCED_ROW_2: { statusCode: 400, message: 'Invalid reference: Referenced record does not exist' },
    ER_NO_REFERENCED_ROW: { statusCode: 400, message: 'Invalid reference: Referenced record does not exist' },
    ER_ROW_IS_REFERENCED_2: { statusCode: 400, message: 'Cannot delete or update: Record is currently in use by other data' },
    ER_CHECK_CONSTRAINT_VIOLATED: { statusCode: 400, message: 'Data validation failed: Database constraint violated' },
    ER_CONSTRAINT_FAILED: { statusCode: 400, message: 'Data validation failed: Database constraint violated' },
    ER_DATA_TOO_LONG: { statusCode: 400, message: 'Input value is too long for one of the fields' }
});

const resolveHttpStatus = (safeErr) => {
    const candidate = safeErr.statusCode ?? safeErr.status;
    return Number.isInteger(candidate) && candidate >= 400 && candidate <= 599
        ? candidate
        : 500;
};

const errorHandler = (err, req, res, next) => {
    const safeErr = err && typeof err === 'object' ? err : {};
    const method = req?.method || 'UNKNOWN';
    const url = req?.originalUrl || req?.url || '';

    if (res.headersSent) {
        logger.error(`[Headers Sent Error] ${method} ${url}:`, safeErr.stack || err);
        return next(err);
    }

    const rawMessage = typeof safeErr.message === 'string' && safeErr.message.trim()
        ? safeErr.message.trim()
        : '';
    const safeCode = typeof safeErr.code === 'string' && safeErr.code.trim()
        ? safeErr.code.trim()
        : '';

    let statusCode = resolveHttpStatus(safeErr);
    let message = rawMessage || 'Internal Server Error';
    let errors = [];
    let isMappedClientError = false;

    // 1. Handle Joi Validation Error
    if (safeErr.isJoi || (safeErr.name === 'ValidationError' && Array.isArray(safeErr.details))) {
        statusCode = 400;
        message = 'Validation Error';
        errors = Array.isArray(safeErr.details)
            ? safeErr.details.map((detail) => ({
                field: Array.isArray(detail?.path) ? detail.path.join('.') : '',
                message: typeof detail?.message === 'string' ? detail.message.replace(/['"]/g, '') : 'Invalid value'
            }))
            : [];
        isMappedClientError = true;
    }

    // 2. Handle Body Parser Errors (Payload Too Large / JSON Syntax Error)
    else if (safeErr.type === 'entity.too.large') {
        statusCode = 413;
        message = 'Request payload is too large';
        isMappedClientError = true;
    } else if (
        safeErr.type === 'entity.parse.failed' ||
        (safeErr instanceof SyntaxError && (safeErr.status === 400 || safeErr.statusCode === 400) && 'body' in safeErr)
    ) {
        statusCode = 400;
        message = 'Invalid JSON payload format';
        isMappedClientError = true;
    }

    // 3. Handle JWT Errors
    else if (safeErr.name === 'JsonWebTokenError') {
        statusCode = 401;
        message = 'Invalid authentication token';
        isMappedClientError = true;
    } else if (safeErr.name === 'TokenExpiredError') {
        statusCode = 401;
        message = 'Authentication token has expired';
        isMappedClientError = true;
    } else if (safeErr.name === 'NotBeforeError') {
        statusCode = 401;
        message = 'Authentication token is not yet active';
        isMappedClientError = true;
    }

    // 4. Handle Multer File Upload Errors (static safe map; never reflect field or raw message)
    else if (safeErr.name === 'MulterError') {
        statusCode = 400;
        message = safeCode && Object.prototype.hasOwnProperty.call(MULTER_ERROR_MESSAGES, safeCode)
            ? MULTER_ERROR_MESSAGES[safeCode]
            : 'File upload error';
        isMappedClientError = true;
    }

    // 5. Handle MySQL & Upstream Connection Errors
    else if (safeCode && Object.prototype.hasOwnProperty.call(MYSQL_CLIENT_ERROR_MAP, safeCode)) {
        ({ statusCode, message } = MYSQL_CLIENT_ERROR_MAP[safeCode]);
        isMappedClientError = true;
    } else if (safeErr.errno === 3819 || safeErr.errno === 4025) {
        ({ statusCode, message } = MYSQL_CLIENT_ERROR_MAP.ER_CHECK_CONSTRAINT_VIOLATED);
        isMappedClientError = true;
    } else if (safeErr.errno === 1406) {
        ({ statusCode, message } = MYSQL_CLIENT_ERROR_MAP.ER_DATA_TOO_LONG);
        isMappedClientError = true;
    } else if (safeCode === 'ECONNREFUSED') {
        statusCode = 503;
        message = rawMessage || 'Service Unavailable';
    }

    const isOperationalClientError = isMappedClientError || (
        statusCode < 500 &&
        safeErr.isOperational !== false &&
        (safeErr instanceof ApiError || safeErr.isOperational === true || safeErr.expose === true)
    );

    if (isOperationalClientError && !isMappedClientError && (safeErr instanceof ApiError || safeErr.isOperational === true)) {
        errors = Array.isArray(safeErr.errors) ? safeErr.errors : [];
    }

    // Logging based on severity (always preserve full diagnostic details server-side before masking)
    if (!isOperationalClientError || statusCode >= 500) {
        logger.error(`[${statusCode} Server Error] ${method} ${url}:`, safeErr.stack || err);
    } else if (isMappedClientError && (safeCode || (rawMessage && rawMessage !== message))) {
        const detail = [safeCode, rawMessage].filter(Boolean).join(': ');
        logger.error(`[${statusCode} Client Error] ${method} ${url} - ${message} (${detail})`);
    } else {
        logger.error(`[${statusCode} Client Error] ${method} ${url} - ${message}`);
    }

    // Security: Fail-closed — only expose stack traces and raw internal details in explicit development mode
    const isDevelopment = env.nodeEnv === 'development';
    if (!isOperationalClientError) {
        if (!isDevelopment) {
            if (statusCode < 500) {
                statusCode = 500;
            }
            message = statusCode === 503 ? 'Service Unavailable' : 'Internal Server Error';
            errors = [];
        } else if (safeCode !== 'ECONNREFUSED' && Array.isArray(safeErr.errors)) {
            errors = safeErr.errors;
        }
    }

    // Send formatted JSON response
    res.status(statusCode).json({
        success: false,
        message,
        ...(errors.length > 0 && { errors }),
        ...(isDevelopment && typeof safeErr.stack === 'string' && safeErr.stack.length > 0 && { stack: safeErr.stack })
    });
};

module.exports = errorHandler;

