/**
 * Baseline migration 003 (commit 97b64b1):
 * - Add recipes.scale_by_sugar BOOLEAN NOT NULL DEFAULT FALSE
 * - Update order_items.chk_order_items_sugar from <= 100 to <= 150
 *
 * Idempotent & compatible with both MySQL 8.0+ and MariaDB 10.11+.
 */
const up = async (connection, ctx) => {
    if (!(await ctx.hasColumn('recipes', 'scale_by_sugar'))) {
        await connection.query(`
            ALTER TABLE recipes
              ADD COLUMN scale_by_sugar BOOLEAN NOT NULL DEFAULT FALSE AFTER quantity
        `);
    }

    const sugarClause = ctx.normalizeSqlExpr(
        await ctx.getCheckClause('order_items', 'chk_order_items_sugar')
    );
    if (!/\bsugar_level\s*<=\s*150\b/.test(sugarClause)) {
        if (sugarClause) {
            await ctx.dropCheckConstraint('order_items', 'chk_order_items_sugar');
        }
        await connection.query(`
            ALTER TABLE order_items
              ADD CONSTRAINT chk_order_items_sugar
              CHECK (sugar_level IS NULL OR sugar_level <= 150)
        `);
    }
};

module.exports = { up };
