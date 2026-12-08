/**
 * Baseline migration 002 (commits 2c0f364 & 89d814b):
 * - Ensure discount_codes table exists
 * - Ensure orders.discount_code_id column & index exist
 * - Ensure fk_orders_discount_code uses default RESTRICT (no ON DELETE SET NULL, avoiding MySQL 8 ERROR 3823)
 * - Ensure chk_orders_discount_approval enforces discount_code_id IS NULL when discount_type = 'NONE'
 *
 * Idempotent & compatible with both MySQL 8.0+ and MariaDB 10.11+.
 */
const up = async (connection, ctx) => {
    await connection.query(`
        CREATE TABLE IF NOT EXISTS discount_codes (
          id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
          code VARCHAR(50) NOT NULL COMMENT 'Uppercase promo code e.g. VIP10, OPENING20',
          name VARCHAR(150) NOT NULL COMMENT 'Promotion title/reason shown on receipt',
          description VARCHAR(500) NULL,
          discount_type ENUM('PERCENT', 'FIXED') NOT NULL,
          discount_value DECIMAL(12,2) NOT NULL COMMENT 'Percentage (0.01-100) or Fixed USD amount',
          min_order_amount DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT 'Minimum order subtotal (USD) required',
          max_uses INT UNSIGNED NULL COMMENT 'Maximum total times this code can be used (NULL = unlimited)',
          used_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Number of active/paid orders that used this code',
          starts_at DATETIME NULL COMMENT 'Optional start date/time of validity',
          expires_at DATETIME NULL COMMENT 'Optional expiration date/time of validity',
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          created_by BIGINT UNSIGNED NOT NULL COMMENT 'OWNER user who created this discount code',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            ON UPDATE CURRENT_TIMESTAMP,

          UNIQUE KEY uq_discount_codes_code (code),
          KEY idx_discount_codes_active_dates (is_active, starts_at, expires_at),
          KEY idx_discount_codes_creator (created_by),

          CONSTRAINT fk_discount_codes_creator
            FOREIGN KEY (created_by) REFERENCES users(id),

          CONSTRAINT chk_discount_codes_code
            CHECK (CHAR_LENGTH(TRIM(code)) > 0),

          CONSTRAINT chk_discount_codes_name
            CHECK (CHAR_LENGTH(TRIM(name)) > 0),

          CONSTRAINT chk_discount_codes_value CHECK (
            discount_value > 0
            AND (
              discount_type = 'FIXED'
              OR (discount_type = 'PERCENT' AND discount_value <= 100)
            )
          ),

          CONSTRAINT chk_discount_codes_limits CHECK (
            min_order_amount >= 0
            AND (max_uses IS NULL OR max_uses > 0)
            AND (max_uses IS NULL OR used_count <= max_uses)
          ),

          CONSTRAINT chk_discount_codes_dates CHECK (
            starts_at IS NULL
            OR expires_at IS NULL
            OR expires_at > starts_at
          )
        ) ENGINE=InnoDB
    `);

    if (!(await ctx.hasColumn('orders', 'discount_code_id'))) {
        await connection.query(`
            ALTER TABLE orders
              ADD COLUMN discount_code_id BIGINT UNSIGNED NULL AFTER subtotal
        `);
    }

    if (!(await ctx.hasIndex('orders', 'idx_orders_discount_code'))) {
        await connection.query(`
            ALTER TABLE orders
              ADD KEY idx_orders_discount_code (discount_code_id)
        `);
    }

    // Drop ON DELETE SET NULL BEFORE updating chk_orders_discount_approval (prevents MySQL 8.0 ERROR 3823)
    const deleteRule = await ctx.getForeignKeyDeleteRule('orders', 'fk_orders_discount_code');
    if (deleteRule === null) {
        await connection.query(`
            ALTER TABLE orders
              ADD CONSTRAINT fk_orders_discount_code
              FOREIGN KEY (discount_code_id) REFERENCES discount_codes(id)
        `);
    } else if (deleteRule === 'SET NULL') {
        await connection.query('ALTER TABLE orders DROP FOREIGN KEY fk_orders_discount_code');
        await connection.query(`
            ALTER TABLE orders
              ADD CONSTRAINT fk_orders_discount_code
              FOREIGN KEY (discount_code_id) REFERENCES discount_codes(id)
        `);
    }

    const approvalClause = ctx.normalizeSqlExpr(
        await ctx.getCheckClause('orders', 'chk_orders_discount_approval')
    );
    if (!/\bdiscount_code_id\s+is\s+null\b/.test(approvalClause)) {
        const [badRows] = await connection.query(
            `SELECT COUNT(*) AS cnt FROM orders WHERE discount_type = 'NONE' AND discount_code_id IS NOT NULL`
        );
        const badCount = Number(badRows[0]?.cnt || 0);
        if (badCount > 0) {
            throw new Error(
                `Cannot update chk_orders_discount_approval: ${badCount} order(s) have discount_type='NONE' with non-null discount_code_id.`
            );
        }
        if (approvalClause) {
            await ctx.dropCheckConstraint('orders', 'chk_orders_discount_approval');
        }
        await connection.query(`
            ALTER TABLE orders
              ADD CONSTRAINT chk_orders_discount_approval CHECK (
                (
                  discount_type = 'NONE'
                  AND discount_code_id IS NULL
                  AND discount_value = 0
                  AND discount_amount = 0
                  AND discount_approved_by IS NULL
                  AND discount_reason IS NULL
                )
                OR
                (
                  discount_type IN ('PERCENT', 'FIXED')
                  AND discount_value > 0
                  AND discount_approved_by IS NOT NULL
                  AND discount_reason IS NOT NULL
                  AND CHAR_LENGTH(TRIM(discount_reason)) > 0
                )
              )
        `);
    }
};

module.exports = { up };
