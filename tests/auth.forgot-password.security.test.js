const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');

// Save original environment & dotenv.config so tests never read real .env secrets
const originalDotenvConfig = dotenv.config;
const originalNodeEnv = process.env.NODE_ENV;
const originalJwtSecret = process.env.JWT_SECRET;

// Bootstrap modules in an explicit non-production ('development') environment
// with dotenv.config stubbed out to prevent loading real .env values.
dotenv.config = () => ({ parsed: {} });
process.env.JWT_SECRET = 'test-only-jwt-secret-placeholder';
process.env.NODE_ENV = 'development';

const env = require('../src/config/env.config');
const authModel = require('../src/modules/auth/auth.model');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');
const mailer = require('../src/utils/mailer.util');
const authService = require('../src/modules/auth/auth.service');
const authController = require('../src/modules/auth/auth.controller');

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
    } else {
        process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalJwtSecret === undefined) {
        delete process.env.JWT_SECRET;
    } else {
        process.env.JWT_SECRET = originalJwtSecret;
    }
});

const stubActiveUserDependencies = (t, user) => {
    let sentMailPayload = null;

    t.mock.method(authModel, 'findUserByEmail', async (email) =>
        email === user.email ? user : null
    );
    t.mock.method(authModel, 'findLatestResetByEmail', async () => null);
    t.mock.method(authModel, 'createPasswordReset', async () => 101);
    t.mock.method(authModel, 'invalidatePreviousResets', async () => undefined);
    t.mock.method(authModel, 'deletePasswordResetById', async () => undefined);
    t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
    const sendOtpMock = t.mock.method(mailer, 'sendResetPasswordOtp', async (payload) => {
        sentMailPayload = payload;
        return { messageId: 'mock-message-id' };
    });

    return {
        sendOtpMock,
        getSentMailPayload: () => sentMailPayload
    };
};

describe('Critical Finding #1: Forgot-password OTP exposure & fail-closed NODE_ENV', () => {
    describe('authService.forgotPassword (non-production environment)', () => {
        it('does not leak devOtp or any OTP value in the returned object while still emailing the OTP', async (t) => {
            assert.equal(env.nodeEnv, 'development', 'Precondition: test must exercise non-production env');

            const activeUser = {
                id: 7,
                name: 'Barista User',
                email: 'active-dev-leak-check@example.com',
                is_active: true
            };
            const { sendOtpMock, getSentMailPayload } = stubActiveUserDependencies(t, activeUser);

            const result = await authService.forgotPassword({
                email: activeUser.email,
                ipAddress: '127.0.0.1'
            });

            // Mailer must still be called with a 6-digit OTP
            assert.equal(sendOtpMock.mock.callCount(), 1);
            const mailPayload = getSentMailPayload();
            assert.equal(mailPayload.to, activeUser.email);
            assert.match(mailPayload.otp, /^\d{6}$/);

            // Returned object must NEVER contain devOtp or the OTP value
            assert.equal(Object.prototype.hasOwnProperty.call(result, 'devOtp'), false);
            assert.equal(JSON.stringify(result).includes(mailPayload.otp), false);
            assert.deepEqual(result, {
                message: 'OTP has been sent to your email'
            });
        });

        it('returns the exact same response shape and keys for an existing active user and a non-existent email (anti-enumeration)', async (t) => {
            assert.equal(env.nodeEnv, 'development', 'Precondition: test must exercise non-production env');

            const activeUser = {
                id: 8,
                name: 'Cashier User',
                email: 'uniform-active@example.com',
                is_active: true
            };
            stubActiveUserDependencies(t, activeUser);

            const existingUserResult = await authService.forgotPassword({
                email: activeUser.email,
                ipAddress: '127.0.0.1'
            });

            const nonExistentUserResult = await authService.forgotPassword({
                email: 'uniform-nonexistent@example.com',
                ipAddress: '127.0.0.1'
            });

            assert.deepEqual(Object.keys(existingUserResult), ['message']);
            assert.deepEqual(Object.keys(nonExistentUserResult), ['message']);
            assert.deepEqual(existingUserResult, {
                message: 'OTP has been sent to your email'
            });
            assert.deepEqual(existingUserResult, nonExistentUserResult);
        });
    });

    describe('authController.forgotPassword', () => {
        it('does not serialize devOtp in res.json even if authService returns devOtp', async (t) => {
            t.mock.method(authService, 'forgotPassword', async () => ({
                message: 'OTP has been sent to your email',
                devOtp: '654321'
            }));

            const req = {
                body: { email: 'controller-unit@example.com' },
                ip: '127.0.0.1',
                socket: { remoteAddress: '127.0.0.1' }
            };
            let statusCode = null;
            let jsonPayload = null;
            const res = {
                status(code) {
                    statusCode = code;
                    return this;
                },
                json(payload) {
                    jsonPayload = payload;
                    return this;
                }
            };
            let forwardedError = null;
            const next = (err) => {
                forwardedError = err;
            };

            await authController.forgotPassword(req, res, next);

            assert.equal(forwardedError, null);
            assert.equal(statusCode, 200);
            assert.equal(Object.prototype.hasOwnProperty.call(jsonPayload, 'devOtp'), false);
            assert.equal(JSON.stringify(jsonPayload).includes('654321'), false);
            assert.deepEqual(jsonPayload, {
                success: true,
                message: 'OTP has been sent to your email'
            });
        });

        it('does not expose OTP in HTTP JSON response when integrated with real authService in development mode', async (t) => {
            assert.equal(env.nodeEnv, 'development', 'Precondition: test must exercise non-production env');

            const activeUser = {
                id: 9,
                name: 'Owner User',
                email: 'controller-integration@example.com',
                is_active: true
            };
            const { getSentMailPayload } = stubActiveUserDependencies(t, activeUser);

            const req = {
                body: { email: activeUser.email },
                ip: '127.0.0.1',
                socket: { remoteAddress: '127.0.0.1' }
            };
            let statusCode = null;
            let jsonPayload = null;
            const res = {
                status(code) {
                    statusCode = code;
                    return this;
                },
                json(payload) {
                    jsonPayload = payload;
                    return this;
                }
            };
            let forwardedError = null;
            const next = (err) => {
                forwardedError = err;
            };

            await authController.forgotPassword(req, res, next);

            const mailPayload = getSentMailPayload();
            assert.equal(forwardedError, null);
            assert.equal(statusCode, 200);
            assert.match(mailPayload.otp, /^\d{6}$/);
            assert.equal(Object.prototype.hasOwnProperty.call(jsonPayload, 'devOtp'), false);
            assert.equal(JSON.stringify(jsonPayload).includes(mailPayload.otp), false);
            assert.deepEqual(jsonPayload, {
                success: true,
                message: 'OTP has been sent to your email'
            });
        });
    });

    describe('env.config.js fail-closed default', () => {
        it('defaults env.nodeEnv to "production" when NODE_ENV is unset', () => {
            const envConfigPath = require.resolve('../src/config/env.config');
            const cachedEnvConfig = require.cache[envConfigPath];
            const prevNodeEnv = process.env.NODE_ENV;
            const prevJwtSecret = process.env.JWT_SECRET;
            const prevDotenvConfig = dotenv.config;

            try {
                // Ensure dotenv cannot repopulate NODE_ENV from a local .env file
                dotenv.config = () => ({ parsed: {} });
                delete process.env.NODE_ENV;
                process.env.JWT_SECRET = 'test-only-jwt-secret-placeholder';

                delete require.cache[envConfigPath];
                const reloadedEnv = require('../src/config/env.config');

                assert.equal(reloadedEnv.nodeEnv, 'production');
            } finally {
                dotenv.config = prevDotenvConfig;
                if (prevNodeEnv === undefined) {
                    delete process.env.NODE_ENV;
                } else {
                    process.env.NODE_ENV = prevNodeEnv;
                }
                if (prevJwtSecret === undefined) {
                    delete process.env.JWT_SECRET;
                } else {
                    process.env.JWT_SECRET = prevJwtSecret;
                }
                if (cachedEnvConfig) {
                    require.cache[envConfigPath] = cachedEnvConfig;
                }
            }
        });
    });

    describe('.env.example security hygiene', () => {
        it('explicitly defines NODE_ENV=production', () => {
            const envExamplePath = path.join(__dirname, '..', '.env.example');
            const content = fs.readFileSync(envExamplePath, 'utf8').replace(/\r\n/g, '\n');

            assert.match(
                content,
                /^NODE_ENV=production$/m,
                '.env.example must explicitly declare NODE_ENV=production'
            );
        });
    });
});
