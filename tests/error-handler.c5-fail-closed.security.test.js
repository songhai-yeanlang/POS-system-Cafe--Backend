const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const dotenv = require('dotenv');
const express = require('express');
const ApiError = require('../src/utils/api-error');
const notFound = require('../src/middlewares/not-found');
const logger = require('../src/utils/logger.util');

const originalDotenvConfig = dotenv.config;
const originalNodeEnv = process.env.NODE_ENV;
const originalJwtSecret = process.env.JWT_SECRET;

const APP_PATH = require.resolve('../src/app');
const ENV_CONFIG_PATH = require.resolve('../src/config/env.config');
const ERROR_HANDLER_PATH = require.resolve('../src/middlewares/error-handler');

/**
 * Runs `fn({ env, errorHandler })` with `process.env.NODE_ENV` held at `nodeEnvValue`
 * across both module load AND handler invocation (preventing CI false positives).
 * Note: `src/utils/logger.util` intentionally stays in `require.cache` so `t.mock.method(logger, 'error')`
 * intercepts calls made by the freshly loaded `error-handler.js`.
 */
const withNodeEnv = async (nodeEnvValue, fn) => {
    const prevDotenv = dotenv.config;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevJwtSecret = process.env.JWT_SECRET;
    const cachedEnv = require.cache[ENV_CONFIG_PATH];
    const cachedHandler = require.cache[ERROR_HANDLER_PATH];

    try {
        dotenv.config = () => ({ parsed: {} });
        process.env.JWT_SECRET = 'test-only-c5-jwt-secret-placeholder';
        if (nodeEnvValue == null) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = nodeEnvValue;
        }
        delete require.cache[ENV_CONFIG_PATH];
        delete require.cache[ERROR_HANDLER_PATH];

        const env = require('../src/config/env.config');
        const errorHandler = require('../src/middlewares/error-handler');
        return await fn({ env, errorHandler });
    } finally {
        dotenv.config = prevDotenv;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevJwtSecret;
        if (cachedEnv) require.cache[ENV_CONFIG_PATH] = cachedEnv;
        else delete require.cache[ENV_CONFIG_PATH];
        if (cachedHandler) require.cache[ERROR_HANDLER_PATH] = cachedHandler;
        else delete require.cache[ERROR_HANDLER_PATH];
    }
};

const invokeErrorHandler = (errorHandler, err, options = {}) => {
    const headersSent = options.headersSent ?? false;
    const req = Object.prototype.hasOwnProperty.call(options, 'req')
        ? options.req
        : { method: 'GET', originalUrl: '/api/orders' };
    let statusCode = null;
    let body = null;
    let forwardedToNext = null;
    const res = {
        headersSent,
        status(code) {
            statusCode = code;
            return this;
        },
        json(payload) {
            body = payload;
            return this;
        }
    };
    errorHandler(err, req, res, (nextErr) => {
        forwardedToNext = nextErr;
    });
    return { statusCode, body, forwardedToNext };
};

const stripJsComments = (source) =>
    source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/.*$/gm, '$1');

const listenOnLoopback = (app) =>
    new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
        });
    });

const closeServer = (server) =>
    new Promise((resolve) => server.close(() => resolve()));

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
});

describe('Critical Finding C5: error-handler.js fail-closed NODE_ENV & stack-trace protection', () => {
    it('enforces single-source env.nodeEnv, Express app env fail-closed alignment, 4-arity signature, and immutability against post-load process.env mutation', async (t) => {
        t.mock.method(logger, 'error', () => {});

        const handlerCode = stripJsComments(fs.readFileSync(ERROR_HANDLER_PATH, 'utf8'));
        assert.equal(
            /process\.env\.NODE_ENV/.test(handlerCode),
            false,
            'error-handler.js must not inspect process.env.NODE_ENV directly (use env.config.js)'
        );

        const appCode = stripJsComments(fs.readFileSync(APP_PATH, 'utf8'));
        assert.match(
            appCode,
            /app\.set\(\s*['"]env['"]\s*,\s*env\.nodeEnv\s*===\s*['"]development['"]\s*\?\s*['"]development['"]\s*:\s*['"]production['"]\s*\)/,
            'src/app.js must fail-closed Express app env so finalhandler never leaks stacks'
        );

        await withNodeEnv(undefined, ({ env, errorHandler }) => {
            assert.equal(errorHandler.length, 4, 'Express error middleware must keep 4-parameter arity');
            assert.equal(env.nodeEnv, 'production');

            // Mutating process.env.NODE_ENV after module load must NOT weaken fail-closed behavior
            process.env.NODE_ENV = 'development';
            const { statusCode, body } = invokeErrorHandler(errorHandler, new Error('secret sql failure'));
            assert.equal(statusCode, 500);
            assert.equal(body.message, 'Internal Server Error');
            assert.equal(Object.prototype.hasOwnProperty.call(body, 'stack'), false);
        });
    });

    it('hides stack traces and masks 5xx errors across all non-development NODE_ENV values while preserving full server-side logs', async (t) => {
        const logMock = t.mock.method(logger, 'error', () => {});

        const defaultToProductionEnvs = [undefined, null, '', '   ', '\t\n'];
        const nonDevEnvs = [
            ...defaultToProductionEnvs,
            'production',
            'PRODUCTION',
            'staging',
            'prod',
            'test',
            'dev',
            'develop',
            'developmnet',
            'local',
            'debug'
        ];

        for (const nodeEnvVal of nonDevEnvs) {
            await withNodeEnv(nodeEnvVal, ({ env, errorHandler }) => {
                if (defaultToProductionEnvs.includes(nodeEnvVal)) {
                    assert.equal(env.nodeEnv, 'production', `Expected default 'production' for ${JSON.stringify(nodeEnvVal)}`);
                }

                // 1. Raw 500 error with internal errors array
                logMock.mock.resetCalls();
                const secretInternalError = Object.assign(
                    new Error('ER_BAD_FIELD: Unknown column password_hash in SELECT * FROM users WHERE host=10.0.0.5'),
                    { errors: [{ internalQuery: 'SELECT * FROM users' }] }
                );
                const { statusCode, body } = invokeErrorHandler(errorHandler, secretInternalError);

                assert.equal(statusCode, 500, `Expected 500 for NODE_ENV=${JSON.stringify(nodeEnvVal)}`);
                assert.equal(body.success, false);
                assert.equal(body.message, 'Internal Server Error', `Must mask 500 message for NODE_ENV=${JSON.stringify(nodeEnvVal)}`);
                assert.equal(Object.prototype.hasOwnProperty.call(body, 'stack'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(body, 'errors'), false);

                // Server-side log must preserve real stack BEFORE masking
                assert.equal(logMock.mock.callCount(), 1);
                assert.equal(logMock.mock.calls[0].arguments[0], '[500 Server Error] GET /api/orders:');
                assert.match(String(logMock.mock.calls[0].arguments[1]), /ER_BAD_FIELD: Unknown column password_hash/);

                // 2. ApiError.internal (500, isOperational=true) and other 5xx codes (502, 504, 599) are also masked
                for (const err5xx of [
                    ApiError.internal('DB password exposed in DSN'),
                    Object.assign(new Error('Upstream gateway secret'), { statusCode: 502, errors: [{ host: '10.0.0.8' }] }),
                    Object.assign(new Error('Gateway timeout detail'), { statusCode: 504 }),
                    Object.assign(new Error('Custom 599 detail'), { statusCode: 599 })
                ]) {
                    const res5xx = invokeErrorHandler(errorHandler, err5xx);
                    assert.equal(res5xx.statusCode, err5xx.statusCode);
                    assert.equal(res5xx.body.message, 'Internal Server Error');
                    assert.equal(Object.prototype.hasOwnProperty.call(res5xx.body, 'stack'), false);
                    assert.equal(Object.prototype.hasOwnProperty.call(res5xx.body, 'errors'), false);
                }

                // 3. ECONNREFUSED returns 503 + generic 'Service Unavailable' (no DB topology leak, no AggregateError.errors)
                logMock.mock.resetCalls();
                const connErr = Object.assign(
                    new AggregateError([new Error('inner 127.0.0.1:3306')], 'connect ECONNREFUSED 127.0.0.1:3306'),
                    { code: 'ECONNREFUSED' }
                );
                const res503 = invokeErrorHandler(errorHandler, connErr);
                assert.equal(res503.statusCode, 503);
                assert.equal(res503.body.message, 'Service Unavailable');
                assert.equal(Object.prototype.hasOwnProperty.call(res503.body, 'stack'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(res503.body, 'errors'), false);
                assert.equal(logMock.mock.callCount(), 1);
                assert.equal(logMock.mock.calls[0].arguments[0], '[503 Server Error] GET /api/orders:');
                assert.match(String(logMock.mock.calls[0].arguments[1]), /connect ECONNREFUSED 127\.0\.0\.1:3306/);
            });
        }
    });

    it('exposes stack trace and raw internal details ONLY when NODE_ENV is explicitly "development" (case-insensitive)', async (t) => {
        t.mock.method(logger, 'error', () => {});

        for (const devVal of ['development', 'Development', '  DEVELOPMENT  ']) {
            await withNodeEnv(devVal, ({ env, errorHandler }) => {
                assert.equal(env.nodeEnv, 'development');

                // Raw 500 error with internal errors array
                const internalErr = Object.assign(new Error('Detailed local debug error'), {
                    errors: [{ query: 'SELECT 1' }]
                });
                const { statusCode, body } = invokeErrorHandler(errorHandler, internalErr);
                assert.equal(statusCode, 500);
                assert.equal(body.message, 'Detailed local debug error');
                assert.deepEqual(body.errors, [{ query: 'SELECT 1' }]);
                assert.equal(typeof body.stack, 'string');
                assert.ok(body.stack.includes('Detailed local debug error'));

                // ECONNREFUSED in development preserves actual upstream message + stack, omits AggregateError.errors
                const connErr = Object.assign(
                    new AggregateError([new Error('inner')], 'connect ECONNREFUSED 127.0.0.1:465'),
                    { code: 'ECONNREFUSED' }
                );
                const connRes = invokeErrorHandler(errorHandler, connErr);
                assert.equal(connRes.statusCode, 503);
                assert.equal(connRes.body.message, 'connect ECONNREFUSED 127.0.0.1:465');
                assert.equal(Object.prototype.hasOwnProperty.call(connRes.body, 'errors'), false);
                assert.equal(typeof connRes.body.stack, 'string');

                // Stackless / empty-stack / non-string-stack / non-array-errors / primitive errors omit invalid fields cleanly
                for (const weirdDevErr of [
                    { statusCode: 500, message: '   ', stack: '', errors: 'not-an-array' },
                    { statusCode: 500, message: 12345, stack: 999, errors: { sql: 'secret' } },
                    null,
                    'raw-string'
                ]) {
                    const res = invokeErrorHandler(errorHandler, weirdDevErr);
                    assert.equal(res.statusCode, 500);
                    assert.equal(res.body.message, 'Internal Server Error');
                    assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'stack'), false);
                    assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'errors'), false);
                }
            });
        }
    });

    it('blocks non-operational 4xx errors and preserves legitimate operational ApiError / expose 4xx responses', async (t) => {
        const logMock = t.mock.method(logger, 'error', () => {});

        await withNodeEnv(undefined, ({ errorHandler }) => {
            // 1. ApiError with isOperational=false must NOT leak message, errors, or 4xx status in fail-closed mode
            logMock.mock.resetCalls();
            const nonOpApiErr = new ApiError(
                400,
                'SQL failed: SELECT * FROM users',
                [{ sql: 'SELECT * FROM users' }],
                false
            );
            const nonOpRes = invokeErrorHandler(errorHandler, nonOpApiErr);
            assert.equal(nonOpRes.statusCode, 500);
            assert.equal(nonOpRes.body.message, 'Internal Server Error');
            assert.equal(Object.prototype.hasOwnProperty.call(nonOpRes.body, 'errors'), false);
            assert.equal(Object.prototype.hasOwnProperty.call(nonOpRes.body, 'stack'), false);
            assert.equal(logMock.mock.callCount(), 1);
            assert.equal(logMock.mock.calls[0].arguments[0], '[400 Server Error] GET /api/orders:');
            assert.match(String(logMock.mock.calls[0].arguments[1]), /SQL failed: SELECT \* FROM users/);

            // 2. Arbitrary unmapped third-party error with 4xx statusCode/status (not ApiError / isOperational / expose)
            for (const thirdPartyErr of [
                Object.assign(new Error('AWS IAM secret denied'), { statusCode: 403, errors: [{ key: 'AKIA...' }] }),
                Object.assign(new Error('Internal proxy rejection'), { status: 400, errors: [{ host: '10.0.0.2' }] })
            ]) {
                const res = invokeErrorHandler(errorHandler, thirdPartyErr);
                assert.equal(res.statusCode, 500);
                assert.equal(res.body.message, 'Internal Server Error');
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'errors'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'stack'), false);
            }

            // 3. Operational ApiError factories keep 4xx status/message/errors, omit empty errors and stack, log 1-arg client line
            logMock.mock.resetCalls();
            const badReq = ApiError.badRequest('  Invalid email format  ', [{ field: 'email', message: 'Invalid email format' }]);
            const badReqRes = invokeErrorHandler(errorHandler, badReq);
            assert.equal(badReqRes.statusCode, 400);
            assert.equal(badReqRes.body.message, 'Invalid email format');
            assert.deepEqual(badReqRes.body.errors, [{ field: 'email', message: 'Invalid email format' }]);
            assert.equal(Object.prototype.hasOwnProperty.call(badReqRes.body, 'stack'), false);
            assert.equal(logMock.mock.callCount(), 1);
            assert.deepEqual(logMock.mock.calls[0].arguments, ['[400 Client Error] GET /api/orders - Invalid email format']);

            for (const [err, expectedStatus] of [
                [ApiError.unauthorized('Token missing'), 401],
                [ApiError.forbidden('Owner only'), 403],
                [ApiError.notFound('Order not found'), 404],
                [ApiError.conflict('Duplicate SKU'), 409]
            ]) {
                const res = invokeErrorHandler(errorHandler, err);
                assert.equal(res.statusCode, expectedStatus);
                assert.equal(res.body.message, err.message);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'errors'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'stack'), false);
            }

            // 4. Express/http-errors style { status: 415, expose: true } keeps status/message but never copies arbitrary errors
            const httpErr = Object.assign(new Error('Unsupported Media Type'), {
                status: 415,
                expose: true,
                errors: [{ internal: 'do-not-expose' }]
            });
            const httpErrRes = invokeErrorHandler(errorHandler, httpErr);
            assert.equal(httpErrRes.statusCode, 415);
            assert.equal(httpErrRes.body.message, 'Unsupported Media Type');
            assert.equal(Object.prototype.hasOwnProperty.call(httpErrRes.body, 'errors'), false);
            assert.equal(Object.prototype.hasOwnProperty.call(httpErrRes.body, 'stack'), false);
        });

        // In development, operational 4xx includes stack
        await withNodeEnv('development', ({ errorHandler }) => {
            const res = invokeErrorHandler(errorHandler, ApiError.notFound('Missing item'));
            assert.equal(res.statusCode, 404);
            assert.equal(res.body.message, 'Missing item');
            assert.equal(typeof res.body.stack, 'string');
        });
    });

    it('maps Joi, Body Parser, JWT, Multer, and MySQL errors safely without leaking stack, raw SQL, field names, or errors arrays', async (t) => {
        const logMock = t.mock.method(logger, 'error', () => {});

        await withNodeEnv(undefined, ({ errorHandler }) => {
            // 1. Joi (isJoi & ValidationError + details, quote stripping, nested path, malformed details)
            const joiRes = invokeErrorHandler(errorHandler, {
                isJoi: true,
                details: [
                    { path: ['customer', 'email'], message: '"email" must be valid' },
                    null,
                    { path: 'not-an-array', message: 42 }
                ]
            });
            assert.equal(joiRes.statusCode, 400);
            assert.equal(joiRes.body.message, 'Validation Error');
            assert.deepEqual(joiRes.body.errors, [
                { field: 'customer.email', message: 'email must be valid' },
                { field: '', message: 'Invalid value' },
                { field: '', message: 'Invalid value' }
            ]);
            assert.equal(Object.prototype.hasOwnProperty.call(joiRes.body, 'stack'), false);

            const joiNullDetails = invokeErrorHandler(errorHandler, { isJoi: true, details: null });
            assert.equal(joiNullDetails.statusCode, 400);
            assert.equal(joiNullDetails.body.message, 'Validation Error');
            assert.equal(Object.prototype.hasOwnProperty.call(joiNullDetails.body, 'errors'), false);

            const joiByName = invokeErrorHandler(errorHandler, {
                name: 'ValidationError',
                details: [{ path: ['qty'], message: "'qty' must be positive" }]
            });
            assert.equal(joiByName.statusCode, 400);
            assert.deepEqual(joiByName.body.errors, [{ field: 'qty', message: 'qty must be positive' }]);

            // Negative case: ValidationError without details array falls through to masked 500
            const nonJoiValidation = invokeErrorHandler(errorHandler, Object.assign(new Error('internal schema crash'), {
                name: 'ValidationError'
            }));
            assert.equal(nonJoiValidation.statusCode, 500);
            assert.equal(nonJoiValidation.body.message, 'Internal Server Error');

            // 2. Body parser: PayloadTooLargeError (413) and JSON SyntaxError (400), negative plain SyntaxError (500)
            const tooLargeRes = invokeErrorHandler(errorHandler, Object.assign(new Error('request entity too large'), {
                type: 'entity.too.large',
                status: 413,
                errors: [{ leak: true }]
            }));
            assert.equal(tooLargeRes.statusCode, 413);
            assert.equal(tooLargeRes.body.message, 'Request payload is too large');
            assert.equal(Object.prototype.hasOwnProperty.call(tooLargeRes.body, 'errors'), false);

            const parseFailedRes = invokeErrorHandler(errorHandler, Object.assign(new SyntaxError('Unexpected token'), {
                status: 400,
                body: '{bad',
                type: 'entity.parse.failed',
                errors: [{ leak: true }]
            }));
            assert.equal(parseFailedRes.statusCode, 400);
            assert.equal(parseFailedRes.body.message, 'Invalid JSON payload format');
            assert.equal(Object.prototype.hasOwnProperty.call(parseFailedRes.body, 'errors'), false);

            const plainSyntaxRes = invokeErrorHandler(errorHandler, new SyntaxError('Unexpected identifier in secretEval'));
            assert.equal(plainSyntaxRes.statusCode, 500);
            assert.equal(plainSyntaxRes.body.message, 'Internal Server Error');

            // 3. JWT errors -> 401
            for (const [name, expectedMsg] of [
                ['JsonWebTokenError', 'Invalid authentication token'],
                ['TokenExpiredError', 'Authentication token has expired'],
                ['NotBeforeError', 'Authentication token is not yet active']
            ]) {
                const res = invokeErrorHandler(errorHandler, Object.assign(new Error('jwt secret detail'), {
                    name,
                    errors: [{ leak: true }]
                }));
                assert.equal(res.statusCode, 401);
                assert.equal(res.body.message, expectedMsg);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'errors'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'stack'), false);
            }

            // 4. Multer errors -> static safe map; NEVER reflects field (incl. CRLF/XSS/Symbol) or raw message
            for (const [multerErr, expectedMsg] of [
                [{ name: 'MulterError', code: 'LIMIT_FILE_SIZE', message: 'raw size detail' }, 'File size is too large for upload'],
                [{ name: 'MulterError', code: 'LIMIT_FILE_COUNT', message: 'raw count detail' }, 'Too many files uploaded'],
                [{ name: 'MulterError', code: 'LIMIT_UNEXPECTED_FILE', field: 'evil\r\n<script>alert(1)</script>' }, 'Unexpected upload field'],
                [{ name: 'MulterError', code: 'LIMIT_UNEXPECTED_FILE', field: Symbol('boom') }, 'Unexpected upload field'],
                [{ name: 'MulterError', code: 'UNKNOWN_MULTER_CODE', message: 'internal multer disk path /var/tmp' }, 'File upload error'],
                [{ name: 'MulterError', code: 'toString', message: 'proto trick' }, 'File upload error']
            ]) {
                const res = invokeErrorHandler(errorHandler, { ...multerErr, errors: [{ leak: true }] });
                assert.equal(res.statusCode, 400);
                assert.equal(res.body.message, expectedMsg);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'errors'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'stack'), false);
            }

            // 5. MySQL 4xx errors -> safe client message, raw SQL/code preserved only in server logs
            const mysqlCases = [
                [{ code: 'ER_DUP_ENTRY', message: "Duplicate entry 'a@b.com' for key 'users.email'" }, 409, 'Duplicate entry: Record already exists'],
                [{ code: 'ER_NO_REFERENCED_ROW_2', message: 'FK fail on categories' }, 400, 'Invalid reference: Referenced record does not exist'],
                [{ code: 'ER_NO_REFERENCED_ROW', message: 'FK fail' }, 400, 'Invalid reference: Referenced record does not exist'],
                [{ code: 'ER_ROW_IS_REFERENCED_2', message: 'Row referenced by order_items' }, 400, 'Cannot delete or update: Record is currently in use by other data'],
                [{ code: 'ER_CHECK_CONSTRAINT_VIOLATED', message: 'chk_qty violated' }, 400, 'Data validation failed: Database constraint violated'],
                [{ errno: 3819, message: 'Check constraint chk_price violated' }, 400, 'Data validation failed: Database constraint violated'],
                [{ code: 'ER_DATA_TOO_LONG', message: "Data too long for column 'secret_col' at row 1" }, 400, 'Input value is too long for one of the fields'],
                [{ errno: 1406, message: "Data too long for column 'notes'" }, 400, 'Input value is too long for one of the fields']
            ];
            for (const [mysqlErr, expectedStatus, expectedMsg] of mysqlCases) {
                logMock.mock.resetCalls();
                const res = invokeErrorHandler(errorHandler, { ...mysqlErr, errors: [{ leak: true }] });
                assert.equal(res.statusCode, expectedStatus);
                assert.equal(res.body.message, expectedMsg);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'errors'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'stack'), false);
                assert.equal(logMock.mock.callCount(), 1);
                assert.ok(
                    logMock.mock.calls[0].arguments[0].includes(mysqlErr.message),
                    'Server log should retain raw MySQL diagnostic detail'
                );
            }
        });
    });

    it('safely handles null/primitive/null-proto errors, statusCode boundaries, minimal req, and res.headersSent delegation', async (t) => {
        const logMock = t.mock.method(logger, 'error', () => {});

        await withNodeEnv(undefined, ({ errorHandler }) => {
            // 1. null / undefined / primitive / null-prototype error does not crash errorHandler
            for (const weirdErr of [null, undefined, 'string-error', 42, Object.create(null)]) {
                const res = invokeErrorHandler(errorHandler, weirdErr);
                assert.equal(res.statusCode, 500);
                assert.equal(res.body.message, 'Internal Server Error');
                assert.equal(Object.prototype.hasOwnProperty.call(res.body, 'stack'), false);
            }

            // 2. Exact statusCode boundaries (400..599 valid; outside/non-integer normalize to 500)
            for (const badStatus of [-1, 0, 200, 302, 399, 400.5, 600, 999, '500', NaN, Infinity]) {
                const res = invokeErrorHandler(errorHandler, {
                    statusCode: badStatus,
                    isOperational: true,
                    message: 'secret detail'
                });
                assert.equal(res.statusCode, 500, `Expected 500 for statusCode=${String(badStatus)}`);
                assert.equal(res.body.message, 'Internal Server Error');
            }
            for (const validClientStatus of [400, 499]) {
                const res = invokeErrorHandler(errorHandler, new ApiError(validClientStatus, 'Client boundary ok'));
                assert.equal(res.statusCode, validClientStatus);
                assert.equal(res.body.message, 'Client boundary ok');
            }
            for (const validServerStatus of [500, 599]) {
                const res = invokeErrorHandler(errorHandler, new ApiError(validServerStatus, 'Secret boundary'));
                assert.equal(res.statusCode, validServerStatus);
                assert.equal(res.body.message, 'Internal Server Error');
            }

            // 3. Minimal / undefined req falls back safely without throwing
            logMock.mock.resetCalls();
            invokeErrorHandler(errorHandler, new Error('no req'), { req: undefined });
            assert.equal(logMock.mock.calls[0].arguments[0], '[500 Server Error] UNKNOWN :');

            logMock.mock.resetCalls();
            invokeErrorHandler(errorHandler, new Error('url only'), { req: { url: '/raw-path' } });
            assert.equal(logMock.mock.calls[0].arguments[0], '[500 Server Error] UNKNOWN /raw-path:');

            // 4. If headers are already sent, log server-side and delegate to Express default handler via next(err)
            logMock.mock.resetCalls();
            const streamErr = new Error('Mid-stream PDF failure');
            const delegated = invokeErrorHandler(errorHandler, streamErr, { headersSent: true });
            assert.equal(delegated.forwardedToNext, streamErr);
            assert.equal(delegated.statusCode, null);
            assert.equal(delegated.body, null);
            assert.equal(logMock.mock.callCount(), 1);
            assert.equal(logMock.mock.calls[0].arguments[0], '[Headers Sent Error] GET /api/orders:');
        });
    });

    it('integrates end-to-end with Express 5 HTTP pipeline under unset NODE_ENV (fail-closed) and NODE_ENV=development', async (t) => {
        t.mock.method(logger, 'error', () => {});
        t.mock.method(console, 'error', () => {});

        const buildTestApp = (env, errorHandler) => {
            const app = express();
            app.set('env', env.nodeEnv === 'development' ? 'development' : 'production');
            app.use(express.json({ limit: '50b' }));

            app.get('/sync-boom', () => {
                throw new Error('sync secret stack boom');
            });
            app.get('/async-boom', async () => {
                throw new Error('async secret stack boom');
            });
            app.post('/echo', (req, res) => {
                res.json({ ok: true, body: req.body });
            });
            app.get('/bad-request', (req, res, next) => {
                next(ApiError.badRequest('Invalid input', [{ field: 'name', message: 'Required' }]));
            });
            app.get('/mid-stream', (req, res, next) => {
                res.status(200);
                res.setHeader('Content-Type', 'text/plain');
                res.write('partial-chunk');
                res.flushHeaders();
                next(new Error('stream aborted'));
            });

            app.use(notFound);
            app.use(errorHandler);
            return app;
        };

        // A. Unset NODE_ENV -> fail-closed across sync, async, real body-parser 400/413, 4xx ApiError, 404, and mid-stream
        await withNodeEnv(undefined, async ({ env, errorHandler }) => {
            const app = buildTestApp(env, errorHandler);
            assert.equal(app.get('env'), 'production');
            const { server, baseUrl } = await listenOnLoopback(app);

            try {
                // Sync throw
                const syncRes = await fetch(`${baseUrl}/sync-boom`);
                assert.equal(syncRes.status, 500);
                assert.match(syncRes.headers.get('content-type') || '', /application\/json/);
                const syncBody = await syncRes.json();
                assert.deepEqual(syncBody, { success: false, message: 'Internal Server Error' });

                // Async rejection (Express 5 native promise rejection handling)
                const asyncRes = await fetch(`${baseUrl}/async-boom`);
                assert.equal(asyncRes.status, 500);
                const asyncBody = await asyncRes.json();
                assert.deepEqual(asyncBody, { success: false, message: 'Internal Server Error' });

                // Real express.json() malformed JSON -> 400 without stack
                const badJsonRes = await fetch(`${baseUrl}/echo`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{"broken": '
                });
                assert.equal(badJsonRes.status, 400);
                const badJsonBody = await badJsonRes.json();
                assert.deepEqual(badJsonBody, { success: false, message: 'Invalid JSON payload format' });

                // Real express.json({ limit: '50b' }) -> 413 without stack
                const bigRes = await fetch(`${baseUrl}/echo`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ data: 'x'.repeat(200) })
                });
                assert.equal(bigRes.status, 413);
                const bigBody = await bigRes.json();
                assert.deepEqual(bigBody, { success: false, message: 'Request payload is too large' });

                // Operational ApiError -> 400 with field errors and no stack
                const apiErrRes = await fetch(`${baseUrl}/bad-request`);
                assert.equal(apiErrRes.status, 400);
                const apiErrBody = await apiErrRes.json();
                assert.deepEqual(apiErrBody, {
                    success: false,
                    message: 'Invalid input',
                    errors: [{ field: 'name', message: 'Required' }]
                });

                // notFound -> errorHandler -> 404 without stack
                const notFoundRes = await fetch(`${baseUrl}/does-not-exist`);
                assert.equal(notFoundRes.status, 404);
                const notFoundBody = await notFoundRes.json();
                assert.equal(notFoundBody.success, false);
                assert.equal(Object.prototype.hasOwnProperty.call(notFoundBody, 'stack'), false);

                // Mid-stream error after headersSent delegates cleanly without crashing server
                let streamEndedSafely = false;
                try {
                    const streamRes = await fetch(`${baseUrl}/mid-stream`);
                    await streamRes.text();
                    streamEndedSafely = true;
                } catch {
                    // Express finalhandler destroys the socket after headers are sent
                    streamEndedSafely = true;
                }
                assert.equal(streamEndedSafely, true);
            } finally {
                await closeServer(server);
            }
        });

        // B. Explicit NODE_ENV=development -> exposes message & stack on 500 and 404
        await withNodeEnv('development', async ({ env, errorHandler }) => {
            const app = buildTestApp(env, errorHandler);
            assert.equal(app.get('env'), 'development');
            const { server, baseUrl } = await listenOnLoopback(app);

            try {
                const asyncRes = await fetch(`${baseUrl}/async-boom`);
                assert.equal(asyncRes.status, 500);
                const asyncBody = await asyncRes.json();
                assert.equal(asyncBody.success, false);
                assert.equal(asyncBody.message, 'async secret stack boom');
                assert.equal(typeof asyncBody.stack, 'string');
                assert.ok(asyncBody.stack.includes('async secret stack boom'));

                const notFoundRes = await fetch(`${baseUrl}/missing-dev-route`);
                assert.equal(notFoundRes.status, 404);
                const notFoundBody = await notFoundRes.json();
                assert.equal(typeof notFoundBody.stack, 'string');
            } finally {
                await closeServer(server);
            }
        });
    });
});
