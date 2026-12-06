const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const dotenv = require('dotenv');

// Stub dotenv.config so tests never read local .env secrets
const originalDotenvConfig = dotenv.config;
const originalJwtSecret = process.env.JWT_SECRET;
const originalNodeEnv = process.env.NODE_ENV;

dotenv.config = () => ({ parsed: {} });
process.env.JWT_SECRET = 'test-only-jwt-secret-placeholder';
process.env.NODE_ENV = 'test';

const { connection: pool } = require('../src/config/db.config');
const { authenticate } = require('../src/middlewares/authenticate');
const validate = require('../src/middlewares/validate');
const { passwordActionLimiter, clearApprovalFailures } = require('../src/middlewares/rate-limiter');
const settingRoutes = require('../src/modules/settings/setting.route');
const { clearDataSchema, VALID_CLEAR_TARGETS } = require('../src/modules/settings/setting.validation');
const settingController = require('../src/modules/settings/setting.controller');
const settingService = require('../src/modules/settings/setting.service');
const settingModel = require('../src/modules/settings/setting.model');
const authModel = require('../src/modules/auth/auth.model');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

const OWNER_PASSWORD = 'OwnerClearData#2026!';
const OWNER_PASSWORD_HASH = bcrypt.hashSync(OWNER_PASSWORD, 4);

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalJwtSecret === undefined) {
        delete process.env.JWT_SECRET;
    } else {
        process.env.JWT_SECRET = originalJwtSecret;
    }
    if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
    } else {
        process.env.NODE_ENV = originalNodeEnv;
    }
});

const runValidate = (schema, opts = {}) => {
    const body = Object.prototype.hasOwnProperty.call(opts, 'body') ? opts.body : {};
    const query = Object.prototype.hasOwnProperty.call(opts, 'query') ? opts.query : {};
    const params = Object.prototype.hasOwnProperty.call(opts, 'params') ? opts.params : {};

    const req = { body, params };
    Object.defineProperty(req, 'query', {
        value: query,
        writable: true,
        enumerable: true,
        configurable: true
    });

    let capturedError = null;
    validate(schema)(req, {}, (err) => {
        capturedError = err || null;
    });
    return { req, error: capturedError };
};

const stubNoDbFallback = (t) => {
    const clearMock = t.mock.method(settingModel, 'clearSystemData', async () => ({
        clearedTables: ['audit_logs'],
        removedProductImages: []
    }));
    const userLookupMock = t.mock.method(authModel, 'findUserByIdWithPassword', async () => {
        throw new Error('AUTH_DB_SHOULD_NOT_BE_CALLED');
    });
    const auditMock = t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
    return { clearMock, userLookupMock, auditMock };
};

describe('Critical Finding #2: /api/settings/clear-data hardening & canonical contract', () => {
    describe('Route contract (setting.route.js)', () => {
        it('registers only POST /settings/clear-data with full ordered security middleware stack', () => {
            const clearDataLayers = settingRoutes.stack.filter(
                (layer) => layer.route && layer.route.path === '/settings/clear-data'
            );

            assert.equal(clearDataLayers.length, 1, 'Expected exactly one route registration for /settings/clear-data');

            const registeredMethods = clearDataLayers.flatMap((layer) =>
                Object.keys(layer.route.methods).filter((m) => layer.route.methods[m])
            );
            assert.deepEqual(registeredMethods, ['post']);

            const routeHandles = clearDataLayers[0].route.stack.map((s) => s.handle);
            assert.equal(routeHandles.length, 5, 'Expected authenticate -> authorize -> rateLimit -> validate -> controller');
            assert.equal(routeHandles[0], authenticate, 'Middleware[0] must be authenticate');
            assert.equal(routeHandles[2], passwordActionLimiter, 'Middleware[2] must be passwordActionLimiter');
            assert.equal(routeHandles[4], settingController.clearData, 'Middleware[4] must be settingController.clearData');

            // Verify authorize('OWNER') middleware rejects STAFF with 403 and allows OWNER
            const authorizeMw = routeHandles[1];
            let staffErr = null;
            authorizeMw({ user: { id: 2, role: 'STAFF' } }, {}, (err) => {
                staffErr = err || null;
            });
            assert.ok(staffErr, 'authorize middleware must reject STAFF');
            assert.equal(staffErr.statusCode, 403);

            let ownerErr = null;
            authorizeMw({ user: { id: 1, role: 'OWNER' } }, {}, (err) => {
                ownerErr = err || null;
            });
            assert.equal(ownerErr, null, 'authorize middleware must allow OWNER');

            // Verify validate(clearDataSchema) middleware rejects empty body with 400
            const validateMw = routeHandles[3];
            let validationErr = null;
            validateMw({ body: {}, query: {}, params: {} }, {}, (err) => {
                validationErr = err || null;
            });
            assert.ok(validationErr, 'validate middleware must reject empty body');
            assert.equal(validationErr.statusCode, 400);
        });
    });

    describe('Boundary validation (clearDataSchema)', () => {
        it('rejects undefined body (Express 5 bodyless POST) and empty {} body', () => {
            const undefinedBody = runValidate(clearDataSchema, { body: undefined });
            assert.ok(undefinedBody.error, 'Undefined body must fail validation');
            assert.equal(undefinedBody.error.statusCode, 400);

            const emptyBody = runValidate(clearDataSchema, { body: {} });
            assert.ok(emptyBody.error, 'Empty body must fail validation');
            assert.equal(emptyBody.error.statusCode, 400);
        });

        it('rejects missing targets even when confirm and owner_password are valid (both alone and with query targets)', () => {
            const missingTargetsOnly = runValidate(clearDataSchema, {
                body: {
                    confirm: 'CLEAR_DATA',
                    owner_password: OWNER_PASSWORD
                }
            });
            assert.ok(missingTargetsOnly.error, 'Missing targets must fail validation rather than defaulting to ALL');
            assert.equal(missingTargetsOnly.error.statusCode, 400);

            const queryOnlyTargets = runValidate(clearDataSchema, {
                body: {
                    confirm: 'CLEAR_DATA',
                    owner_password: OWNER_PASSWORD
                },
                query: { targets: 'ALL', target: 'ALL' }
            });
            assert.ok(queryOnlyTargets.error, 'Query-string targets must not satisfy body targets requirement');
            assert.equal(queryOnlyTargets.error.statusCode, 400);
        });

        it('rejects missing or incorrect confirmation phrase', () => {
            const missingConfirm = runValidate(clearDataSchema, {
                body: {
                    targets: ['AUDIT_LOGS'],
                    owner_password: OWNER_PASSWORD
                }
            });
            assert.ok(missingConfirm.error);
            assert.equal(missingConfirm.error.statusCode, 400);

            const wrongConfirm = runValidate(clearDataSchema, {
                body: {
                    targets: ['AUDIT_LOGS'],
                    confirm: 'YES',
                    owner_password: OWNER_PASSWORD
                }
            });
            assert.ok(wrongConfirm.error);
            assert.equal(wrongConfirm.error.statusCode, 400);
        });

        it('rejects invalid, empty, non-array, duplicate, oversized, and ALL-combined targets', () => {
            const invalidCases = [
                { label: 'empty array', targets: [] },
                { label: 'string instead of array', targets: 'ALL' },
                { label: 'unknown allowlist target', targets: ['USERS'] },
                { label: 'mixed blank target', targets: ['AUDIT_LOGS', ''] },
                { label: 'case-insensitive duplicate', targets: ['ORDERS', 'orders'] },
                { label: 'ALL combined with subset', targets: ['ALL', 'ORDERS'] },
                { label: 'exceeds max target count', targets: [...VALID_CLEAR_TARGETS, 'ORDERS'] }
            ];

            for (const testCase of invalidCases) {
                const { error } = runValidate(clearDataSchema, {
                    body: {
                        targets: testCase.targets,
                        confirm: 'CLEAR_DATA',
                        owner_password: OWNER_PASSWORD
                    }
                });
                assert.ok(error, `Expected validation error for ${testCase.label}`);
                assert.equal(error.statusCode, 400, `Expected 400 for ${testCase.label}`);
            }
        });

        it('rejects missing, empty, or oversized (>128 chars) owner_password', () => {
            const missingPassword = runValidate(clearDataSchema, {
                body: { targets: ['AUDIT_LOGS'], confirm: 'CLEAR_DATA' }
            });
            assert.ok(missingPassword.error);
            assert.equal(missingPassword.error.statusCode, 400);

            const emptyPassword = runValidate(clearDataSchema, {
                body: { targets: ['AUDIT_LOGS'], confirm: 'CLEAR_DATA', owner_password: '' }
            });
            assert.ok(emptyPassword.error);
            assert.equal(emptyPassword.error.statusCode, 400);

            const oversizedPassword = runValidate(clearDataSchema, {
                body: { targets: ['AUDIT_LOGS'], confirm: 'CLEAR_DATA', owner_password: 'a'.repeat(129) }
            });
            assert.ok(oversizedPassword.error);
            assert.equal(oversizedPassword.error.statusCode, 400);
        });

        it('accepts valid canonical subset targets and explicit ALL target without stripping confirm or owner_password', () => {
            const subsetRes = runValidate(clearDataSchema, {
                body: {
                    targets: ['orders', 'audit_logs'],
                    confirm: 'CLEAR_DATA',
                    owner_password: OWNER_PASSWORD
                }
            });
            assert.equal(subsetRes.error, null);
            assert.deepEqual(subsetRes.req.body, {
                targets: ['ORDERS', 'AUDIT_LOGS'],
                confirm: 'CLEAR_DATA',
                owner_password: OWNER_PASSWORD
            });

            const explicitAllRes = runValidate(clearDataSchema, {
                body: {
                    targets: ['all'],
                    confirm: 'CLEAR_DATA',
                    owner_password: OWNER_PASSWORD
                }
            });
            assert.equal(explicitAllRes.error, null);
            assert.deepEqual(explicitAllRes.req.body, {
                targets: ['ALL'],
                confirm: 'CLEAR_DATA',
                owner_password: OWNER_PASSWORD
            });
        });
    });

    describe('Controller boundary (settingController.clearData)', () => {
        it('ignores req.query targets even when req.body.targets is absent', async (t) => {
            let capturedArgs = null;
            t.mock.method(settingService, 'clearData', async (args) => {
                capturedArgs = args;
                return { targets: [], cleared_tables: [] };
            });

            const req = {
                body: {
                    confirm: 'CLEAR_DATA',
                    owner_password: OWNER_PASSWORD
                },
                query: {
                    targets: 'ALL',
                    target: 'ALL'
                },
                user: { id: 1, role: 'OWNER' },
                ip: '127.0.0.1',
                socket: { remoteAddress: '127.0.0.1' }
            };
            const res = {
                status() {
                    return this;
                },
                json() {
                    return this;
                }
            };
            let nextErr = null;

            await settingController.clearData(req, res, (err) => {
                nextErr = err;
            });

            assert.equal(nextErr, null);
            assert.equal(capturedArgs.targets, undefined, 'Controller must never fall back to req.query.targets');
            assert.equal(capturedArgs.confirm, 'CLEAR_DATA');
            assert.equal(capturedArgs.ownerPassword, OWNER_PASSWORD);
        });

        it('forwards canonical req.body fields and ignores req.query', async (t) => {
            let capturedArgs = null;
            t.mock.method(settingService, 'clearData', async (args) => {
                capturedArgs = args;
                return { targets: ['AUDIT_LOGS'], cleared_tables: ['audit_logs'] };
            });

            const req = {
                body: {
                    targets: ['AUDIT_LOGS'],
                    confirm: 'CLEAR_DATA',
                    owner_password: OWNER_PASSWORD
                },
                query: { targets: 'ALL' },
                user: { id: 1, role: 'OWNER' },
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
            let nextErr = null;

            await settingController.clearData(req, res, (err) => {
                nextErr = err;
            });

            assert.equal(nextErr, null);
            assert.equal(statusCode, 200);
            assert.equal(jsonPayload.success, true);
            assert.deepEqual(capturedArgs, {
                targets: ['AUDIT_LOGS'],
                confirm: 'CLEAR_DATA',
                ownerPassword: OWNER_PASSWORD,
                userId: 1,
                ipAddress: '127.0.0.1'
            });
        });

        it('handles undefined req.body without TypeError and forwards service errors to next(err)', async (t) => {
            let capturedArgs = null;
            t.mock.method(settingService, 'clearData', async (args) => {
                capturedArgs = args;
                const err = new Error('At least one valid target must be explicitly specified');
                err.statusCode = 400;
                throw err;
            });

            const res = {
                status() {
                    return this;
                },
                json() {
                    return this;
                }
            };
            let forwardedErr = null;
            await settingController.clearData(
                { body: undefined, user: { id: 1 }, ip: '127.0.0.1' },
                res,
                (err) => {
                    forwardedErr = err;
                }
            );

            assert.equal(capturedArgs.targets, undefined);
            assert.equal(capturedArgs.confirm, undefined);
            assert.equal(capturedArgs.ownerPassword, undefined);
            assert.ok(forwardedErr);
            assert.equal(forwardedErr.statusCode, 400);
        });
    });

    describe('Service fail-closed guards & owner re-authentication (settingService.clearData)', () => {
        it('rejects missing, empty, non-array, invalid, mixed-blank, non-string, and ALL-combined targets before DB auth lookup', async (t) => {
            const { clearMock, userLookupMock } = stubNoDbFallback(t);

            const invalidTargetInputs = [
                undefined,
                [],
                'ALL',
                ['USERS'],
                ['   '],
                ['AUDIT_LOGS', ''],
                [{ toString: () => 'ALL' }],
                ['ALL', 'ORDERS']
            ];

            for (const targets of invalidTargetInputs) {
                await assert.rejects(
                    () =>
                        settingService.clearData({
                            targets,
                            confirm: 'CLEAR_DATA',
                            ownerPassword: OWNER_PASSWORD,
                            userId: 901,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400
                );
            }

            assert.equal(clearMock.mock.callCount(), 0);
            assert.equal(userLookupMock.mock.callCount(), 0);
        });

        it('rejects missing or wrong confirmation phrase, missing/non-string password, and missing userId before DB lookup', async (t) => {
            const { clearMock, userLookupMock } = stubNoDbFallback(t);

            // Missing confirm
            await assert.rejects(
                () =>
                    settingService.clearData({
                        targets: ['AUDIT_LOGS'],
                        confirm: undefined,
                        ownerPassword: OWNER_PASSWORD,
                        userId: 902,
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400
            );

            // Wrong confirm
            await assert.rejects(
                () =>
                    settingService.clearData({
                        targets: ['AUDIT_LOGS'],
                        confirm: 'WRONG_PHRASE',
                        ownerPassword: OWNER_PASSWORD,
                        userId: 902,
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 400
            );

            // Missing or non-string ownerPassword
            for (const badPassword of [undefined, '', 123456]) {
                await assert.rejects(
                    () =>
                        settingService.clearData({
                            targets: ['AUDIT_LOGS'],
                            confirm: 'CLEAR_DATA',
                            ownerPassword: badPassword,
                            userId: 902,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 400
                );
            }

            // Missing userId -> 401
            await assert.rejects(
                () =>
                    settingService.clearData({
                        targets: ['AUDIT_LOGS'],
                        confirm: 'CLEAR_DATA',
                        ownerPassword: OWNER_PASSWORD,
                        userId: undefined,
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 401
            );

            assert.equal(clearMock.mock.callCount(), 0);
            assert.equal(userLookupMock.mock.callCount(), 0);
        });

        it('rejects wrong ownerPassword with 403, records failure audit log without password, and locks out after 5 failures', async (t) => {
            const userId = 903;
            t.after(() => clearApprovalFailures(`clear-data:${userId}`));

            const clearMock = t.mock.method(settingModel, 'clearSystemData', async () => ({
                clearedTables: ['audit_logs'],
                removedProductImages: []
            }));
            t.mock.method(authModel, 'findUserByIdWithPassword', async (id) => ({
                id,
                name: 'Shop Owner',
                email: 'owner@example.com',
                role: 'OWNER',
                is_active: true,
                password_hash: OWNER_PASSWORD_HASH
            }));
            const auditEntries = [];
            t.mock.method(auditLogsModel, 'insertAuditLog', async (entry) => {
                auditEntries.push(entry);
                return auditEntries.length;
            });

            for (let i = 0; i < 5; i += 1) {
                await assert.rejects(
                    () =>
                        settingService.clearData({
                            targets: ['AUDIT_LOGS'],
                            confirm: 'CLEAR_DATA',
                            ownerPassword: 'WrongPassword123',
                            userId,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 403
                );
            }

            // 6th attempt must be rate-limited with 429
            await assert.rejects(
                () =>
                    settingService.clearData({
                        targets: ['AUDIT_LOGS'],
                        confirm: 'CLEAR_DATA',
                        ownerPassword: OWNER_PASSWORD,
                        userId,
                        ipAddress: '127.0.0.1'
                    }),
                (err) => err.statusCode === 429
            );

            assert.equal(clearMock.mock.callCount(), 0);
            assert.equal(auditEntries.length, 5);
            assert.equal(auditEntries[0].action, 'CLEAR_SYSTEM_DATA_FAILED');
            assert.equal(JSON.stringify(auditEntries).includes('WrongPassword123'), false);
        });

        it('resets approval failure counter after a valid OWNER password succeeds', async (t) => {
            const userId = 906;
            t.after(() => clearApprovalFailures(`clear-data:${userId}`));

            t.mock.method(settingModel, 'clearSystemData', async () => ({
                clearedTables: ['audit_logs'],
                removedProductImages: []
            }));
            t.mock.method(authModel, 'findUserByIdWithPassword', async (id) => ({
                id,
                name: 'Shop Owner',
                email: 'owner@example.com',
                role: 'OWNER',
                is_active: true,
                password_hash: OWNER_PASSWORD_HASH
            }));
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            // 4 failures (below lockout threshold of 5)
            for (let i = 0; i < 4; i += 1) {
                await assert.rejects(
                    () =>
                        settingService.clearData({
                            targets: ['AUDIT_LOGS'],
                            confirm: 'CLEAR_DATA',
                            ownerPassword: 'WrongPassword123',
                            userId,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 403
                );
            }

            // 1 valid attempt must succeed and reset failure counter
            const ok = await settingService.clearData({
                targets: ['AUDIT_LOGS'],
                confirm: 'CLEAR_DATA',
                ownerPassword: OWNER_PASSWORD,
                userId,
                ipAddress: '127.0.0.1'
            });
            assert.deepEqual(ok.targets, ['AUDIT_LOGS']);

            // 4 more failures must all still return 403 (not 429), proving counter was reset
            for (let i = 0; i < 4; i += 1) {
                await assert.rejects(
                    () =>
                        settingService.clearData({
                            targets: ['AUDIT_LOGS'],
                            confirm: 'CLEAR_DATA',
                            ownerPassword: 'WrongPassword123',
                            userId,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 403
                );
            }
        });

        it('rejects non-OWNER, inactive OWNER, missing user, and null password_hash with 403', async (t) => {
            const clearMock = t.mock.method(settingModel, 'clearSystemData', async () => ({
                clearedTables: ['audit_logs'],
                removedProductImages: []
            }));
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

            const disallowedUsers = [
                { label: 'STAFF role', user: { id: 904, role: 'STAFF', is_active: true, password_hash: OWNER_PASSWORD_HASH } },
                { label: 'inactive OWNER', user: { id: 904, role: 'OWNER', is_active: false, password_hash: OWNER_PASSWORD_HASH } },
                { label: 'deleted/null user', user: null },
                { label: 'null password_hash', user: { id: 904, role: 'OWNER', is_active: true, password_hash: null } }
            ];

            let currentUser = null;
            t.mock.method(authModel, 'findUserByIdWithPassword', async () => currentUser);

            for (const testCase of disallowedUsers) {
                currentUser = testCase.user;
                await assert.rejects(
                    () =>
                        settingService.clearData({
                            targets: ['AUDIT_LOGS'],
                            confirm: 'CLEAR_DATA',
                            ownerPassword: OWNER_PASSWORD,
                            userId: 904,
                            ipAddress: '127.0.0.1'
                        }),
                    (err) => err.statusCode === 403,
                    `Expected 403 for ${testCase.label}`
                );
            }

            assert.equal(clearMock.mock.callCount(), 0);
        });

        it('verifies active OWNER password, executes clearSystemData for subset and explicit ALL, and never logs password', async (t) => {
            const userId = 905;
            t.after(() => clearApprovalFailures(`clear-data:${userId}`));

            const userLookupMock = t.mock.method(authModel, 'findUserByIdWithPassword', async (id) => ({
                id,
                name: 'Shop Owner',
                email: 'owner@example.com',
                role: 'OWNER',
                is_active: true,
                password_hash: OWNER_PASSWORD_HASH
            }));
            const clearedArgs = [];
            const clearMock = t.mock.method(settingModel, 'clearSystemData', async (targets) => {
                clearedArgs.push(targets);
                return {
                    clearedTables: targets.includes('ALL') ? ['orders', 'audit_logs'] : ['audit_logs'],
                    removedProductImages: []
                };
            });
            const auditEntries = [];
            t.mock.method(auditLogsModel, 'insertAuditLog', async (entry) => {
                auditEntries.push(entry);
                return auditEntries.length;
            });

            const subsetResult = await settingService.clearData({
                targets: ['audit_logs'],
                confirm: 'CLEAR_DATA',
                ownerPassword: OWNER_PASSWORD,
                userId,
                ipAddress: '10.0.0.5'
            });

            const allResult = await settingService.clearData({
                targets: ['all'],
                confirm: 'CLEAR_DATA',
                ownerPassword: OWNER_PASSWORD,
                userId,
                ipAddress: '10.0.0.5'
            });

            assert.equal(userLookupMock.mock.callCount(), 2);
            assert.equal(clearMock.mock.callCount(), 2);
            assert.deepEqual(clearedArgs, [['AUDIT_LOGS'], ['ALL']]);
            assert.deepEqual(subsetResult, {
                targets: ['AUDIT_LOGS'],
                cleared_tables: ['audit_logs']
            });
            assert.deepEqual(allResult, {
                targets: ['ALL'],
                cleared_tables: ['orders', 'audit_logs']
            });
            assert.equal(auditEntries.length, 2);
            assert.deepEqual(auditEntries[0], {
                userId,
                action: 'CLEAR_SYSTEM_DATA',
                tableName: 'settings',
                recordId: 1,
                details: {
                    targets: ['AUDIT_LOGS'],
                    cleared_tables: ['audit_logs']
                },
                ipAddress: '10.0.0.5'
            });
            assert.equal(JSON.stringify(auditEntries).includes(OWNER_PASSWORD), false);
        });
    });

    describe('Model fail-closed defense-in-depth (settingModel.clearSystemData)', () => {
        it('rejects missing, empty, non-array, invalid, mixed-blank, non-string, and ALL-combined targets before acquiring a DB connection', async (t) => {
            const connMock = t.mock.method(pool, 'getConnection', async () => {
                throw new Error('DB_SHOULD_NOT_BE_CALLED');
            });

            const invalidModelInputs = [
                undefined,
                [],
                'ALL',
                ['USERS'],
                ['   '],
                ['AUDIT_LOGS', ''],
                [{ toString: () => 'ALL' }],
                ['ALL', 'ORDERS']
            ];

            for (const input of invalidModelInputs) {
                await assert.rejects(
                    () => settingModel.clearSystemData(input),
                    (err) => err.statusCode === 400
                );
            }

            assert.equal(connMock.mock.callCount(), 0);
        });

        it('clears only the targeted table inside a transaction with DELETE FROM and never toggles FOREIGN_KEY_CHECKS', async (t) => {
            const executedSql = [];
            let began = false;
            let committed = false;
            let rollbackCount = 0;
            let released = false;
            t.mock.method(pool, 'getConnection', async () => ({
                async beginTransaction() {
                    began = true;
                },
                async query(sql) {
                    executedSql.push(sql.trim());
                    return [[]];
                },
                async commit() {
                    committed = true;
                },
                async rollback() {
                    rollbackCount += 1;
                },
                release() {
                    released = true;
                }
            }));

            const result = await settingModel.clearSystemData(['AUDIT_LOGS']);

            assert.deepEqual(result.clearedTables, ['audit_logs']);
            assert.equal(began, true);
            assert.equal(committed, true);
            assert.equal(rollbackCount, 0);
            assert.deepEqual(executedSql, ['DELETE FROM audit_logs']);
            assert.equal(released, true);
        });
    });
});
