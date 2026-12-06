const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DB_SQL_PATH = path.resolve(__dirname, '../src/database/db.sql');

const listSqlFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listSqlFiles(full));
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.sql')) {
            out.push(full);
        }
    }
    return out;
};

/**
 * Lexically inspect SQL text for MySQL 8.0/8.4 `--` comment compliance, quote/paren balance,
 * per-statement paren balance, token-preserving block comment stripping, and quote-masked code output.
 */
const scanMySqlFile = (sqlText) => {
    const lines = sqlText.split(/\r?\n/);
    const invalidDashComments = [];
    const statementParenMismatches = [];
    const statements = [];
    const codeOnlyStatements = [];
    const codeOnlyLines = [];

    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inBacktick = false;
    let inBlockComment = false;
    let parenDepth = 0;
    let minParenDepth = 0;
    let currentStmt = '';
    let currentCodeOnlyStmt = '';

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx];
        const lineNo = lineIdx + 1;
        let codeOut = '';

        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            const next = line[i + 1];

            if (inBlockComment) {
                if (ch === '*' && next === '/') {
                    inBlockComment = false;
                    // Emit space so closing `*/` preserves token separation (e.g. `CREATE/*c*/TABLE` -> `CREATE TABLE`)
                    codeOut += ' ';
                    currentStmt += ' ';
                    currentCodeOnlyStmt += ' ';
                    i += 1;
                }
                continue;
            }

            if (inSingleQuote) {
                currentStmt += ch;
                if (ch === '\\' && next !== undefined) {
                    currentStmt += next;
                    i += 1;
                } else if (ch === '\'' && next === '\'') {
                    currentStmt += next;
                    i += 1;
                } else if (ch === '\'') {
                    inSingleQuote = false;
                    codeOut += '\'';
                    currentCodeOnlyStmt += '\'';
                }
                continue;
            }

            if (inDoubleQuote) {
                currentStmt += ch;
                if (ch === '\\' && next !== undefined) {
                    currentStmt += next;
                    i += 1;
                } else if (ch === '"' && next === '"') {
                    currentStmt += next;
                    i += 1;
                } else if (ch === '"') {
                    inDoubleQuote = false;
                    codeOut += '"';
                    currentCodeOnlyStmt += '"';
                }
                continue;
            }

            if (inBacktick) {
                codeOut += ch;
                currentStmt += ch;
                currentCodeOnlyStmt += ch;
                if (ch === '`' && next === '`') {
                    codeOut += next;
                    currentStmt += next;
                    currentCodeOnlyStmt += next;
                    i += 1;
                } else if (ch === '`') {
                    inBacktick = false;
                }
                continue;
            }

            if (ch === '\'') {
                inSingleQuote = true;
                codeOut += '\'';
                currentStmt += ch;
                currentCodeOnlyStmt += '\'';
                continue;
            }
            if (ch === '"') {
                inDoubleQuote = true;
                codeOut += '"';
                currentStmt += ch;
                currentCodeOnlyStmt += '"';
                continue;
            }
            if (ch === '`') {
                inBacktick = true;
                codeOut += ch;
                currentStmt += ch;
                currentCodeOnlyStmt += ch;
                continue;
            }
            if (ch === '/' && next === '*') {
                inBlockComment = true;
                i += 1;
                continue;
            }
            if (ch === '#') {
                break;
            }
            if (ch === '-' && next === '-') {
                const afterDashes = line[i + 2];
                // MySQL requires ASCII whitespace (space, tab, form-feed, vertical-tab) or EOL immediately after `--`
                if (afterDashes !== undefined && !/[ \t\f\v]/.test(afterDashes)) {
                    invalidDashComments.push({ lineNo, text: line });
                }
                break;
            }

            if (ch === '(') parenDepth += 1;
            if (ch === ')') {
                parenDepth -= 1;
                if (parenDepth < minParenDepth) minParenDepth = parenDepth;
            }

            if (ch === ';') {
                if (parenDepth !== 0) {
                    statementParenMismatches.push({ lineNo, parenDepth });
                }
                const trimmed = currentStmt.trim();
                const trimmedCode = currentCodeOnlyStmt.trim();
                if (trimmed) statements.push(trimmed);
                if (trimmedCode) codeOnlyStatements.push(trimmedCode);
                currentStmt = '';
                currentCodeOnlyStmt = '';
                codeOut += ch;
                continue;
            }

            codeOut += ch;
            currentStmt += ch;
            currentCodeOnlyStmt += ch;
        }

        codeOnlyLines.push(codeOut);
        currentStmt += '\n';
        currentCodeOnlyStmt += '\n';
    }

    const trailingStmt = currentStmt.trim();
    const trailingCode = currentCodeOnlyStmt.trim();
    if (trailingStmt) statements.push(trailingStmt);
    if (trailingCode) codeOnlyStatements.push(trailingCode);

    return {
        invalidDashComments,
        statementParenMismatches,
        unclosedSingleQuote: inSingleQuote,
        unclosedDoubleQuote: inDoubleQuote,
        unclosedBacktick: inBacktick,
        unclosedBlockComment: inBlockComment,
        parenDepth,
        minParenDepth,
        statements,
        codeOnlyStatements,
        codeOnlySql: codeOnlyLines.join('\n')
    };
};

/**
 * Extract all balanced `CHECK (...)` clause bodies from a quote-masked CREATE TABLE statement.
 */
const extractCheckClauses = (codeOnlyStmt) => {
    const clauses = [];
    const checkRegex = /\bCHECK\s*\(/gi;
    let match;
    while ((match = checkRegex.exec(codeOnlyStmt)) !== null) {
        let depth = 1;
        const start = match.index + match[0].length;
        let idx = start;
        while (idx < codeOnlyStmt.length && depth > 0) {
            if (codeOnlyStmt[idx] === '(') depth += 1;
            else if (codeOnlyStmt[idx] === ')') depth -= 1;
            idx += 1;
        }
        clauses.push(codeOnlyStmt.slice(start, idx - 1));
    }
    return clauses;
};

/**
 * Detect MySQL 8.0.16+/8.4 ERROR 3823: column used in BOTH a modifying FK referential action
 * (ON DELETE/UPDATE with SET NULL, CASCADE, or SET DEFAULT) AND a CHECK constraint on the same table.
 */
const findFkCheckOverlaps = (codeOnlyTableStmt) => {
    const overlaps = [];
    const checkClauses = extractCheckClauses(codeOnlyTableStmt);
    if (checkClauses.length === 0) return overlaps;

    const fkActionRegex =
        /\bFOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+(?:`?[a-zA-Z0-9_]+`?\.)?`?[a-zA-Z0-9_]+`?\s*\([^)]+\)([^,;]*)/gi;
    let fkMatch;
    while ((fkMatch = fkActionRegex.exec(codeOnlyTableStmt)) !== null) {
        const actionClause = fkMatch[2] || '';
        if (!/\bON\s+(?:DELETE|UPDATE)\s+(?:SET\s+NULL|CASCADE|SET\s+DEFAULT)\b/i.test(actionClause)) {
            continue;
        }
        const fkCols = fkMatch[1]
            .split(',')
            .map((c) => c.trim().replace(/^`|`$/g, ''))
            .filter(Boolean);

        for (const col of fkCols) {
            const colRegex = new RegExp(`(?<![a-zA-Z0-9_])${col}(?![a-zA-Z0-9_])`, 'i');
            if (checkClauses.some((body) => colRegex.test(body))) {
                overlaps.push(col);
            }
        }
    }
    return overlaps;
};

/**
 * Detect MySQL 8.0/8.4 ERROR 1064: any SELECT clause that has a WHERE clause at the same
 * parenthesis depth without a preceding FROM clause (e.g., missing `FROM DUAL`).
 */
const findSelectWhereWithoutFrom = (codeOnlyStmt) => {
    const violations = [];
    const tokens = [];
    let depth = 0;
    const tokenRegex = /[()]|\b[a-zA-Z_][a-zA-Z0-9_]*\b/g;
    let m;
    while ((m = tokenRegex.exec(codeOnlyStmt)) !== null) {
        const tok = m[0];
        if (tok === '(') {
            depth += 1;
        } else if (tok === ')') {
            depth -= 1;
        } else {
            tokens.push({ word: tok.toUpperCase(), depth });
        }
    }

    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].word !== 'SELECT') continue;
        const selectDepth = tokens[i].depth;
        let sawFrom = false;
        for (let j = i + 1; j < tokens.length; j++) {
            if (tokens[j].depth < selectDepth) break;
            if (tokens[j].depth > selectDepth) continue;
            const w = tokens[j].word;
            if (w === 'UNION' || w === 'INTERSECT' || w === 'EXCEPT') break;
            if (w === 'FROM') {
                sawFrom = true;
            } else if (w === 'WHERE' && !sawFrom) {
                violations.push(codeOnlyStmt.slice(0, 120));
                break;
            }
        }
    }
    return violations;
};

/**
 * Validate MySQL 8.0/8.4 schema & DML structural rules on quote-masked SQL statements.
 */
const validateSchemaStatements = (scan) => {
    const definedTables = new Set();
    const tableOrder = [];
    const constraintNames = new Set();
    const errors = [];

    if (/,\s*\)/.test(scan.codeOnlySql)) {
        errors.push('Trailing comma before closing parenthesis');
    }

    for (const stmt of scan.codeOnlyStatements) {
        const selectWhereErrors = findSelectWhereWithoutFrom(stmt);
        for (const v of selectWhereErrors) {
            errors.push(`SELECT ... WHERE without FROM clause (add FROM DUAL): ${v}`);
        }

        const createMatch = stmt.match(
            /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`?[a-zA-Z0-9_]+`?\.)?`?([a-zA-Z0-9_]+)`?\s*\(/i
        );
        if (createMatch) {
            const tableName = createMatch[1];
            const lowerTable = tableName.toLowerCase();
            if (definedTables.has(lowerTable)) {
                errors.push(`Duplicate CREATE TABLE for '${tableName}'`);
            }
            definedTables.add(lowerTable);
            tableOrder.push(tableName);

            if (!/\bENGINE\s*=\s*InnoDB\b/i.test(stmt)) {
                errors.push(`Table '${tableName}' must specify ENGINE=InnoDB`);
            }

            for (const cMatch of stmt.matchAll(/\bCONSTRAINT\s+`?([a-zA-Z0-9_]+)`?/gi)) {
                const cName = cMatch[1].toLowerCase();
                if (constraintNames.has(cName)) {
                    errors.push(`Duplicate CONSTRAINT name '${cMatch[1]}'`);
                }
                constraintNames.add(cName);
            }

            for (const refMatch of stmt.matchAll(/\bREFERENCES\s+(?:`?[a-zA-Z0-9_]+`?\.)?`?([a-zA-Z0-9_]+)`?\s*\(/gi)) {
                const refTable = refMatch[1];
                if (!definedTables.has(refTable.toLowerCase())) {
                    errors.push(`Table '${tableName}' references undefined/later table '${refTable}'`);
                }
            }

            const overlaps = findFkCheckOverlaps(stmt);
            for (const col of overlaps) {
                errors.push(`MySQL ERROR 3823 in '${tableName}': column '${col}' used in both FK referential action and CHECK constraint`);
            }
            continue;
        }

        const insertMatch = stmt.match(/^INSERT\s+(?:IGNORE\s+)?INTO\s+(?:`?[a-zA-Z0-9_]+`?\.)?`?([a-zA-Z0-9_]+)`?/i);
        if (insertMatch && !definedTables.has(insertMatch[1].toLowerCase())) {
            errors.push(`INSERT INTO references undefined table '${insertMatch[1]}'`);
        }

        const alterMatch = stmt.match(/^ALTER\s+TABLE\s+(?:`?[a-zA-Z0-9_]+`?\.)?`?([a-zA-Z0-9_]+)`?/i);
        if (alterMatch && !definedTables.has(alterMatch[1].toLowerCase())) {
            errors.push(`ALTER TABLE references undefined table '${alterMatch[1]}'`);
        }

        for (const refMatch of stmt.matchAll(/\bREFERENCES\s+(?:`?[a-zA-Z0-9_]+`?\.)?`?([a-zA-Z0-9_]+)`?\s*\(/gi)) {
            const refTable = refMatch[1];
            if (!definedTables.has(refTable.toLowerCase())) {
                errors.push(`Statement references undefined table '${refTable}'`);
            }
        }
    }

    return { definedTables, tableOrder, errors };
};

describe('Critical Finding #8: db.sql MySQL 8.0/8.4 syntax & schema import hygiene', () => {
    it('has zero malformed MySQL `--` comments, quote/paren errors, or trailing commas across all .sql files under src/', () => {
        const srcRoot = path.resolve(__dirname, '../src');
        const sqlFiles = listSqlFiles(srcRoot);
        assert.ok(sqlFiles.length >= 1, 'Expected at least one .sql file under src/');

        for (const sqlFile of sqlFiles) {
            const raw = fs.readFileSync(sqlFile, 'utf8');
            const rel = path.relative(srcRoot, sqlFile);
            assert.notEqual(raw.charCodeAt(0), 0xfeff, `${rel} must not start with UTF-8 BOM`);
            const scan = scanMySqlFile(raw);
            assert.deepEqual(scan.invalidDashComments, [], `Malformed MySQL '--' comment(s) in ${rel}: ${JSON.stringify(scan.invalidDashComments)}`);
            assert.deepEqual(scan.statementParenMismatches, [], `Cross-statement parenthesis mismatch in ${rel}: ${JSON.stringify(scan.statementParenMismatches)}`);
            assert.equal(scan.unclosedSingleQuote, false, `Unclosed single quote in ${rel}`);
            assert.equal(scan.unclosedDoubleQuote, false, `Unclosed double quote in ${rel}`);
            assert.equal(scan.unclosedBacktick, false, `Unclosed backtick in ${rel}`);
            assert.equal(scan.unclosedBlockComment, false, `Unclosed block comment in ${rel}`);
            assert.equal(scan.minParenDepth, 0, `Unexpected closing parenthesis in ${rel}`);
            assert.equal(scan.parenDepth, 0, `Unbalanced parentheses in ${rel}`);
            assert.equal(/,\s*\)/.test(scan.codeOnlySql), false, `Trailing comma before closing parenthesis in ${rel}`);
        }
    });

    it('lexer & schema validators catch real MySQL 8.0/8.4 errors (--3., ERROR 3823, missing FROM DUAL, schema-qualified undefined FK, cross-stmt parens, /*c*/ spacing) while allowing valid constructs', () => {
        // 1. Malformed `--` comments (start, inline, triple-dash, NBSP, right after `;`)
        const badComments = scanMySqlFile('--3. SETTINGS\r\nSELECT 1; --inline-bad\nSELECT 2;---triple\nSELECT 3;--\u00A0nbsp');
        assert.deepEqual(badComments.invalidDashComments.map((x) => x.lineNo), [1, 2, 3, 4]);

        // 2. Escaped quotes (`\\'`, `''`, `\\"`), block comment spacing, and string-masked structural scanning
        const validComplex = scanMySqlFile(
            "-- 3. SETTINGS\n--\n" +
            "CREATE/*c*/TABLE t (id INT PRIMARY KEY, note VARCHAR(50) COMMENT 'a, ) REFERENCES ghost(id) \\' \\\\ ''ok'' --not-bad') ENGINE=InnoDB;\n" +
            "INSERT INTO t SELECT 1, 'x' FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM t WHERE id = 1);#hash\n"
        );
        assert.deepEqual(validComplex.invalidDashComments, []);
        assert.equal(validComplex.unclosedSingleQuote, false);
        assert.equal(validComplex.parenDepth, 0);
        assert.deepEqual(validateSchemaStatements(validComplex).errors, []);

        // 3. Unclosed quotes/block comments & cross-statement paren mismatch
        assert.equal(scanMySqlFile("SELECT 'unclosed;").unclosedSingleQuote, true);
        assert.equal(scanMySqlFile('SELECT /*/').unclosedBlockComment, true);
        assert.equal(scanMySqlFile('SET a = (1; SELECT 1);').statementParenMismatches.length, 1);

        // 4. MySQL 8.0.16+ ERROR 3823 (FK ON DELETE SET NULL + CHECK on same column) caught; default RESTRICT allowed
        const err3823 = validateSchemaStatements(
            scanMySqlFile(`
                CREATE TABLE parent (id INT PRIMARY KEY) ENGINE=InnoDB;
                CREATE TABLE child (
                    id INT PRIMARY KEY,
                    parent_id INT NULL,
                    CONSTRAINT fk_c FOREIGN KEY (parent_id) REFERENCES parent(id) ON DELETE SET NULL,
                    CONSTRAINT chk_c CHECK (parent_id IS NULL OR id > 0)
                ) ENGINE=InnoDB;
            `)
        );
        assert.ok(err3823.errors.some((e) => /ERROR 3823/i.test(e)), `Expected ERROR 3823 detection, got: ${err3823.errors}`);

        const validRestrict = validateSchemaStatements(
            scanMySqlFile(`
                CREATE TABLE parent (id INT PRIMARY KEY) ENGINE=InnoDB;
                CREATE TABLE child (
                    id INT PRIMARY KEY,
                    parent_id INT NULL,
                    CONSTRAINT fk_c FOREIGN KEY (parent_id) REFERENCES parent(id),
                    CONSTRAINT chk_c CHECK (parent_id IS NULL OR id > 0)
                ) ENGINE=InnoDB;
            `)
        );
        assert.deepEqual(validRestrict.errors, []);

        // 5. MySQL 8.0 ERROR 1064 (SELECT ... WHERE without FROM DUAL) caught
        const missingFromDual = validateSchemaStatements(
            scanMySqlFile(`
                CREATE TABLE settings (id INT PRIMARY KEY) ENGINE=InnoDB;
                INSERT INTO settings (id) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM settings WHERE id = 1);
            `)
        );
        assert.ok(missingFromDual.errors.some((e) => /FROM DUAL/i.test(e)), `Expected FROM DUAL violation, got: ${missingFromDual.errors}`);

        // 6. Schema-qualified undefined FK & undefined INSERT/ALTER targets caught
        const badRefs = validateSchemaStatements(
            scanMySqlFile(`
                CREATE TABLE a (
                    id INT PRIMARY KEY,
                    CONSTRAINT fk_a FOREIGN KEY (id) REFERENCES/*c*/coffee_pos.ghost(id)
                ) ENGINE=InnoDB;
                INSERT INTO missing_tbl (id) VALUES (1);
                ALTER TABLE missing_tbl ADD COLUMN x INT;
            `)
        );
        assert.equal(badRefs.errors.length, 3);
    });

    it('db.sql passes all MySQL 8.0/8.4 DDL/DML checks across all 19 InnoDB tables with zero errors', () => {
        const raw = fs.readFileSync(DB_SQL_PATH, 'utf8');
        const scan = scanMySqlFile(raw);
        const { tableOrder, errors } = validateSchemaStatements(scan);

        assert.deepEqual(errors, [], `Schema validation failed on src/database/db.sql:\n${errors.join('\n')}`);
        assert.deepEqual(tableOrder, [
            'users',
            'password_resets',
            'settings',
            'categories',
            'products',
            'product_variants',
            'ingredients',
            'recipes',
            'shifts',
            'discount_codes',
            'orders',
            'order_items',
            'order_item_addons',
            'payments',
            'refunds',
            'stock_movements',
            'expenses',
            'audit_logs',
            'refresh_tokens'
        ]);
        assert.match(raw, /^-- 3\. SETTINGS\r?$/m, 'Expected valid "-- 3. SETTINGS" header comment');
        assert.match(raw, /SELECT 1, 'Coffee Shop', 4100\.000000\r?\nFROM DUAL\r?\nWHERE NOT EXISTS/i, 'Expected valid FROM DUAL in settings seed');
    });
});
