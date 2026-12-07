const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const express = require('express');
const jwt = require('jsonwebtoken');
const dotenv = require('dotenv');

// Stub dotenv.config so tests never read real .env secrets
const originalDotenvConfig = dotenv.config;
const originalJwtSecret = process.env.JWT_SECRET;
const originalJwtExpiresIn = process.env.JWT_EXPIRES_IN;
const originalNodeEnv = process.env.NODE_ENV;

dotenv.config = () => ({ parsed: {} });
process.env.JWT_SECRET = 'test-only-c3-jwt-secret-placeholder';
delete process.env.JWT_EXPIRES_IN;
process.env.NODE_ENV = 'test';

const env = require('../src/config/env.config');
const dbConfig = require('../src/config/db.config');
const { connection: pool } = dbConfig;
const { authenticate } = require('../src/middlewares/authenticate');
const errorHandler = require('../src/middlewares/error-handler');
const authRoutes = require('../src/modules/auth/auth.route');
const authService = require('../src/modules/auth/auth.service');
const authModel = require('../src/modules/auth/auth.model');
const userService = require('../src/modules/users/user.service');
const userModel = require('../src/modules/users/user.model');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    if (originalJwtExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = originalJwtExpiresIn;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
});

const sha256 = (val) => crypto.createHash('sha256').update(val).digest('hex');

const createSqlMockConn = (queryHandler, { beginError = null, rollbackError = null, onEvent = null } = {}) => {
    const executed = [];
    let beginCount = 0;
    let commitCount = 0;
    let rollbackCount = 0;
    let releaseCount = 0;

    return {
        executed,
        get beginCount() { return beginCount; },
        get commitCount() { return commitCount; },
        get rollbackCount() { return rollbackCount; },
        get releaseCount() { return releaseCount; },
        async beginTransaction() {
            beginCount += 1;
            executed.push({ sql: 'BEGIN', params: [] });
            if (onEvent) onEvent('BEGIN');
            if (beginError) throw beginError;
        },
        async query(sql, params = []) {
            const normalized = String(sql).replace(/\s+/g, ' ').trim();
            executed.push({ sql: normalized, params });
            return queryHandler(normalized, params);
        },
        async commit() {
            commitCount += 1;
            executed.push({ sql: 'COMMIT', params: [] });
            if (onEvent) onEvent('COMMIT');
        },
        async rollback() {
            rollbackCount += 1;
            executed.push({ sql: 'ROLLBACK', params: [] });
            if (onEvent) onEvent('ROLLBACK');
            if (rollbackError) throw rollbackError;
        },
        release() {
            releaseCount += 1;
            if (onEvent) onEvent('RELEASE');
        }
    };
};

const assertOrdered = (sqls, matchers) => {
    let cursor = -1;
    for (const matcher of matchers) {
        const idx = sqls.findIndex((s, i) => i > cursor && (typeof matcher === 'string' ? s === matcher : matcher.test(s)));
        assert.ok(
            idx > cursor,
            `Expected SQL matching ${matcher} after index ${cursor}.\nActual SQL sequence:\n${sqls.join('\n')}`
        );
        cursor = idx;
    }
};

describe('Critical Finding C3: Auth Session Revocation, Refresh Rotation Locking & Password Reset Hardening', () => {
    describe('C3-Config & Schema: short JWT lifetime default & token_version column', () => {
        it('defaults env.jwt.expiresIn to "15m" when JWT_EXPIRES_IN is unset or blank and declares JWT_EXPIRES_IN=15m in .env.example', () => {
            const envConfigPath = require.resolve('../src/config/env.config');
            const cached = require.cache[envConfigPath];
            const prevExpires = process.env.JWT_EXPIRES_IN;
            try {
                delete process.env.JWT_EXPIRES_IN;
                delete require.cache[envConfigPath];
                assert.equal(require('../src/config/env.config').jwt.expiresIn, '15m');

                process.env.JWT_EXPIRES_IN = '   ';
                delete require.cache[envConfigPath];
                assert.equal(require('../src/config/env.config').jwt.expiresIn, '15m');

                process.env.JWT_EXPIRES_IN = '30m';
                delete require.cache[envConfigPath];
                assert.equal(require('../src/config/env.config').jwt.expiresIn, '30m');
            } finally {
                if (prevExpires === undefined) delete process.env.JWT_EXPIRES_IN;
                else process.env.JWT_EXPIRES_IN = prevExpires;
                if (cached) require.cache[envConfigPath] = cached;
            }

            const envExample = fs.readFileSync(path.join(__dirname, '../.env.example'), 'utf8').replace(/\r\n/g, '\n');
            assert.match(envExample, /^JWT_EXPIRES_IN=15m$/m);
        });

        it('defines users.token_version INT UNSIGNED NOT NULL DEFAULT 1 in db.sql and auto-migrates + fails fast in db.config.js', async (t) => {
            const dbSql = fs.readFileSync(path.join(__dirname, '../src/database/db.sql'), 'utf8');
            assert.match(dbSql, /token_version\s+INT\s+UNSIGNED\s+NOT\s+NULL\s+DEFAULT\s+1/i);

            // 1. Pre-C3 upgrade adds token_version AND purges plaintext password_resets.reset_token
            const upgradeConn = createSqlMockConn((sql) => {
                if (/SHOW COLUMNS FROM users LIKE 'token_version'/i.test(sql)) return [[]];
                return [{ affectedRows: 1 }];
            });
            await dbConfig.ensureAuthSecuritySchema(upgradeConn);
            assertOrdered(upgradeConn.executed.map((e) => e.sql), [
                /SHOW COLUMNS FROM users LIKE 'token_version'/i,
                /ALTER TABLE users ADD COLUMN token_version INT UNSIGNED NOT NULL DEFAULT 1/i,
                /UPDATE password_resets SET reset_token = NULL, is_used = TRUE WHERE reset_token IS NOT NULL/i
            ]);

            // 2. Already-migrated DB skips ALTER and reset_token purge
            const noopConn = createSqlMockConn((sql) => {
                if (/SHOW COLUMNS FROM users LIKE 'token_version'/i.test(sql)) return [[{ Field: 'token_version' }]];
                return [[]];
            });
            await dbConfig.ensureAuthSecuritySchema(noopConn);
            assert.equal(noopConn.executed.length, 1);

            // 3. connectDB runs ensureAuthSecuritySchema even if discount_codes check warns, fails startup on ALTER error, and always releases connection
            let exitCode = null;
            let activeConn = null;
            t.mock.method(process, 'exit', (code) => { exitCode = code; });
            t.mock.method(console, 'warn', () => {});
            t.mock.method(console, 'error', () => {});
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql) => {
                    if (/CREATE TABLE IF NOT EXISTS discount_codes/i.test(sql)) throw new Error('NON_FATAL_DISCOUNT_WARN');
                    if (/SHOW COLUMNS FROM users LIKE 'token_version'/i.test(sql)) return [[]];
                    if (/ALTER TABLE users ADD COLUMN token_version/i.test(sql)) throw new Error('ALTER_DENIED');
                    return [[]];
                });
                return activeConn;
            });

            await dbConfig.connectDB();
            assert.equal(exitCode, 1, 'connectDB must fail fast when users.token_version migration fails');
            assert.equal(activeConn.releaseCount, 1, 'connectDB must release connection in finally');
            assert.ok(activeConn.executed.some((e) => /ALTER TABLE users ADD COLUMN token_version/i.test(e.sql)));
        });
    });

    describe('C3-B: Immediate access token revocation via tv (token_version) & sid (refresh_tokens.id)', () => {
        it('loginUser re-verifies user under FOR UPDATE lock, stores SHA-256 refresh hash, embeds fresh tv + sid, and rejects concurrent password change or deactivation', async (t) => {
            const passwordHash = await bcrypt.hash('secret123', 4);
            let lockedRow = {
                id: 7,
                name: 'Owner',
                email: 'owner@cafe.local',
                password_hash: passwordHash,
                role: 'OWNER',
                is_active: 1,
                token_version: 4 // Bumped concurrently -> JWT must carry fresh locked tv=4
            };
            let savedHashParam = null;
            let activeConn = null;

            t.mock.method(authModel, 'findUserByEmail', async () => ({
                id: 7,
                name: 'Owner',
                email: 'owner@cafe.local',
                password_hash: passwordHash,
                role: 'OWNER',
                is_active: true,
                token_version: 3
            }));
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql, params) => {
                    if (/FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) {
                        return [lockedRow ? [lockedRow] : []];
                    }
                    if (/INSERT INTO refresh_tokens/i.test(sql)) {
                        savedHashParam = params[1];
                        return [{ insertId: 456 }];
                    }
                    return [{ affectedRows: 1 }];
                });
                return activeConn;
            });

            // 1. Happy path: embeds fresh locked tv=4 & sid=456, stores SHA-256 hash of refreshToken
            const res = await authService.loginUser({
                email: 'owner@cafe.local',
                password: 'secret123',
                userAgent: 'TestAgent',
                ipAddress: '127.0.0.1'
            });
            const decoded = jwt.verify(res.token, env.jwt.secret);
            assert.equal(decoded.id, 7);
            assert.equal(decoded.tv, 4);
            assert.equal(decoded.sid, 456);
            assert.equal(savedHashParam, sha256(res.refreshToken), 'Refresh token must be stored as SHA-256 hash');
            assert.notEqual(savedHashParam, res.refreshToken);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /UPDATE users SET last_login_at = NOW\(\) WHERE id = \?/i,
                /INSERT INTO refresh_tokens/i,
                'COMMIT'
            ]);

            // 2. Concurrent password change during bcrypt.compare -> 401, rollback, no refresh token saved
            lockedRow = { ...lockedRow, password_hash: 'different-hash-after-reset' };
            await assert.rejects(
                () => authService.loginUser({ email: 'owner@cafe.local', password: 'secret123', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 401
            );
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.commitCount, 0);
            assert.equal(activeConn.executed.some((e) => /INSERT INTO refresh_tokens/i.test(e.sql)), false);

            // 3. Concurrent deactivation during bcrypt.compare -> 403, rollback
            lockedRow = { ...lockedRow, password_hash: passwordHash, is_active: 0 };
            await assert.rejects(
                () => authService.loginUser({ email: 'owner@cafe.local', password: 'secret123', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 403
            );
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(activeConn.commitCount, 0);
        });

        it('authenticate rejects missing/malformed/coerced tv/sid/id claims before DB, validates [sessionId, userId] binding, and rejects revoked/expired/deactivated sessions', async (t) => {
            let dbRow = {
                id: 7,
                name: 'Owner',
                email: 'owner@cafe.local',
                role: 'OWNER',
                is_active: 1,
                token_version: 2,
                session_id: 55,
                session_revoked_at: null,
                session_expired: 0
            };
            const queries = [];
            t.mock.method(pool, 'query', async (sql, params) => {
                queries.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
                return [dbRow ? [dbRow] : []];
            });

            const runRawToken = async (rawToken) => {
                const req = { headers: rawToken === undefined ? {} : { authorization: rawToken } };
                let err = null;
                await authenticate(req, {}, (e) => { err = e || null; });
                return { err, req };
            };

            const runPayload = async (payload, options = { expiresIn: '15m' }) => {
                const token = jwt.sign(payload, env.jwt.secret, options);
                return runRawToken(`Bearer ${token}`);
            };

            // 1. Missing / non-Bearer Authorization -> 401 before DB
            assert.equal((await runRawToken(undefined)).err?.statusCode, 401);
            assert.equal((await runRawToken('Basic abc')).err?.statusCode, 401);

            // 2. Legacy / coerced / invalid / non-object JWT payloads -> 401 BEFORE querying DB
            const badPayloads = [
                { id: 7, role: 'OWNER' },
                { id: 7, tv: true, sid: 55 },
                { id: 7, tv: 2, sid: true },
                { id: true, tv: 2, sid: 55 },
                { id: 7, tv: '2', sid: 55 },
                { id: 7, tv: 2, sid: '55' },
                { id: 7, tv: [2], sid: 55 },
                { id: 7, tv: 1.5, sid: 55 },
                { id: 7, tv: 0, sid: 55 },
                { id: 7, tv: -1, sid: 55 },
                { id: 7, tv: 'abc', sid: 55 },
                { id: 7, tv: 1e21, sid: 55 }
            ];
            for (const bad of badPayloads) {
                const res = await runPayload(bad);
                assert.equal(res.err?.statusCode, 401, `Expected 401 for payload ${JSON.stringify(bad)}`);
            }
            // Non-object JWT string payload
            const nonObjToken = jwt.sign('null', env.jwt.secret);
            assert.equal((await runRawToken(`Bearer ${nonObjToken}`)).err?.statusCode, 401);
            assert.equal(queries.length, 0, 'Malformed/coerced JWT claims must be rejected before querying DB');

            // 3. Valid active session -> passes with 1 single DB query & exact [sessionId, userId] binding
            const ok = await runPayload({ id: 7, role: 'OWNER', tv: 2, sid: 55 });
            assert.equal(ok.err, null);
            assert.equal(ok.req.user.id, 7);
            assert.equal(ok.req.user.tokenVersion, 2);
            assert.equal(ok.req.user.sessionId, 55);
            assert.equal(queries.length, 1);
            assert.deepEqual(queries[0].params, [55, 7]);
            assert.match(queries[0].sql, /LEFT JOIN refresh_tokens/i);

            // 4. Stale tv, revoked sid, missing sid, expired sid, deleted user -> 401; deactivated -> 403
            assert.equal((await runPayload({ id: 7, role: 'OWNER', tv: 1, sid: 55 })).err?.statusCode, 401);

            dbRow = { ...dbRow, session_revoked_at: '2026-12-07 13:00:00' };
            assert.equal((await runPayload({ id: 7, role: 'OWNER', tv: 2, sid: 55 })).err?.statusCode, 401);

            dbRow = { ...dbRow, session_id: null, session_revoked_at: null };
            assert.equal((await runPayload({ id: 7, role: 'OWNER', tv: 2, sid: 55 })).err?.statusCode, 401);

            dbRow = { ...dbRow, session_id: 55, session_revoked_at: null, session_expired: 1 };
            assert.equal((await runPayload({ id: 7, role: 'OWNER', tv: 2, sid: 55 })).err?.statusCode, 401);

            dbRow = { ...dbRow, is_active: 0, session_expired: 0 };
            assert.equal((await runPayload({ id: 7, role: 'OWNER', tv: 2, sid: 55 })).err?.statusCode, 403);

            dbRow = null;
            assert.equal((await runPayload({ id: 7, role: 'OWNER', tv: 2, sid: 55 })).err?.statusCode, 401);

            // 5. NotBeforeError handled as 401 by errorHandler (never 500)
            const futureToken = jwt.sign({ id: 7, tv: 2, sid: 55 }, env.jwt.secret, { notBefore: '10m', expiresIn: '20m' });
            const nbfRes = await runRawToken(`Bearer ${futureToken}`);
            assert.equal(nbfRes.err?.name, 'NotBeforeError');
            let handledStatus = null;
            const fakeRes = { status: (c) => { handledStatus = c; return { json: () => {} }; } };
            errorHandler(nbfRes.err, { method: 'GET', originalUrl: '/api/auth/me' }, fakeRes, () => {});
            assert.equal(handledStatus, 401);
        });
    });

    describe('C3-A: Refresh Token Rotation FOR UPDATE Locking, Reuse Detection & Error Paths', () => {
        it('rotates atomically (users -> refresh_tokens FOR UPDATE), hashes new token, handles affectedRows=0 reuse fallback, and enforces all rejection paths', async (t) => {
            const rawToken = 'a'.repeat(80);
            const expectedHash = sha256(rawToken);
            let hintRow = { id: 10, user_id: 7, token_hash: expectedHash, revoked_at: null, is_expired: 0 };
            let lockedUser = { id: 7, name: 'Owner', email: 'o@cafe.local', role: 'OWNER', is_active: 1, token_version: 2 };
            let lockedToken = { id: 10, user_id: 7, token_hash: expectedHash, user_agent: 'UA', ip_address: '1.1.1.1', revoked_at: null, is_expired: 0, expires_at: new Date(Date.now() + 60000) };
            let revokeAffected = 1;
            let savedNewHash = null;
            let activeConn = null;
            const auditCalls = [];

            t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
                auditCalls.push(payload);
                return 1;
            });
            t.mock.method(pool, 'query', async (sql, params) => {
                assert.match(sql, /FROM refresh_tokens/i);
                assert.equal(params[0], expectedHash);
                return [hintRow ? [hintRow] : []];
            });
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql, params) => {
                    if (/FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [lockedUser ? [lockedUser] : []];
                    if (/FROM refresh_tokens WHERE token_hash = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [lockedToken ? [lockedToken] : []];
                    if (/UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE id = \? AND revoked_at IS NULL/i.test(sql)) {
                        return [{ affectedRows: revokeAffected }];
                    }
                    if (/INSERT INTO refresh_tokens/i.test(sql)) {
                        savedNewHash = params[1];
                        return [{ insertId: 99 }];
                    }
                    return [{ affectedRows: 1 }];
                });
                return activeConn;
            });

            // 1. Missing / non-string refreshToken & unknown hint -> 401 with 0 tx connections
            await assert.rejects(() => authService.refreshAccessToken({ refreshToken: null }), (e) => e.statusCode === 401);
            await assert.rejects(() => authService.refreshAccessToken({ refreshToken: 12345 }), (e) => e.statusCode === 401);
            hintRow = null;
            await assert.rejects(() => authService.refreshAccessToken({ refreshToken: rawToken }), (e) => e.statusCode === 401);
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. Happy path rotation -> strict lock order & SHA-256 hash stored
            hintRow = { id: 10, user_id: 7, token_hash: expectedHash, revoked_at: null, is_expired: 0 };
            const result = await authService.refreshAccessToken({ refreshToken: rawToken, userAgent: 'NewUA', ipAddress: '2.2.2.2' });
            const decoded = jwt.verify(result.token, env.jwt.secret);
            assert.equal(decoded.tv, 2);
            assert.equal(decoded.sid, 99);
            assert.equal(savedNewHash, sha256(result.refreshToken));
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /FROM refresh_tokens WHERE token_hash = \? LIMIT 1 FOR UPDATE/i,
                /UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE id = \? AND revoked_at IS NULL/i,
                /INSERT INTO refresh_tokens/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.releaseCount, 1);

            // 3. Token Reuse via revoked_at -> bumps token_version, revokes all, COMMITS, audits, throws 401
            lockedToken = { ...lockedToken, revoked_at: '2026-12-07 12:00:00' };
            await assert.rejects(
                () => authService.refreshAccessToken({ refreshToken: rawToken, userAgent: 'Attacker', ipAddress: '9.9.9.9' }),
                (err) => err.statusCode === 401 && /Suspicious activity|reused/i.test(err.message)
            );
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(auditCalls.length, 1);
            assert.equal(auditCalls[0].action, 'SECURITY_ALERT_TOKEN_REUSE');

            // 4. Token Reuse via conditional revoke affectedRows === 0 fallback -> COMMITS revoke-all & throws 401
            lockedToken = { ...lockedToken, revoked_at: null };
            revokeAffected = 0;
            await assert.rejects(
                () => authService.refreshAccessToken({ refreshToken: rawToken, ipAddress: '9.9.9.9' }),
                (err) => err.statusCode === 401 && /Suspicious activity|reused/i.test(err.message)
            );
            assert.equal(activeConn.commitCount, 1);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(auditCalls.length, 2);

            // 5. Expired token (DB flag is_expired=1 AND null-flag fallback with past expires_at) -> 401 & rollback
            revokeAffected = 1;
            lockedToken = { ...lockedToken, is_expired: 1 };
            await assert.rejects(() => authService.refreshAccessToken({ refreshToken: rawToken }), (e) => e.statusCode === 401 && /expired/i.test(e.message));
            assert.equal(activeConn.rollbackCount, 1);

            lockedToken = { ...lockedToken, is_expired: null, expires_at: new Date(Date.now() - 10000) };
            await assert.rejects(() => authService.refreshAccessToken({ refreshToken: rawToken }), (e) => e.statusCode === 401 && /expired/i.test(e.message));
            assert.equal(activeConn.rollbackCount, 1);

            // 6. Deactivated user -> 403 & rollback; missing/mismatched user -> 401 & rollback
            lockedToken = { ...lockedToken, is_expired: 0 };
            lockedUser = { ...lockedUser, is_active: 0 };
            await assert.rejects(() => authService.refreshAccessToken({ refreshToken: rawToken }), (e) => e.statusCode === 403);
            assert.equal(activeConn.rollbackCount, 1);

            lockedUser = { ...lockedUser, id: 999, is_active: 1 };
            await assert.rejects(() => authService.refreshAccessToken({ refreshToken: rawToken }), (e) => e.statusCode === 401);
            assert.equal(activeConn.rollbackCount, 1);
        });
    });

    describe('C3-B: Logout, Logout-All, Change-Password & Admin Session Revocation', () => {
        it('logoutUser validates input, revokes conditionally by SHA-256 hash, stays idempotent, and suppresses duplicate LOGOUT audit on concurrent race', async (t) => {
            const raw = 'z'.repeat(80);
            let found = { id: 22, user_id: 7, revoked_at: null };
            let revokeAffected = 1;
            const auditCalls = [];

            t.mock.method(auditLogsModel, 'insertAuditLog', async (p) => { auditCalls.push(p); return 1; });
            const queryMock = t.mock.method(pool, 'query', async (sql, params) => {
                if (/FROM refresh_tokens/i.test(sql)) {
                    assert.equal(params[0], sha256(raw));
                    return [found ? [found] : []];
                }
                if (/UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE id = \? AND revoked_at IS NULL/i.test(sql)) {
                    return [{ affectedRows: revokeAffected }];
                }
                return [[]];
            });

            await assert.rejects(() => authService.logoutUser({ refreshToken: null }), (e) => e.statusCode === 400);
            await assert.rejects(() => authService.logoutUser({ refreshToken: 123 }), (e) => e.statusCode === 400);
            assert.equal(queryMock.mock.callCount(), 0);

            // Active token -> revoked & audited
            assert.equal(await authService.logoutUser({ refreshToken: raw, userAgent: 'UA', ipAddress: '1.1.1.1' }), true);
            assert.equal(auditCalls.length, 1);
            assert.equal(auditCalls[0].action, 'LOGOUT');

            // Concurrent race (found unrevoked, but affectedRows === 0) -> idempotent, NO duplicate audit
            revokeAffected = 0;
            assert.equal(await authService.logoutUser({ refreshToken: raw }), true);
            assert.equal(auditCalls.length, 1);

            // Already revoked & unknown token -> idempotent, 0 audits
            found = { id: 22, user_id: 7, revoked_at: '2026-12-07 12:00:00' };
            assert.equal(await authService.logoutUser({ refreshToken: raw }), true);
            found = null;
            assert.equal(await authService.logoutUser({ refreshToken: raw }), true);
            assert.equal(auditCalls.length, 1);
        });

        it('changePassword rolls back and releases connection BEFORE writing CHANGE_PASSWORD_FAILED audit (prevents pool deadlock), and atomically updates password + bumps tv + invalidates resets + revokes sessions', async (t) => {
            const passwordHash = await bcrypt.hash('oldpass123', 4);
            let lockedUser = { id: 7, name: 'Owner', email: 'o@cafe.local', password_hash: passwordHash, role: 'OWNER', is_active: 1, token_version: 1 };
            let timeline = [];
            let activeConn = null;

            t.mock.method(auditLogsModel, 'insertAuditLog', async (payload) => {
                timeline.push(`AUDIT:${payload.action}`);
                return 1;
            });
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn(
                    (sql) => {
                        if (/FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [lockedUser ? [lockedUser] : []];
                        return [{ affectedRows: 1 }];
                    },
                    { onEvent: (ev) => timeline.push(ev) }
                );
                return activeConn;
            });

            // 1. Wrong current password -> exact order: BEGIN -> ROLLBACK -> RELEASE -> AUDIT:CHANGE_PASSWORD_FAILED
            timeline = [];
            await assert.rejects(
                () => authService.changePassword({ userId: 7, currentPassword: 'wrong', newPassword: 'newpass456', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /Incorrect current password/i.test(err.message)
            );
            assert.deepEqual(timeline, ['BEGIN', 'ROLLBACK', 'RELEASE', 'AUDIT:CHANGE_PASSWORD_FAILED']);
            assert.equal(activeConn.commitCount, 0);

            // 2. Same password -> 400, rollback, 0 audit
            timeline = [];
            await assert.rejects(
                () => authService.changePassword({ userId: 7, currentPassword: 'oldpass123', newPassword: 'oldpass123', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400
            );
            assert.deepEqual(timeline, ['BEGIN', 'ROLLBACK', 'RELEASE']);

            // 3. Missing user -> 404; deactivated -> 403
            lockedUser = null;
            await assert.rejects(() => authService.changePassword({ userId: 7, currentPassword: 'oldpass123', newPassword: 'newpass456' }), (e) => e.statusCode === 404);
            lockedUser = { id: 7, password_hash: passwordHash, is_active: 0 };
            await assert.rejects(() => authService.changePassword({ userId: 7, currentPassword: 'oldpass123', newPassword: 'newpass456' }), (e) => e.statusCode === 403);

            // 4. Happy path -> locks users, updates password + tv, invalidates pending resets, revokes refresh tokens, commits, then audits
            lockedUser = { id: 7, name: 'Owner', email: 'o@cafe.local', password_hash: passwordHash, role: 'OWNER', is_active: 1, token_version: 1 };
            timeline = [];
            await authService.changePassword({ userId: 7, currentPassword: 'oldpass123', newPassword: 'newpass456', ipAddress: '127.0.0.1' });
            assert.deepEqual(timeline, ['BEGIN', 'COMMIT', 'RELEASE', 'AUDIT:CHANGE_PASSWORD']);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /UPDATE users SET password_hash = \?, token_version = token_version \+ 1 WHERE id = \?/i,
                /UPDATE password_resets SET is_used = TRUE WHERE user_id = \? AND is_used = FALSE/i,
                /UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE user_id = \? AND revoked_at IS NULL/i,
                'COMMIT'
            ]);
        });

        it('logoutAllSessions, userModel.revokeUserSessions, and userService.updateUser atomically bump token_version and revoke sessions only when security-relevant fields change', async (t) => {
            let activeConn = null;
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn(() => [{ affectedRows: 1 }]);
                return activeConn;
            });

            await authService.logoutAllSessions({ userId: 7, ipAddress: '127.0.0.1' });
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /UPDATE users SET token_version = token_version \+ 1 WHERE id = \?/i,
                /UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE user_id = \? AND revoked_at IS NULL/i,
                'COMMIT'
            ]);

            await userModel.revokeUserSessions(7);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /UPDATE users SET token_version = token_version \+ 1 WHERE id = \?/i,
                /UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE user_id = \? AND revoked_at IS NULL/i,
                'COMMIT'
            ]);

            // userModel.updateUserById({ revokeSessions: true, invalidateResets: true }) obeys users -> password_resets -> refresh_tokens
            await userModel.updateUserById(7, { passwordHash: 'hashed', role: 'STAFF' }, { revokeSessions: true, invalidateResets: true });
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /UPDATE users SET password_hash = \?, role = \?, token_version = token_version \+ 1 WHERE id = \?/i,
                /UPDATE password_resets SET is_used = TRUE WHERE user_id = \? AND is_used = FALSE/i,
                /UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE user_id = \? AND revoked_at IS NULL/i,
                'COMMIT'
            ]);

            // Email-only update invalidates pending password_resets without revoking unrelated sessions
            await userModel.updateUserById(7, { email: 'new@example.com' }, { revokeSessions: false, invalidateResets: true });
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /UPDATE users SET email = \? WHERE id = \?/i,
                /UPDATE password_resets SET is_used = TRUE WHERE user_id = \? AND is_used = FALSE/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.executed.some((e) => /UPDATE refresh_tokens/i.test(e.sql)), false);

            // userService.updateUser passes revokeSessions / invalidateResets accurately per changed field
            const updateCalls = [];
            t.mock.method(userModel, 'findUserById', async () => ({ id: 5, name: 'Cashier', email: 'c@example.com', role: 'STAFF', is_active: true }));
            t.mock.method(userModel, 'findUserByEmailExcludeId', async () => null);
            t.mock.method(userModel, 'updateUserById', async (id, payload, opts) => {
                updateCalls.push({ id, payload, opts });
                return 1;
            });

            await userService.updateUser({ id: 5, updateData: { name: 'Cashier 2', role: 'STAFF' }, updaterId: 1, ipAddress: '127.0.0.1' });
            assert.equal(updateCalls.at(-1).opts.revokeSessions, false, 'Unchanged role + name edit must NOT revoke sessions');
            assert.equal(updateCalls.at(-1).opts.invalidateResets, false);

            await userService.updateUser({ id: 5, updateData: { email: 'changed@example.com' }, updaterId: 1, ipAddress: '127.0.0.1' });
            assert.equal(updateCalls.at(-1).opts.revokeSessions, false);
            assert.equal(updateCalls.at(-1).opts.invalidateResets, true, 'Email change must invalidate pending password_resets');

            await userService.updateUser({ id: 5, updateData: { role: 'OWNER' }, updaterId: 1, ipAddress: '127.0.0.1' });
            assert.equal(updateCalls.at(-1).opts.revokeSessions, true, 'Role change must atomically revoke sessions');
            assert.equal(updateCalls.at(-1).opts.invalidateResets, false);

            await userService.updateUser({ id: 5, updateData: { password: 'newPassword123' }, updaterId: 1, ipAddress: '127.0.0.1' });
            assert.equal(updateCalls.at(-1).opts.revokeSessions, true, 'Admin password reset must atomically revoke sessions');
            assert.equal(updateCalls.at(-1).opts.invalidateResets, true, 'Admin password reset must invalidate pending password_resets');

            await userService.updateUser({ id: 5, updateData: { is_active: false }, updaterId: 1, ipAddress: '127.0.0.1' });
            assert.equal(updateCalls.at(-1).opts.revokeSessions, true, 'Deactivation must atomically revoke sessions');
            assert.equal(updateCalls.at(-1).opts.invalidateResets, true, 'Deactivation must invalidate pending password_resets');
        });
    });

    describe('C3-C: SHA-256 Hashed reset_token, Atomic verifyOtp / resetPassword & FOR UPDATE Guards', () => {
        it('authModel rejects FOR UPDATE queries when called directly on pool or without a transaction connection', async () => {
            await assert.rejects(() => authModel.findUserByIdForUpdate(1, pool), /transaction connection/i);
            await assert.rejects(() => authModel.findUserByIdForUpdate(1, null), /transaction connection/i);
            await assert.rejects(() => authModel.findRefreshToken('h', pool, { forUpdate: true }), /transaction connection/i);
            await assert.rejects(() => authModel.findActiveResetByEmail('a@b.com', pool, { forUpdate: true }), /transaction connection/i);
            await assert.rejects(() => authModel.findResetByToken('h', pool, { forUpdate: true }), /transaction connection/i);
        });

        it('verifyOtp pre-reads, locks users -> password_resets FOR UPDATE, rejects deactivated users, commits attempt increments, locks at >=5 before bcrypt, and stores SHA-256 hash', async (t) => {
            const otpHash = await bcrypt.hash('123456', 4);
            let hintRow = { id: 33, user_id: 7, email: 'o@cafe.local', reset_token: null, attempts: 0 };
            let lockedUser = { id: 7, name: 'Owner', email: 'o@cafe.local', role: 'OWNER', is_active: 1, token_version: 1 };
            let resetRow = { id: 33, user_id: 7, email: 'o@cafe.local', otp_hash: otpHash, reset_token: null, attempts: 0, is_used: 0 };
            let saveAffected = 1;
            let savedResetTokenParam = null;
            let activeConn = null;
            const auditCalls = [];

            t.mock.method(auditLogsModel, 'insertAuditLog', async (p) => { auditCalls.push(p); return 1; });
            t.mock.method(pool, 'query', async (sql) => {
                assert.match(sql, /FROM password_resets/i);
                return [hintRow ? [hintRow] : []];
            });
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql, params) => {
                    if (/FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [lockedUser ? [lockedUser] : []];
                    if (/FROM password_resets .* FOR UPDATE/i.test(sql)) return [resetRow ? [resetRow] : []];
                    if (/UPDATE password_resets SET attempts = attempts \+ 1/i.test(sql)) return [{ affectedRows: 1 }];
                    if (/UPDATE password_resets SET reset_token = \?/i.test(sql)) {
                        savedResetTokenParam = params[0];
                        return [{ affectedRows: saveAffected }];
                    }
                    return [[]];
                });
                return activeConn;
            });

            // 0. Missing pre-read hint -> 400 with 0 tx connections acquired
            hintRow = null;
            await assert.rejects(() => authService.verifyOtp({ email: 'o@cafe.local', otp: '123456' }), (e) => e.statusCode === 400);
            assert.equal(getConnMock.mock.callCount(), 0);

            // 1. Wrong OTP on attempt 0 -> commits increment, 4 remaining; on attempt 4 -> 0 remaining
            hintRow = { id: 33, user_id: 7, email: 'o@cafe.local', reset_token: null, attempts: 0 };
            await assert.rejects(
                () => authService.verifyOtp({ email: 'o@cafe.local', otp: '000000', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /4 attempts remaining/i.test(err.message)
            );
            assert.equal(activeConn.commitCount, 1);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /FROM password_resets .* FOR UPDATE/i,
                /UPDATE password_resets SET attempts = attempts \+ 1/i,
                'COMMIT'
            ]);

            resetRow = { ...resetRow, attempts: 4 };
            await assert.rejects(
                () => authService.verifyOtp({ email: 'o@cafe.local', otp: '000000', ipAddress: '127.0.0.1' }),
                (err) => err.statusCode === 400 && /0 attempts remaining/i.test(err.message)
            );
            assert.equal(activeConn.commitCount, 1);

            // 2. Concurrent consumption (saveResetToken returns 0 affectedRows) -> rollback, 400, 0 audit
            resetRow = { ...resetRow, attempts: 0 };
            saveAffected = 0;
            await assert.rejects(() => authService.verifyOtp({ email: 'o@cafe.local', otp: '123456', ipAddress: '127.0.0.1' }), (e) => e.statusCode === 400);
            assert.equal(activeConn.rollbackCount, 1);
            assert.equal(auditCalls.length, 0);

            // 3. Valid OTP -> stores SHA-256 hash, returns raw token once, audit contains neither raw nor hashed token
            saveAffected = 1;
            const res = await authService.verifyOtp({ email: 'o@cafe.local', otp: '123456', ipAddress: '127.0.0.1' });
            assert.match(res.resetToken, /^[0-9a-f]{64}$/);
            assert.notEqual(savedResetTokenParam, res.resetToken);
            assert.equal(savedResetTokenParam, sha256(res.resetToken));
            assert.equal(auditCalls.length, 1);
            assert.equal(JSON.stringify(auditCalls[0]).includes(res.resetToken), false);
            assert.equal(JSON.stringify(auditCalls[0]).includes(savedResetTokenParam), false);

            // 4. Deactivated user -> 403 before bcrypt; missing/verified/attempts>=5 -> 400 before bcrypt
            const compareSpy = t.mock.method(bcrypt, 'compare');
            lockedUser = { ...lockedUser, is_active: 0 };
            await assert.rejects(() => authService.verifyOtp({ email: 'o@cafe.local', otp: '123456' }), (e) => e.statusCode === 403);
            assert.equal(activeConn.rollbackCount, 1);

            lockedUser = { ...lockedUser, is_active: 1 };
            for (const badRow of [null, { ...resetRow, reset_token: 'already-set' }, { ...resetRow, attempts: 5 }]) {
                resetRow = badRow;
                await assert.rejects(() => authService.verifyOtp({ email: 'o@cafe.local', otp: '123456' }), (e) => e.statusCode === 400);
                assert.equal(activeConn.rollbackCount, 1);
            }
            assert.equal(compareSpy.mock.callCount(), 0);
        });

        it('resetPassword hashes token, enforces strict lock order & all error paths, consumes conditionally, and invalidates pending resets + sessions', async (t) => {
            const rawResetToken = 'f'.repeat(64);
            const expectedHash = sha256(rawResetToken);
            const oldHash = await bcrypt.hash('oldpass123', 4);
            let hintRow = { id: 33, user_id: 7, email: 'o@cafe.local', reset_token: expectedHash, is_used: 0 };
            let lockedUser = { id: 7, name: 'Owner', email: 'o@cafe.local', password_hash: oldHash, role: 'OWNER', is_active: 1, token_version: 2 };
            let lockedReset = { id: 33, user_id: 7, email: 'o@cafe.local', reset_token: expectedHash, is_used: 0 };
            let markUsedAffected = 1;
            let activeConn = null;

            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            const poolQueryMock = t.mock.method(pool, 'query', async (sql, params) => {
                assert.equal(params[0], expectedHash);
                return [hintRow ? [hintRow] : []];
            });
            const getConnMock = t.mock.method(pool, 'getConnection', async () => {
                activeConn = createSqlMockConn((sql) => {
                    if (/FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i.test(sql)) return [lockedUser ? [lockedUser] : []];
                    if (/FROM password_resets WHERE reset_token = \? AND is_used = FALSE AND expires_at > NOW\(\) LIMIT 1 FOR UPDATE/i.test(sql)) {
                        return [lockedReset ? [lockedReset] : []];
                    }
                    if (/UPDATE password_resets SET is_used = TRUE WHERE id = \? AND is_used = FALSE AND expires_at > NOW\(\)/i.test(sql)) {
                        return [{ affectedRows: markUsedAffected }];
                    }
                    return [{ affectedRows: 1 }];
                });
                return activeConn;
            });

            // 1. Non-string / empty token -> 400 with 0 DB queries; unknown hint -> 400 with 0 getConnection
            for (const bad of [null, '', 123, {}]) {
                await assert.rejects(() => authService.resetPassword({ resetToken: bad, newPassword: 'abc12345' }), (e) => e.statusCode === 400);
            }
            assert.equal(poolQueryMock.mock.callCount(), 0);
            hintRow = null;
            await assert.rejects(() => authService.resetPassword({ resetToken: rawResetToken, newPassword: 'abc12345' }), (e) => e.statusCode === 400);
            assert.equal(getConnMock.mock.callCount(), 0);

            // 2. Missing user (404), deactivated (403), missing/mismatched reset under lock (400), same password (400), double-use markUsed=0 (400)
            hintRow = { id: 33, user_id: 7, email: 'o@cafe.local', reset_token: expectedHash, is_used: 0 };
            lockedUser = null;
            await assert.rejects(() => authService.resetPassword({ resetToken: rawResetToken, newPassword: 'newPassword1' }), (e) => e.statusCode === 404);
            assert.equal(activeConn.rollbackCount, 1);

            lockedUser = { id: 7, password_hash: oldHash, is_active: 0 };
            await assert.rejects(() => authService.resetPassword({ resetToken: rawResetToken, newPassword: 'newPassword1' }), (e) => e.statusCode === 403);

            lockedUser = { id: 7, password_hash: oldHash, is_active: 1, token_version: 2 };
            lockedReset = null;
            await assert.rejects(() => authService.resetPassword({ resetToken: rawResetToken, newPassword: 'newPassword1' }), (e) => e.statusCode === 400);

            lockedReset = { id: 33, user_id: 99, reset_token: expectedHash };
            await assert.rejects(() => authService.resetPassword({ resetToken: rawResetToken, newPassword: 'newPassword1' }), (e) => e.statusCode === 400);

            lockedReset = { id: 33, user_id: 7, reset_token: expectedHash };
            await assert.rejects(() => authService.resetPassword({ resetToken: rawResetToken, newPassword: 'oldpass123' }), (e) => e.statusCode === 400);

            markUsedAffected = 0;
            await assert.rejects(() => authService.resetPassword({ resetToken: rawResetToken, newPassword: 'newPassword1' }), (e) => e.statusCode === 400);
            assert.equal(activeConn.executed.some((e) => /UPDATE users SET password_hash/i.test(e.sql)), false);

            // 3. Happy path
            markUsedAffected = 1;
            const res = await authService.resetPassword({ resetToken: rawResetToken, newPassword: 'brandNewPassword99!', ipAddress: '127.0.0.1' });
            assert.match(res.message, /reset successfully/i);
            assertOrdered(activeConn.executed.map((e) => e.sql), [
                'BEGIN',
                /FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i,
                /FROM password_resets WHERE reset_token = \? AND is_used = FALSE AND expires_at > NOW\(\) LIMIT 1 FOR UPDATE/i,
                /UPDATE password_resets SET is_used = TRUE WHERE id = \? AND is_used = FALSE AND expires_at > NOW\(\)/i,
                /UPDATE password_resets SET is_used = TRUE WHERE user_id = \? AND is_used = FALSE AND id != \?/i,
                /UPDATE users SET password_hash = \?, token_version = token_version \+ 1 WHERE id = \?/i,
                /UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE user_id = \? AND revoked_at IS NULL/i,
                'COMMIT'
            ]);
            assert.equal(activeConn.commitCount, 1);
        });
    });

    describe('C3 Transaction Resilience: beginTransaction & rollback error preservation across all tx paths', () => {
        it('propagates beginTransaction errors without rolling back and preserves original errors when rollback throws', async (t) => {
            const passwordHash = await bcrypt.hash('pass123', 4);
            let connFactory = null;
            let activeConn = null;

            t.mock.method(console, 'error', () => {});
            t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
            t.mock.method(pool, 'getConnection', async () => {
                activeConn = connFactory();
                return activeConn;
            });
            t.mock.method(pool, 'query', async (sql) => {
                if (/FROM users WHERE email/i.test(sql)) {
                    return [[{ id: 7, name: 'Owner', email: 'o@cafe.local', password_hash: passwordHash, role: 'OWNER', is_active: 1, token_version: 1 }]];
                }
                if (/FROM refresh_tokens/i.test(sql)) {
                    return [[{ id: 10, user_id: 7, revoked_at: null, is_expired: 0 }]];
                }
                if (/FROM password_resets/i.test(sql)) {
                    return [[{ id: 33, user_id: 7, email: 'o@cafe.local', is_used: 0 }]];
                }
                return [[]];
            });

            const txActions = [
                ['loginUser', () => authService.loginUser({ email: 'o@cafe.local', password: 'pass123' })],
                ['refreshAccessToken', () => authService.refreshAccessToken({ refreshToken: 'r'.repeat(80) })],
                ['changePassword', () => authService.changePassword({ userId: 7, currentPassword: 'pass123', newPassword: 'newPassword1' })],
                ['verifyOtp', () => authService.verifyOtp({ email: 'o@cafe.local', otp: '123456' })],
                ['resetPassword', () => authService.resetPassword({ resetToken: 'f'.repeat(64), newPassword: 'newPassword1' })],
                ['authModel.revokeAllUserSessions', () => authModel.revokeAllUserSessions(7)],
                ['userModel.revokeUserSessions', () => userModel.revokeUserSessions(7)],
                ['userModel.updateUserById(revoke)', () => userModel.updateUserById(7, { role: 'STAFF' }, { revokeSessions: true })]
            ];

            for (const [label, action] of txActions) {
                connFactory = () => createSqlMockConn(() => [[]], { beginError: new Error(`BEGIN_${label}`) });
                await assert.rejects(action, new RegExp(`BEGIN_${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
                assert.equal(activeConn.rollbackCount, 0, `${label}: must not rollback if beginTransaction threw`);
                assert.equal(activeConn.releaseCount, 1, `${label}: must release connection after beginTransaction failure`);

                connFactory = () => createSqlMockConn(() => { throw new Error(`INNER_${label}`); }, { rollbackError: new Error(`RB_${label}`) });
                await assert.rejects(action, new RegExp(`INNER_${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
                assert.equal(activeConn.rollbackCount, 1, `${label}: must attempt rollback on inner error`);
                assert.equal(activeConn.releaseCount, 1, `${label}: must release connection even if rollback throws`);
            }
        });
    });

    describe('C3 End-to-End Express HTTP Flows (Login -> Access -> Logout / Logout-All / Change-Password / Rotation + Reuse / OTP Reset)', () => {
        it('immediately revokes JWTs across all 5 real HTTP lifecycle flows using stateful in-memory DB simulation', async (t) => {
            const initialHash = await bcrypt.hash('initialPass123', 4);
            const otpHash = await bcrypt.hash('654321', 4);

            const dbState = {
                users: new Map([
                    [1, { id: 1, name: 'Owner', email: 'owner@example.com', password_hash: initialHash, role: 'OWNER', is_active: 1, token_version: 1, last_login_at: null, created_at: '2026-01-01 00:00:00' }]
                ]),
                refreshTokens: new Map(),
                passwordResets: new Map([
                    [1, { id: 1, user_id: 1, email: 'owner@example.com', otp_hash: otpHash, reset_token: null, attempts: 0, is_used: 0, expires_at: new Date(Date.now() + 600000) }]
                ]),
                nextRtId: 100
            };

            const handleSql = (sql, params = []) => {
                const s = String(sql).replace(/\s+/g, ' ').trim();
                // authenticate JOIN query
                if (/FROM users u LEFT JOIN refresh_tokens rt ON rt\.id = \? AND rt\.user_id = u\.id WHERE u\.id = \?/i.test(s)) {
                    const [sid, uid] = params;
                    const u = dbState.users.get(Number(uid));
                    if (!u) return [[]];
                    const rt = dbState.refreshTokens.get(Number(sid));
                    const matchedRt = rt && Number(rt.user_id) === Number(u.id) ? rt : null;
                    return [[{
                        ...u,
                        session_id: matchedRt ? matchedRt.id : null,
                        session_revoked_at: matchedRt ? matchedRt.revoked_at : null,
                        session_expired: matchedRt ? (matchedRt.expires_at <= new Date() ? 1 : 0) : null
                    }]];
                }
                if (/FROM users WHERE email = \?/i.test(s)) {
                    const u = [...dbState.users.values()].find((x) => x.email === params[0]);
                    return [u ? [{ ...u }] : []];
                }
                if (/SELECT id, name, email, role, is_active, last_login_at, created_at FROM users WHERE id = \?/i.test(s)) {
                    const u = dbState.users.get(Number(params[0]));
                    return [u ? [{ id: u.id, name: u.name, email: u.email, role: u.role, is_active: u.is_active, last_login_at: u.last_login_at, created_at: u.created_at }] : []];
                }
                if (/FROM users WHERE id = \? LIMIT 1 FOR UPDATE/i.test(s)) {
                    const u = dbState.users.get(Number(params[0]));
                    return [u ? [{ ...u }] : []];
                }
                if (/UPDATE users SET last_login_at/i.test(s)) {
                    const u = dbState.users.get(Number(params[0]));
                    if (u) u.last_login_at = new Date().toISOString();
                    return [{ affectedRows: u ? 1 : 0 }];
                }
                if (/UPDATE users SET password_hash = \?, token_version = token_version \+ 1 WHERE id = \?/i.test(s)) {
                    const u = dbState.users.get(Number(params[1]));
                    if (u) { u.password_hash = params[0]; u.token_version += 1; }
                    return [{ affectedRows: u ? 1 : 0 }];
                }
                if (/UPDATE users SET token_version = token_version \+ 1 WHERE id = \?/i.test(s)) {
                    const u = dbState.users.get(Number(params[0]));
                    if (u) u.token_version += 1;
                    return [{ affectedRows: u ? 1 : 0 }];
                }
                if (/INSERT INTO refresh_tokens/i.test(s)) {
                    const id = ++dbState.nextRtId;
                    dbState.refreshTokens.set(id, {
                        id,
                        user_id: Number(params[0]),
                        token_hash: params[1],
                        user_agent: params[2],
                        ip_address: params[3],
                        revoked_at: null,
                        expires_at: new Date(Date.now() + 7 * 86400000)
                    });
                    return [{ insertId: id }];
                }
                if (/FROM refresh_tokens WHERE token_hash = \?/i.test(s)) {
                    const rt = [...dbState.refreshTokens.values()].find((r) => r.token_hash === params[0]);
                    return [rt ? [{ ...rt, is_expired: rt.expires_at <= new Date() ? 1 : 0 }] : []];
                }
                if (/UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE id = \? AND revoked_at IS NULL/i.test(s)) {
                    const rt = dbState.refreshTokens.get(Number(params[0]));
                    if (rt && !rt.revoked_at) {
                        rt.revoked_at = new Date().toISOString();
                        return [{ affectedRows: 1 }];
                    }
                    return [{ affectedRows: 0 }];
                }
                if (/UPDATE refresh_tokens SET revoked_at = NOW\(\) WHERE user_id = \? AND revoked_at IS NULL/i.test(s)) {
                    let count = 0;
                    for (const rt of dbState.refreshTokens.values()) {
                        if (Number(rt.user_id) === Number(params[0]) && !rt.revoked_at) {
                            rt.revoked_at = new Date().toISOString();
                            count += 1;
                        }
                    }
                    return [{ affectedRows: count }];
                }
                if (/FROM password_resets WHERE email = \? AND is_used = FALSE AND reset_token IS NULL/i.test(s)) {
                    const pr = [...dbState.passwordResets.values()].reverse().find(
                        (r) => r.email === params[0] && !r.is_used && !r.reset_token && r.expires_at > new Date()
                    );
                    return [pr ? [{ ...pr }] : []];
                }
                if (/UPDATE password_resets SET reset_token = \?/i.test(s)) {
                    const pr = dbState.passwordResets.get(Number(params[1]));
                    if (pr && !pr.is_used && !pr.reset_token && pr.attempts < 5 && pr.expires_at > new Date()) {
                        pr.reset_token = params[0];
                        return [{ affectedRows: 1 }];
                    }
                    return [{ affectedRows: 0 }];
                }
                if (/FROM password_resets WHERE reset_token = \? AND is_used = FALSE/i.test(s)) {
                    const pr = [...dbState.passwordResets.values()].find(
                        (r) => r.reset_token === params[0] && !r.is_used && r.expires_at > new Date()
                    );
                    return [pr ? [{ ...pr }] : []];
                }
                if (/UPDATE password_resets SET is_used = TRUE WHERE id = \? AND is_used = FALSE/i.test(s)) {
                    const pr = dbState.passwordResets.get(Number(params[0]));
                    if (pr && !pr.is_used && pr.expires_at > new Date()) {
                        pr.is_used = 1;
                        return [{ affectedRows: 1 }];
                    }
                    return [{ affectedRows: 0 }];
                }
                if (/UPDATE password_resets SET is_used = TRUE WHERE user_id = \? AND is_used = FALSE/i.test(s)) {
                    for (const pr of dbState.passwordResets.values()) {
                        if (Number(pr.user_id) === Number(params[0]) && !pr.is_used && pr.id !== Number(params[1] || -1)) {
                            pr.is_used = 1;
                        }
                    }
                    return [{ affectedRows: 1 }];
                }
                if (/INSERT INTO audit_logs/i.test(s)) {
                    return [{ insertId: 1 }];
                }
                return [[]];
            };

            t.mock.method(pool, 'query', async (sql, params) => handleSql(sql, params));
            t.mock.method(pool, 'getConnection', async () => createSqlMockConn((sql, params) => handleSql(sql, params)));

            const app = express();
            app.use(express.json());
            app.use('/api/auth', authRoutes);
            app.use(errorHandler);

            const server = http.createServer(app);
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            const baseUrl = `http://127.0.0.1:${server.address().port}/api/auth`;

            const postJson = async (endpoint, body, token = null) =>
                fetch(`${baseUrl}${endpoint}`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(token ? { Authorization: `Bearer ${token}` } : {})
                    },
                    body: JSON.stringify(body)
                });
            const patchJson = async (endpoint, body, token) =>
                fetch(`${baseUrl}${endpoint}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                    body: JSON.stringify(body)
                });
            const getMe = async (token) =>
                fetch(`${baseUrl}/me`, { headers: { Authorization: `Bearer ${token}` } });

            try {
                // Flow A: Login Device A + Device B -> Logout Device A -> Device A JWT immediately 401, Device B still 200
                const loginA = await (await postJson('/login', { email: 'owner@example.com', password: 'initialPass123' })).json();
                const loginB = await (await postJson('/login', { email: 'owner@example.com', password: 'initialPass123' })).json();
                assert.equal((await getMe(loginA.data.token)).status, 200);
                assert.equal((await getMe(loginB.data.token)).status, 200);

                assert.equal((await postJson('/logout', { refreshToken: loginA.data.refreshToken })).status, 200);
                assert.equal((await getMe(loginA.data.token)).status, 401, 'Logged-out Device A JWT must be 401 immediately');
                assert.equal((await getMe(loginB.data.token)).status, 200, 'Device B session must remain active after Device A single logout');

                // Flow B: Refresh rotation invalidates old JWT; replaying old refresh token revokes ALL sessions (including rotated JWT)
                const rotRes = await postJson('/refresh-token', { refreshToken: loginB.data.refreshToken });
                assert.equal(rotRes.status, 200);
                const rotated = (await rotRes.json()).data;
                assert.equal((await getMe(loginB.data.token)).status, 401, 'Pre-rotation JWT must be 401 immediately');
                assert.equal((await getMe(rotated.token)).status, 200);

                // Replay revoked loginB.refreshToken -> 401 Reuse Detection kills rotated.token too!
                assert.equal((await postJson('/refresh-token', { refreshToken: loginB.data.refreshToken })).status, 401);
                assert.equal((await getMe(rotated.token)).status, 401, 'Reuse detection must immediately kill all active JWTs');

                // Flow C: Logout-all kills both devices immediately
                const dev1 = (await (await postJson('/login', { email: 'owner@example.com', password: 'initialPass123' })).json()).data;
                const dev2 = (await (await postJson('/login', { email: 'owner@example.com', password: 'initialPass123' })).json()).data;
                assert.equal((await postJson('/logout-all', {}, dev1.token)).status, 200);
                assert.equal((await getMe(dev1.token)).status, 401);
                assert.equal((await getMe(dev2.token)).status, 401);

                // Flow D: Change-password kills all devices immediately
                const cp1 = (await (await postJson('/login', { email: 'owner@example.com', password: 'initialPass123' })).json()).data;
                const cp2 = (await (await postJson('/login', { email: 'owner@example.com', password: 'initialPass123' })).json()).data;
                const cpRes = await patchJson('/change-password', {
                    currentPassword: 'initialPass123',
                    newPassword: 'changedPass456',
                    confirmPassword: 'changedPass456'
                }, cp1.token);
                assert.equal(cpRes.status, 200);
                assert.equal((await getMe(cp1.token)).status, 401);
                assert.equal((await getMe(cp2.token)).status, 401);

                // Flow E: Verify OTP (hashed reset_token in DB) -> Reset password kills active JWT + blocks replay
                dbState.passwordResets.set(2, { id: 2, user_id: 1, email: 'owner@example.com', otp_hash: otpHash, reset_token: null, attempts: 0, is_used: 0, expires_at: new Date(Date.now() + 600000) });
                const preReset = (await (await postJson('/login', { email: 'owner@example.com', password: 'changedPass456' })).json()).data;
                assert.equal((await getMe(preReset.token)).status, 200);

                const otpRes = await postJson('/verify-otp', { email: 'owner@example.com', otp: '654321' });
                assert.equal(otpRes.status, 200);
                const { resetToken } = (await otpRes.json()).data;
                assert.equal(dbState.passwordResets.get(2).reset_token, sha256(resetToken), 'DB must store SHA-256 hash of resetToken');

                const resetRes = await postJson('/reset-password', { resetToken, newPassword: 'resetFinalPass789' });
                assert.equal(resetRes.status, 200);
                assert.equal((await getMe(preReset.token)).status, 401, 'Pre-reset JWT must be 401 immediately');
                assert.equal((await postJson('/reset-password', { resetToken, newPassword: 'anotherPass999' })).status, 400, 'Reset token replay must be rejected');
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
        });
    });
});
