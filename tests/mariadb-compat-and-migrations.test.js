const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dotenv = require('dotenv');

const originalDotenvConfig = dotenv.config;
const originalJwtSecret = process.env.JWT_SECRET;
const originalNodeEnv = process.env.NODE_ENV;
const originalAutoMigrate = process.env.AUTO_MIGRATE;

dotenv.config = () => ({ parsed: {} });
process.env.JWT_SECRET = 'test-only-jwt-secret-placeholder';
process.env.NODE_ENV = 'production';
delete process.env.AUTO_MIGRATE;

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalAutoMigrate === undefined) delete process.env.AUTO_MIGRATE;
    else process.env.AUTO_MIGRATE = originalAutoMigrate;
});

const shiftModel = require('../src/modules/shifts/shift.model');
const errorHandler = require('../src/middlewares/error-handler');
const migrate = require('../src/database/migrate');
const mig001 = require('../src/database/migrations/001_amount_and_stock_check_constraints');
const mig002 = require('../src/database/migrations/002_discount_codes_and_order_link');
const mig003 = require('../src/database/migrations/003_recipes_scale_by_sugar');
const mig004 = require('../src/database/migrations/004_auth_token_version');

const silentLog = { info() {}, warn() {}, error() {} };

const listJsFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listJsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
};

const withTempDir = async (fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-coffee-mig-'));
    try {
        return await fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

const invokeErrorHandler = (err) => {
    let statusCode = null;
    let body = null;
    const res = {
        headersSent: false,
        status(code) {
            statusCode = code;
            return this;
        },
        json(payload) {
            body = payload;
            return this;
        }
    };
    const origError = console.error;
    console.error = () => {};
    try {
        errorHandler(err, { method: 'POST', originalUrl: '/api/orders' }, res, () => {});
    } finally {
        console.error = origError;
    }
    return { statusCode, body };
};

const createMockConn = (handler) => {
    const executed = [];
    const conn = {
        executed,
        releaseCount: 0,
        destroyCount: 0,
        async query(sql, params = []) {
            const clean = String(sql).replace(/\s+/g, ' ').trim();
            executed.push({ sql: clean, params });
            return handler(clean, params, executed);
        },
        release() {
            conn.releaseCount += 1;
        },
        destroy() {
            conn.destroyCount += 1;
        }
    };
    return conn;
};

const loadFreshEnvConfig = (autoMigrateVal) => {
    const envPath = require.resolve('../src/config/env.config');
    const cached = require.cache[envPath];
    const prev = process.env.AUTO_MIGRATE;
    try {
        delete require.cache[envPath];
        if (autoMigrateVal === undefined) delete process.env.AUTO_MIGRATE;
        else process.env.AUTO_MIGRATE = autoMigrateVal;
        return require(envPath);
    } finally {
        delete require.cache[envPath];
        if (cached) require.cache[envPath] = cached;
        if (prev === undefined) delete process.env.AUTO_MIGRATE;
        else process.env.AUTO_MIGRATE = prev;
    }
};

describe('MariaDB 10.11 & MySQL 8.0 compatibility', () => {
    it('shiftModel.findShiftForShare uses LOCK IN SHARE MODE instead of MySQL 8-only FOR SHARE', async () => {
        const queries = [];
        const fakeConn = {
            async query(sql, params) {
                queries.push({ sql, params });
                return [[{ id: 10, user_id: 2, status: 'OPEN' }]];
            }
        };

        const row = await shiftModel.findShiftForShare(10, fakeConn);
        assert.deepEqual(row, { id: 10, user_id: 2, status: 'OPEN' });
        assert.equal(queries.length, 1);
        assert.match(
            queries[0].sql,
            /^\s*SELECT\s+id,\s*user_id,\s*status\s+FROM\s+shifts\s+WHERE\s+id\s*=\s*\?\s+LIMIT\s+1\s+LOCK\s+IN\s+SHARE\s+MODE\s*$/i
        );
        assert.doesNotMatch(queries[0].sql, /\bFOR\s+SHARE\b/i);
        assert.deepEqual(queries[0].params, [10]);
    });

    it('contains zero SQL queries using FOR SHARE across src/', () => {
        const srcRoot = path.resolve(__dirname, '../src');
        const violations = [];
        for (const file of listJsFiles(srcRoot)) {
            const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
            lines.forEach((line, idx) => {
                const withoutLineComment = line.replace(/\/\/.*$/, '');
                if (/\bFOR\s+SHARE\b/i.test(withoutLineComment)) {
                    violations.push(`${path.relative(srcRoot, file)}:${idx + 1}: ${line.trim()}`);
                }
            });
        }
        assert.deepEqual(violations, []);
    });

    it('errorHandler maps MariaDB ER_CONSTRAINT_FAILED and errno 4025 to 400 without leaking raw details', () => {
        const byCode = invokeErrorHandler({
            code: 'ER_CONSTRAINT_FAILED',
            message: 'CONSTRAINT `chk_orders_amounts` failed for `pos-coffee`.`orders`',
            errors: [{ leak: true }]
        });
        assert.equal(byCode.statusCode, 400);
        assert.deepEqual(byCode.body, {
            success: false,
            message: 'Data validation failed: Database constraint violated'
        });

        const byErrno = invokeErrorHandler({
            errno: 4025,
            message: 'CONSTRAINT `chk_order_items_sugar` failed for `pos-coffee`.`order_items`',
            errors: [{ leak: true }]
        });
        assert.equal(byErrno.statusCode, 400);
        assert.deepEqual(byErrno.body, {
            success: false,
            message: 'Data validation failed: Database constraint violated'
        });
    });
});

describe('Versioned migration runner (src/database/migrate.js)', () => {
    it('normalizes CRLF/LF when computing SHA-256 checksums', () => {
        const lf = 'ALTER TABLE users\n  ADD COLUMN phone VARCHAR(20) NULL;\n';
        const crlf = 'ALTER TABLE users\r\n  ADD COLUMN phone VARCHAR(20) NULL;\r\n';
        assert.equal(migrate.computeChecksum(lf), migrate.computeChecksum(crlf));
        assert.equal(migrate.computeChecksum(lf).length, 64);
    });

    it('splitSqlStatements preserves semicolons inside quotes/comments and rejects BOM or unclosed tokens', () => {
        const sql = [
            '-- leading comment with ; semicolon',
            'CREATE TABLE demo (id INT, note VARCHAR(50) DEFAULT \'a;b\\\'c\'\'d\') ENGINE=InnoDB;',
            '/* block comment ; ignored */',
            'INSERT/*c*/INTO demo VALUES (1, "semi;colon"); # hash comment ;',
            '/*!40101 SET NAMES utf8mb4 */;',
            'SELECT `col;name` FROM demo'
        ].join('\n');

        const stmts = migrate.splitSqlStatements(sql);
        assert.equal(stmts.length, 4);
        assert.match(stmts[0], /^CREATE TABLE demo .*DEFAULT 'a;b\\'c''d'/);
        assert.equal(stmts[1], 'INSERT INTO demo VALUES (1, "semi;colon")');
        assert.equal(stmts[2], '/*!40101 SET NAMES utf8mb4 */');
        assert.equal(stmts[3], 'SELECT `col;name` FROM demo');

        assert.throws(() => migrate.splitSqlStatements('\uFEFFSELECT 1;'), /UTF-8 BOM/i);
        assert.throws(() => migrate.splitSqlStatements("SELECT 'unclosed;"), /single quote/i);
        assert.throws(() => migrate.splitSqlStatements('SELECT "unclosed;'), /double quote/i);
        assert.throws(() => migrate.splitSqlStatements('SELECT `unclosed;'), /backtick/i);
        assert.throws(() => migrate.splitSqlStatements('SELECT /* unclosed'), /block comment/i);
    });

    it('listMigrationFiles sorts strictly, ignores unrelated files, and rejects conflicting .sql/.js stems', async () => {
        await withTempDir(async (dir) => {
            fs.writeFileSync(path.join(dir, '002_second.sql'), 'SELECT 2;');
            fs.writeFileSync(path.join(dir, '001_first.js'), 'module.exports = { up: async () => {} };');
            fs.writeFileSync(path.join(dir, 'README.md'), '# ignore me');
            fs.writeFileSync(path.join(dir, '.gitkeep'), '');

            const files = migrate.listMigrationFiles(dir);
            assert.deepEqual(files.map((f) => f.version), ['001_first.js', '002_second.sql']);
            assert.deepEqual(files.map((f) => f.type), ['js', 'sql']);

            fs.writeFileSync(path.join(dir, '001_first.sql'), 'SELECT 1;');
            assert.throws(() => migrate.listMigrationFiles(dir), /Conflicting migration files/i);
        });
    });

    it('dropCheckConstraint and getCheckClause adapt between MariaDB 10.11 and MySQL 8.0 and validate identifiers', async () => {
        const mariaConn = createMockConn((sql) => {
            if (/INFORMATION_SCHEMA\.CHECK_CONSTRAINTS/i.test(sql)) {
                return [[{ check_clause: Buffer.from('`sugar_level` <= 100', 'utf8') }]];
            }
            return [[{ affectedRows: 0 }]];
        });
        const mariaCtx = migrate.createMigrationContext(mariaConn, {
            version: '10.11.6-MariaDB',
            dbName: 'pos-coffee',
            isMariaDB: true
        });
        assert.equal(await mariaCtx.getCheckClause('order_items', 'chk_order_items_sugar'), '`sugar_level` <= 100');
        assert.match(mariaConn.executed[0].sql, /cc\.TABLE_NAME = tc\.TABLE_NAME/i);
        await mariaCtx.dropCheckConstraint('order_items', 'chk_order_items_sugar');
        assert.equal(
            mariaConn.executed[1].sql,
            'ALTER TABLE `order_items` DROP CONSTRAINT `chk_order_items_sugar`'
        );

        const mysqlConn = createMockConn(() => [[]]);
        const mysqlCtx = migrate.createMigrationContext(mysqlConn, {
            version: '8.0.45',
            dbName: 'coffee_pos',
            isMariaDB: false
        });
        assert.equal(await mysqlCtx.getCheckClause('order_items', 'chk_order_items_sugar'), null);
        assert.doesNotMatch(mysqlConn.executed[0].sql, /cc\.TABLE_NAME = tc\.TABLE_NAME/i);
        await mysqlCtx.dropCheckConstraint('order_items', 'chk_order_items_sugar');
        assert.equal(
            mysqlConn.executed[1].sql,
            'ALTER TABLE `order_items` DROP CHECK `chk_order_items_sugar`'
        );

        await assert.rejects(
            () => mysqlCtx.dropCheckConstraint('order_items; DROP TABLE users', 'chk_x'),
            /Invalid SQL table name/i
        );
    });

    it('runMigrations executes pending .sql and .js migrations under GET_LOCK, skips applied on re-run, and detects checksum mismatch', async () => {
        await withTempDir(async (dir) => {
            fs.writeFileSync(
                path.join(dir, '001_add_note.sql'),
                '-- add note\nALTER TABLE demo ADD COLUMN note VARCHAR(50) NULL;\nUPDATE demo SET note = \'ok;1\';\n'
            );
            fs.writeFileSync(
                path.join(dir, '002_js_step.js'),
                'module.exports = { async up(conn, ctx) { await conn.query(ctx.isMariaDB ? "SELECT \'maria\'" : "SELECT \'mysql\'"); } };\n'
            );

            const recorded = [];
            const makeConn = () =>
                createMockConn((sql, params) => {
                    if (/SELECT GET_LOCK/i.test(sql)) return [[{ acquired: 1 }]];
                    if (/SELECT RELEASE_LOCK/i.test(sql)) return [[{ released: 1 }]];
                    if (/SELECT VERSION\(\)/i.test(sql)) return [[{ version: '10.11.6-MariaDB', db_name: 'pos-coffee' }]];
                    if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) {
                        return params[0] === 'users' || (params[0] === 'schema_migrations' && recorded.length > 0)
                            ? [[{ found: 1 }]]
                            : [[]];
                    }
                    if (/SELECT version, checksum, applied_at FROM schema_migrations/i.test(sql)) {
                        return [recorded.map((r) => ({ ...r }))];
                    }
                    if (/INSERT INTO schema_migrations/i.test(sql)) {
                        recorded.push({ version: params[0], checksum: params[1], applied_at: '2026-12-08 13:00:00' });
                        return [{ affectedRows: 1 }];
                    }
                    return [[]];
                });

            // Read-only status before first run
            const beforeStatus = await migrate.getMigrationStatus({ connection: makeConn(), migrationsDir: dir });
            assert.deepEqual(beforeStatus.applied, []);
            assert.deepEqual(beforeStatus.pending, ['001_add_note.sql', '002_js_step.js']);

            // First run applies both
            const conn1 = makeConn();
            const res1 = await migrate.runMigrations({ connection: conn1, migrationsDir: dir, log: silentLog });
            assert.deepEqual(res1.applied, ['001_add_note.sql', '002_js_step.js']);
            assert.equal(res1.skipped, 0);
            assert.ok(conn1.executed.some((q) => q.sql === 'ALTER TABLE demo ADD COLUMN note VARCHAR(50) NULL'));
            assert.ok(conn1.executed.some((q) => q.sql === "UPDATE demo SET note = 'ok;1'"));
            assert.ok(conn1.executed.some((q) => q.sql === "SELECT 'maria'"));
            assert.ok(conn1.executed.some((q) => /RELEASE_LOCK/i.test(q.sql)));

            // Second run skips both
            const conn2 = makeConn();
            const res2 = await migrate.runMigrations({ connection: conn2, migrationsDir: dir, log: silentLog });
            assert.deepEqual(res2.applied, []);
            assert.equal(res2.skipped, 2);

            // Editing an already-applied migration fails fast on checksum mismatch
            fs.writeFileSync(path.join(dir, '001_add_note.sql'), 'ALTER TABLE demo ADD COLUMN hacked INT;\n');
            await assert.rejects(
                () => migrate.runMigrations({ connection: makeConn(), migrationsDir: dir, log: silentLog }),
                /checksum mismatch/i
            );

            const mismatchStatus = await migrate.getMigrationStatus({ connection: makeConn(), migrationsDir: dir });
            assert.equal(mismatchStatus.mismatched.length, 1);
            assert.equal(mismatchStatus.mismatched[0].version, '001_add_note.sql');
        });
    });

    it('runMigrations fails fast on lock timeout, empty database, SQL failure, and destroys pool connection if RELEASE_LOCK throws', async () => {
        const busyConn = createMockConn((sql) => {
            if (/SELECT GET_LOCK/i.test(sql)) return [[{ acquired: 0 }]];
            return [[]];
        });
        await assert.rejects(
            () => migrate.runMigrations({ pool: { getConnection: async () => busyConn }, log: silentLog }),
            /Could not acquire database migration lock/i
        );
        assert.equal(busyConn.releaseCount, 1);

        const emptyDbConn = createMockConn((sql) => {
            if (/SELECT GET_LOCK/i.test(sql)) return [[{ acquired: 1 }]];
            if (/SELECT RELEASE_LOCK/i.test(sql)) return [[{ released: 1 }]];
            if (/SELECT VERSION\(\)/i.test(sql)) return [[{ version: '10.11.6-MariaDB', db_name: 'pos-coffee' }]];
            if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [[]];
            return [[]];
        });
        await assert.rejects(
            () => migrate.runMigrations({ connection: emptyDbConn, log: silentLog }),
            /Import src\/database\/db\.sql first/i
        );
        assert.ok(emptyDbConn.executed.some((q) => /RELEASE_LOCK/i.test(q.sql)));

        await withTempDir(async (dir) => {
            fs.writeFileSync(path.join(dir, '001_broken.sql'), 'ALTER TABLE nope ADD COLUMN x INT;');
            const unlockFailConn = createMockConn((sql) => {
                if (/SELECT GET_LOCK/i.test(sql)) return [[{ acquired: 1 }]];
                if (/SELECT RELEASE_LOCK/i.test(sql)) throw new Error('lost connection on unlock');
                if (/SELECT VERSION\(\)/i.test(sql)) return [[{ version: '8.0.45', db_name: 'coffee_pos' }]];
                if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [[{ found: 1 }]];
                if (/FROM schema_migrations/i.test(sql)) return [[]];
                if (/ALTER TABLE nope/i.test(sql)) throw new Error('ER_NO_SUCH_TABLE');
                return [[]];
            });
            await assert.rejects(
                () => migrate.runMigrations({
                    pool: { getConnection: async () => unlockFailConn },
                    migrationsDir: dir,
                    log: silentLog
                }),
                /ER_NO_SUCH_TABLE/
            );
            assert.equal(unlockFailConn.destroyCount, 1);
            assert.equal(unlockFailConn.releaseCount, 0);
            assert.ok(!unlockFailConn.executed.some((q) => /INSERT INTO schema_migrations/i.test(q.sql)));
        });
    });
});

describe('Baseline migrations 001-004 (MariaDB 10.11 & MySQL 8.0 idempotency)', () => {
    it('upgrades legacy schema on MariaDB 10.11 using DROP CONSTRAINT and drops FK SET NULL before CHECK', async () => {
        const conn = createMockConn((sql, params) => {
            if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [[{ found: 1 }]];
            if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) return [[]];
            if (/FROM INFORMATION_SCHEMA\.STATISTICS/i.test(sql)) return [[]];
            if (/FROM INFORMATION_SCHEMA\.REFERENTIAL_CONSTRAINTS/i.test(sql)) {
                return [[{ delete_rule: 'SET NULL' }]];
            }
            if (/INFORMATION_SCHEMA\.CHECK_CONSTRAINTS/i.test(sql)) {
                const name = params[1];
                if (name === 'chk_ingredients_minimum') return [[{ check_clause: '`minimum_stock` >= 0' }]];
                if (name === 'chk_payments_amount') return [[{ check_clause: '`amount` > 0 and `amount_usd` > 0' }]];
                if (name === 'chk_refunds_amount') return [[{ check_clause: '`amount` > 0 and `amount_usd` > 0' }]];
                if (name === 'chk_orders_discount_approval') return [[{ check_clause: "`discount_type` = 'NONE'" }]];
                if (name === 'chk_order_items_sugar') return [[{ check_clause: '`sugar_level` <= 100' }]];
                return [[]];
            }
            if (/SELECT COUNT\(\*\) AS cnt/i.test(sql)) return [[{ cnt: 0 }]];
            return [{ affectedRows: 1 }];
        });

        const ctx = migrate.createMigrationContext(conn, {
            version: '10.11.6-MariaDB',
            dbName: 'pos-coffee',
            isMariaDB: true
        });

        await mig001.up(conn, ctx);
        await mig002.up(conn, ctx);
        await mig003.up(conn, ctx);
        await mig004.up(conn, ctx);

        const sqls = conn.executed.map((e) => e.sql);
        assert.ok(sqls.includes('ALTER TABLE `ingredients` DROP CONSTRAINT `chk_ingredients_minimum`'));
        assert.ok(sqls.includes('ALTER TABLE `payments` DROP CONSTRAINT `chk_payments_amount`'));
        assert.ok(sqls.includes('ALTER TABLE `refunds` DROP CONSTRAINT `chk_refunds_amount`'));
        assert.ok(sqls.includes('ALTER TABLE `orders` DROP CONSTRAINT `chk_orders_discount_approval`'));
        assert.ok(sqls.includes('ALTER TABLE `order_items` DROP CONSTRAINT `chk_order_items_sugar`'));
        assert.ok(!sqls.some((s) => /\bDROP CHECK\b/i.test(s)));

        const dropFkIdx = sqls.findIndex((s) => /DROP FOREIGN KEY fk_orders_discount_code/i.test(s));
        const addFkIdx = sqls.findIndex((s) => /ADD CONSTRAINT fk_orders_discount_code/i.test(s));
        const addChkIdx = sqls.findIndex((s) => /ADD CONSTRAINT chk_orders_discount_approval/i.test(s));
        assert.ok(dropFkIdx !== -1 && addFkIdx > dropFkIdx && addChkIdx > addFkIdx);

        assert.ok(sqls.some((s) => /ADD COLUMN scale_by_sugar BOOLEAN NOT NULL DEFAULT FALSE/i.test(s)));
        assert.ok(sqls.some((s) => /ADD COLUMN token_version INT UNSIGNED NOT NULL DEFAULT 1/i.test(s)));
        assert.ok(sqls.some((s) => /UPDATE password_resets SET reset_token = NULL, is_used = TRUE/i.test(s)));
    });

    it('is a zero-ALTER no-op when schema is already fully migrated (MySQL 8.0 format)', async () => {
        const conn = createMockConn((sql, params) => {
            if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [[{ found: 1 }]];
            if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) return [[{ found: 1 }]];
            if (/FROM INFORMATION_SCHEMA\.STATISTICS/i.test(sql)) return [[{ found: 1 }]];
            if (/FROM INFORMATION_SCHEMA\.REFERENTIAL_CONSTRAINTS/i.test(sql)) {
                return [[{ delete_rule: 'NO ACTION' }]];
            }
            if (/INFORMATION_SCHEMA\.CHECK_CONSTRAINTS/i.test(sql)) {
                const name = params[1];
                if (name === 'chk_ingredients_minimum') return [[{ check_clause: '((`minimum_stock` >= 0) and (`current_stock` >= 0))' }]];
                if (name === 'chk_payments_amount') return [[{ check_clause: '((`amount` >= 0) and (`amount_usd` >= 0))' }]];
                if (name === 'chk_refunds_amount') return [[{ check_clause: '((`amount` >= 0) and (`amount_usd` >= 0))' }]];
                if (name === 'chk_orders_discount_approval') return [[{ check_clause: '((`discount_code_id` is null))' }]];
                if (name === 'chk_order_items_sugar') return [[{ check_clause: '((`sugar_level` is null) or (`sugar_level` <= 150))' }]];
                if (name === 'chk_users_token_version') return [[{ check_clause: '(`token_version` >= 1)' }]];
            }
            return [[]];
        });

        const ctx = migrate.createMigrationContext(conn, {
            version: '8.0.45',
            dbName: 'coffee_pos',
            isMariaDB: false
        });

        await mig001.up(conn, ctx);
        await mig002.up(conn, ctx);
        await mig003.up(conn, ctx);
        await mig004.up(conn, ctx);

        const alters = conn.executed.filter((e) => /^ALTER TABLE\b/i.test(e.sql));
        assert.deepEqual(alters, []);
    });

    it('blocks unsafe constraint additions when legacy rows violate invariants', async () => {
        const negStockConn = createMockConn((sql) => {
            if (/INFORMATION_SCHEMA\.CHECK_CONSTRAINTS/i.test(sql)) return [[{ check_clause: '`minimum_stock` >= 0' }]];
            if (/current_stock < 0/i.test(sql)) return [[{ cnt: 2 }]];
            return [[]];
        });
        const ctx1 = migrate.createMigrationContext(negStockConn, { version: '8.0.45', dbName: 'coffee_pos', isMariaDB: false });
        await assert.rejects(() => mig001.up(negStockConn, ctx1), /2 ingredient row\(s\)/i);

        const badOrderConn = createMockConn((sql) => {
            if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) return [[{ found: 1 }]];
            if (/FROM INFORMATION_SCHEMA\.STATISTICS/i.test(sql)) return [[{ found: 1 }]];
            if (/FROM INFORMATION_SCHEMA\.REFERENTIAL_CONSTRAINTS/i.test(sql)) return [[{ delete_rule: 'NO ACTION' }]];
            if (/INFORMATION_SCHEMA\.CHECK_CONSTRAINTS/i.test(sql)) return [[{ check_clause: "`discount_type` = 'NONE'" }]];
            if (/discount_type = 'NONE' AND discount_code_id IS NOT NULL/i.test(sql)) return [[{ cnt: 1 }]];
            return [[]];
        });
        const ctx2 = migrate.createMigrationContext(badOrderConn, { version: '8.0.45', dbName: 'coffee_pos', isMariaDB: false });
        await assert.rejects(() => mig002.up(badOrderConn, ctx2), /1 order\(s\)/i);
    });
});

describe('AUTO_MIGRATE config, connectDB integration, package scripts, and deploy.sh hygiene', () => {
    it('defaults AUTO_MIGRATE to false and parses explicit boolean strings cleanly', () => {
        for (const val of [undefined, '', 'false', 'FALSE', '0', 'no', 'unexpected']) {
            assert.equal(loadFreshEnvConfig(val).db.autoMigrate, false, `Expected false for ${String(val)}`);
        }
        for (const val of ['true', 'TRUE', '1', 'yes', ' Yes ']) {
            assert.equal(loadFreshEnvConfig(val).db.autoMigrate, true, `Expected true for ${String(val)}`);
        }
    });

    it('connectDB skips runMigrations when AUTO_MIGRATE=false and runs + fails fast when AUTO_MIGRATE=true', async (t) => {
        const dbConfig = require('../src/config/db.config');
        const envConfig = require('../src/config/env.config');
        const origFlag = envConfig.db.autoMigrate;

        t.mock.method(console, 'info', () => {});
        t.mock.method(console, 'error', () => {});

        try {
            // AUTO_MIGRATE=false -> never acquires GET_LOCK
            envConfig.db.autoMigrate = false;
            const offConn = createMockConn((sql) => {
                if (/SHOW COLUMNS/i.test(sql)) return [[{ Field: 'exists' }]];
                return [[]];
            });
            t.mock.method(dbConfig.connection, 'getConnection', async () => offConn);
            await dbConfig.connectDB();
            assert.ok(!offConn.executed.some((q) => /GET_LOCK/i.test(q.sql)));
            assert.equal(offConn.releaseCount, 1);

            // AUTO_MIGRATE=true -> acquires GET_LOCK, fails fast with process.exit(1) on migration error, and destroys on unlock error
            envConfig.db.autoMigrate = true;
            let exitCode = null;
            t.mock.method(process, 'exit', (code) => { exitCode = code; });
            const onConn = createMockConn((sql) => {
                if (/SHOW COLUMNS/i.test(sql)) return [[{ Field: 'exists' }]];
                if (/SELECT GET_LOCK/i.test(sql)) return [[{ acquired: 1 }]];
                if (/SELECT VERSION\(\)/i.test(sql)) return [[{ version: '10.11.6-MariaDB', db_name: 'pos-coffee' }]];
                if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [[]]; // triggers missing users error
                if (/SELECT RELEASE_LOCK/i.test(sql)) throw new Error('unlock error');
                return [[]];
            });
            t.mock.method(dbConfig.connection, 'getConnection', async () => onConn);
            await dbConfig.connectDB();
            assert.equal(exitCode, 1);
            assert.equal(onConn.destroyCount, 1);
            assert.equal(onConn.releaseCount, 0);
        } finally {
            envConfig.db.autoMigrate = origFlag;
        }
    });

    it('exposes migrate scripts, documents AUTO_MIGRATE=false in .env.example, and keeps deploy.sh LF-only without eval', () => {
        const root = path.resolve(__dirname, '..');
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        assert.equal(pkg.scripts.migrate, 'node src/database/migrate.js');
        assert.equal(pkg.scripts['migrate:status'], 'node src/database/migrate.js --status');

        const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8').replace(/\r\n/g, '\n');
        assert.match(envExample, /^AUTO_MIGRATE=false$/m);

        const deployRaw = fs.readFileSync(path.join(root, 'scripts/deploy.sh'), 'utf8');
        assert.equal(deployRaw.includes('\r'), false, 'scripts/deploy.sh must use Unix LF line endings');
        assert.match(deployRaw, /^#!\/usr\/bin\/env bash\nset -euo pipefail/m);
        assert.doesNotMatch(deployRaw, /\beval\b/);
    });
});
