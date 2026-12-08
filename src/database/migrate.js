const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const logger = require('../utils/logger.util');

const MIGRATION_LOCK_NAME = 'coffee_pos_db_migrate';
const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const MIGRATION_FILE_PATTERN = /^\d+_[A-Za-z0-9_-]+\.(sql|js)$/;
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9_]+$/;

const normalizeLineEndings = (text) => String(text).replace(/\r\n?/g, '\n');

const computeChecksum = (content) =>
    crypto.createHash('sha256').update(normalizeLineEndings(content), 'utf8').digest('hex');

const assertSafeIdentifier = (name, label = 'identifier') => {
    if (typeof name !== 'string' || !SAFE_IDENTIFIER_PATTERN.test(name)) {
        throw new Error(`Invalid SQL ${label}: ${String(name)}`);
    }
    return `\`${name}\``;
};

const toText = (val) => {
    if (val === null || val === undefined) return null;
    return Buffer.isBuffer(val) ? val.toString('utf8') : String(val);
};

const normalizeSqlExpr = (expr) => {
    const raw = toText(expr);
    if (raw === null) return '';
    return raw.replace(/`/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
};

/**
 * Splits a SQL migration script into individual executable statements without
 * enabling mysql2 `multipleStatements`. Respects single/double/backtick quotes,
 * backslash and doubled escapes, `-- ` / `#` line comments, and block comments.
 */
const splitSqlStatements = (sqlText) => {
    const input = normalizeLineEndings(sqlText);
    if (input.charCodeAt(0) === 0xfeff) {
        throw new Error('SQL migration file must not start with a UTF-8 BOM');
    }

    const statements = [];
    let current = '';
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inBacktick = false;
    let inLineComment = false;
    let inBlockComment = false;
    let isExecutableBlockComment = false;

    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        const next = input[i + 1];

        if (inLineComment) {
            if (ch === '\n') {
                inLineComment = false;
                current += '\n';
            }
            continue;
        }

        if (inBlockComment) {
            if (isExecutableBlockComment) {
                current += ch;
            }
            if (ch === '*' && next === '/') {
                if (isExecutableBlockComment) {
                    current += '/';
                } else {
                    current += ' ';
                }
                inBlockComment = false;
                isExecutableBlockComment = false;
                i += 1;
            }
            continue;
        }

        if (inSingleQuote) {
            current += ch;
            if (ch === '\\' && next !== undefined) {
                current += next;
                i += 1;
            } else if (ch === '\'' && next === '\'') {
                current += next;
                i += 1;
            } else if (ch === '\'') {
                inSingleQuote = false;
            }
            continue;
        }

        if (inDoubleQuote) {
            current += ch;
            if (ch === '\\' && next !== undefined) {
                current += next;
                i += 1;
            } else if (ch === '"' && next === '"') {
                current += next;
                i += 1;
            } else if (ch === '"') {
                inDoubleQuote = false;
            }
            continue;
        }

        if (inBacktick) {
            current += ch;
            if (ch === '`' && next === '`') {
                current += next;
                i += 1;
            } else if (ch === '`') {
                inBacktick = false;
            }
            continue;
        }

        if (ch === '-' && next === '-') {
            const third = input[i + 2];
            if (third === ' ' || third === '\t' || third === '\n' || third === undefined) {
                inLineComment = true;
                i += 1;
                continue;
            }
        }

        if (ch === '#') {
            inLineComment = true;
            continue;
        }

        if (ch === '/' && next === '*') {
            inBlockComment = true;
            isExecutableBlockComment = input[i + 2] === '!';
            if (isExecutableBlockComment) {
                current += '/*';
            }
            i += 1;
            continue;
        }

        if (ch === '\'') {
            inSingleQuote = true;
            current += ch;
            continue;
        }

        if (ch === '"') {
            inDoubleQuote = true;
            current += ch;
            continue;
        }

        if (ch === '`') {
            inBacktick = true;
            current += ch;
            continue;
        }

        if (ch === ';') {
            const trimmed = current.trim();
            if (trimmed.length > 0) {
                statements.push(trimmed);
            }
            current = '';
            continue;
        }

        current += ch;
    }

    if (inSingleQuote) throw new Error('Unclosed single quote in SQL migration');
    if (inDoubleQuote) throw new Error('Unclosed double quote in SQL migration');
    if (inBacktick) throw new Error('Unclosed backtick identifier in SQL migration');
    if (inBlockComment) throw new Error('Unclosed block comment in SQL migration');

    const trailing = current.trim();
    if (trailing.length > 0) {
        statements.push(trailing);
    }

    return statements;
};

const listMigrationFiles = (migrationsDir = DEFAULT_MIGRATIONS_DIR) => {
    if (!fs.existsSync(migrationsDir)) {
        return [];
    }

    const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
    const files = [];
    const seenStems = new Map();

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!MIGRATION_FILE_PATTERN.test(entry.name)) continue;

        const ext = path.extname(entry.name).toLowerCase();
        const stem = entry.name.slice(0, -ext.length);
        if (seenStems.has(stem)) {
            throw new Error(
                `Conflicting migration files share prefix "${stem}": ${seenStems.get(stem)} and ${entry.name}`
            );
        }
        seenStems.set(stem, entry.name);

        const filePath = path.join(migrationsDir, entry.name);
        const rawContent = fs.readFileSync(filePath, 'utf8');
        files.push({
            version: entry.name,
            filePath,
            type: ext === '.sql' ? 'sql' : 'js',
            checksum: computeChecksum(rawContent),
            rawContent
        });
    }

    files.sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
    return files;
};

const detectDialect = async (connection) => {
    const [rows] = await connection.query('SELECT VERSION() AS version, DATABASE() AS db_name');
    const version = toText(rows[0]?.version) || '';
    const dbName = toText(rows[0]?.db_name) || '';
    return {
        version,
        dbName,
        isMariaDB: /mariadb/i.test(version)
    };
};

const createMigrationContext = (connection, dialect) => {
    const hasTable = async (tableName) => {
        const [rows] = await connection.query(
            `SELECT 1 AS found
             FROM INFORMATION_SCHEMA.TABLES
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = ?
             LIMIT 1`,
            [tableName]
        );
        return rows.length > 0;
    };

    const hasColumn = async (tableName, columnName) => {
        const [rows] = await connection.query(
            `SELECT 1 AS found
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = ?
               AND COLUMN_NAME = ?
             LIMIT 1`,
            [tableName, columnName]
        );
        return rows.length > 0;
    };

    const hasIndex = async (tableName, indexName) => {
        const [rows] = await connection.query(
            `SELECT 1 AS found
             FROM INFORMATION_SCHEMA.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = ?
               AND INDEX_NAME = ?
             LIMIT 1`,
            [tableName, indexName]
        );
        return rows.length > 0;
    };

    const getForeignKeyDeleteRule = async (tableName, constraintName) => {
        const [rows] = await connection.query(
            `SELECT DELETE_RULE AS delete_rule
             FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS
             WHERE CONSTRAINT_SCHEMA = DATABASE()
               AND TABLE_NAME = ?
               AND CONSTRAINT_NAME = ?
             LIMIT 1`,
            [tableName, constraintName]
        );
        if (!rows.length) return null;
        const rule = toText(rows[0].delete_rule);
        return rule ? rule.trim().toUpperCase() : '';
    };

    const getCheckClause = async (tableName, constraintName) => {
        const mariaJoin = dialect.isMariaDB ? ' AND cc.TABLE_NAME = tc.TABLE_NAME' : '';
        const [rows] = await connection.query(
            `SELECT cc.CHECK_CLAUSE AS check_clause
             FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
             JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS cc
               ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
              AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME${mariaJoin}
             WHERE tc.CONSTRAINT_SCHEMA = DATABASE()
               AND tc.TABLE_NAME = ?
               AND tc.CONSTRAINT_NAME = ?
               AND tc.CONSTRAINT_TYPE = 'CHECK'
             LIMIT 1`,
            [tableName, constraintName]
        );
        if (!rows.length) return null;
        return toText(rows[0].check_clause);
    };

    const hasCheckConstraint = async (tableName, constraintName) =>
        (await getCheckClause(tableName, constraintName)) !== null;

    const dropCheckConstraint = async (tableName, constraintName) => {
        const safeTable = assertSafeIdentifier(tableName, 'table name');
        const safeConstraint = assertSafeIdentifier(constraintName, 'constraint name');
        const keyword = dialect.isMariaDB ? 'DROP CONSTRAINT' : 'DROP CHECK';
        await connection.query(`ALTER TABLE ${safeTable} ${keyword} ${safeConstraint}`);
    };

    return {
        version: dialect.version,
        dbName: dialect.dbName,
        isMariaDB: dialect.isMariaDB,
        assertSafeIdentifier,
        normalizeSqlExpr,
        hasTable,
        hasColumn,
        hasIndex,
        getForeignKeyDeleteRule,
        getCheckClause,
        hasCheckConstraint,
        dropCheckConstraint
    };
};

const ensureMigrationsTable = async (connection) => {
    await connection.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version VARCHAR(255) NOT NULL PRIMARY KEY,
          checksum CHAR(64) NOT NULL,
          applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB
    `);
};

const getMigrationStatus = async ({
    connection = null,
    pool = null,
    migrationsDir = DEFAULT_MIGRATIONS_DIR
} = {}) => {
    const ownsConnection = !connection;
    const conn = connection || (pool ? await pool.getConnection() : null);
    if (!conn) {
        throw new Error('getMigrationStatus requires a database connection or pool');
    }

    try {
        const dialect = await detectDialect(conn);
        const ctx = createMigrationContext(conn, dialect);
        const files = listMigrationFiles(migrationsDir);
        const fileMap = new Map(files.map((f) => [f.version, f]));

        const hasTable = await ctx.hasTable('schema_migrations');
        const appliedRows = hasTable
            ? (await conn.query('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC'))[0]
            : [];
        const appliedMap = new Map(appliedRows.map((r) => [toText(r.version), r]));

        const applied = [];
        const pending = [];
        const mismatched = [];
        const unknownApplied = [];

        for (const file of files) {
            const record = appliedMap.get(file.version);
            if (!record) {
                pending.push(file.version);
                continue;
            }
            const recordedChecksum = toText(record.checksum);
            if (recordedChecksum !== file.checksum) {
                mismatched.push({
                    version: file.version,
                    expected: recordedChecksum,
                    actual: file.checksum
                });
            } else {
                applied.push({
                    version: file.version,
                    applied_at: record.applied_at
                });
            }
        }

        for (const row of appliedRows) {
            const ver = toText(row.version);
            if (!fileMap.has(ver)) {
                unknownApplied.push(ver);
            }
        }

        return { dialect, applied, pending, mismatched, unknownApplied };
    } finally {
        if (ownsConnection) {
            conn.release();
        }
    }
};

const runMigrations = async ({
    connection = null,
    pool = null,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    lockTimeoutSeconds = 30,
    requireBaseSchema = true,
    log = logger
} = {}) => {
    const ownsConnection = !connection;
    const conn = connection || (pool ? await pool.getConnection() : null);
    if (!conn) {
        throw new Error('runMigrations requires a database connection or pool');
    }

    let hasLock = false;
    let releaseLockFailed = false;

    try {
        const [lockRows] = await conn.query(
            'SELECT GET_LOCK(?, ?) AS acquired',
            [MIGRATION_LOCK_NAME, lockTimeoutSeconds]
        );
        hasLock = Number(lockRows[0]?.acquired) === 1;
        if (!hasLock) {
            throw new Error(
                `Could not acquire database migration lock "${MIGRATION_LOCK_NAME}" within ${lockTimeoutSeconds}s`
            );
        }

        const dialect = await detectDialect(conn);
        const ctx = createMigrationContext(conn, dialect);

        if (requireBaseSchema && !(await ctx.hasTable('users'))) {
            throw new Error(
                `Base schema table "users" was not found in database "${dialect.dbName || '(unknown)'}". ` +
                'Import src/database/db.sql first before running incremental migrations.'
            );
        }

        await ensureMigrationsTable(conn);

        const [appliedRows] = await conn.query(
            'SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
        );
        const appliedMap = new Map(appliedRows.map((r) => [toText(r.version), toText(r.checksum)]));
        const files = listMigrationFiles(migrationsDir);

        for (const file of files) {
            if (!appliedMap.has(file.version)) continue;
            const recordedChecksum = appliedMap.get(file.version);
            if (recordedChecksum !== file.checksum) {
                throw new Error(
                    `Migration checksum mismatch for "${file.version}" (recorded: ${recordedChecksum}, current: ${file.checksum}). ` +
                    'Do not edit already-applied migrations; create a new migration file instead.'
                );
            }
        }

        const appliedNow = [];
        let skipped = 0;

        for (const file of files) {
            if (appliedMap.has(file.version)) {
                skipped += 1;
                continue;
            }

            if (file.type === 'sql') {
                const statements = splitSqlStatements(file.rawContent);
                if (statements.length === 0) {
                    throw new Error(`SQL migration "${file.version}" contains no executable statements`);
                }
                for (const stmt of statements) {
                    await conn.query(stmt);
                }
            } else {
                const migrationModule = require(file.filePath);
                if (!migrationModule || typeof migrationModule.up !== 'function') {
                    throw new Error(`JS migration "${file.version}" must export an async up(connection, ctx) function`);
                }
                await migrationModule.up(conn, ctx);
            }

            await conn.query(
                'INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)',
                [file.version, file.checksum]
            );
            appliedNow.push(file.version);
            if (log && typeof log.info === 'function') {
                log.info(`[INFO] [migrate] Applied ${file.version}`);
            }
        }

        return {
            dialect,
            applied: appliedNow,
            skipped
        };
    } finally {
        if (hasLock) {
            try {
                await conn.query('SELECT RELEASE_LOCK(?)', [MIGRATION_LOCK_NAME]);
            } catch (releaseErr) {
                releaseLockFailed = true;
                if (log && typeof log.error === 'function') {
                    log.error('[ERROR] [migrate] Failed to release migration lock:', releaseErr.message);
                }
            }
        }
        if (ownsConnection) {
            if (releaseLockFailed && typeof conn.destroy === 'function') {
                conn.destroy();
            } else if (typeof conn.release === 'function') {
                conn.release();
            } else if (typeof conn.end === 'function') {
                await conn.end();
            }
        } else if (releaseLockFailed) {
            conn.__migrationLockReleaseFailed = true;
        }
    }
};

const runCli = async () => {
    require('dotenv').config({ path: path.join(__dirname, '../../.env') });
    const showStatus = process.argv.includes('--status');

    const dbConfig = {
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT) || 3306,
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'coffee_pos'
    };

    let connection = null;
    try {
        connection = await mysql.createConnection(dbConfig);

        if (showStatus) {
            const status = await getMigrationStatus({ connection });
            const engine = status.dialect.isMariaDB ? 'MariaDB' : 'MySQL';
            logger.info(`[INFO] [migrate] Database: ${status.dialect.dbName} (${engine} ${status.dialect.version})`);
            logger.info(`[INFO] [migrate] Applied: ${status.applied.length}, Pending: ${status.pending.length}, Mismatched: ${status.mismatched.length}`);
            for (const item of status.applied) {
                logger.info(`  [applied]  ${item.version}`);
            }
            for (const ver of status.pending) {
                logger.info(`  [pending]  ${ver}`);
            }
            for (const bad of status.mismatched) {
                logger.error(`  [mismatch] ${bad.version} (db=${bad.expected}, file=${bad.actual})`);
            }
            for (const unknown of status.unknownApplied) {
                logger.warn(`  [unknown]  ${unknown} (recorded in DB, missing from disk)`);
            }
            if (status.mismatched.length > 0) {
                process.exitCode = 1;
            }
            return;
        }

        const result = await runMigrations({ connection });
        const engine = result.dialect.isMariaDB ? 'MariaDB' : 'MySQL';
        if (result.applied.length === 0) {
            logger.info(
                `[INFO] [migrate] Database "${result.dialect.dbName}" (${engine} ${result.dialect.version}) is up to date (${result.skipped} applied).`
            );
        } else {
            logger.info(
                `[INFO] [migrate] Completed on "${result.dialect.dbName}" (${engine} ${result.dialect.version}): ${result.applied.length} applied, ${result.skipped} skipped.`
            );
        }
    } catch (error) {
        logger.error('[ERROR] [migrate] Migration failed:', error);
        process.exitCode = 1;
    } finally {
        if (connection) {
            try {
                if (connection.__migrationLockReleaseFailed && typeof connection.destroy === 'function') {
                    connection.destroy();
                } else {
                    await connection.end();
                }
            } catch (_) {}
        }
    }
};

if (require.main === module) {
    runCli();
}

module.exports = {
    MIGRATION_LOCK_NAME,
    DEFAULT_MIGRATIONS_DIR,
    computeChecksum,
    splitSqlStatements,
    listMigrationFiles,
    detectDialect,
    createMigrationContext,
    ensureMigrationsTable,
    getMigrationStatus,
    runMigrations
};
