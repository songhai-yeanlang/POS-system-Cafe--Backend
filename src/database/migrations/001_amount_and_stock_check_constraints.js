/**
 * Baseline migration 001 (commit 37fb291):
 * - ingredients.chk_ingredients_minimum: enforce minimum_stock >= 0 AND current_stock >= 0
 * - payments.chk_payments_amount: allow amount >= 0 AND amount_usd >= 0 ($0 comp orders)
 * - refunds.chk_refunds_amount: allow amount >= 0 AND amount_usd >= 0
 *
 * Idempotent & compatible with both MySQL 8.0+ and MariaDB 10.11+.
 */
const up = async (connection, ctx) => {
    const ingClause = ctx.normalizeSqlExpr(
        await ctx.getCheckClause('ingredients', 'chk_ingredients_minimum')
    );
    const hasIngCheck = /\bminimum_stock\s*>=\s*0\b/.test(ingClause) && /\bcurrent_stock\s*>=\s*0\b/.test(ingClause);
    if (!hasIngCheck) {
        const [negRows] = await connection.query(
            'SELECT COUNT(*) AS cnt FROM ingredients WHERE current_stock < 0'
        );
        const negativeCount = Number(negRows[0]?.cnt || 0);
        if (negativeCount > 0) {
            throw new Error(
                `Cannot add current_stock >= 0 check: ${negativeCount} ingredient row(s) currently have negative current_stock.`
            );
        }
        if (ingClause) {
            await ctx.dropCheckConstraint('ingredients', 'chk_ingredients_minimum');
        }
        await connection.query(`
            ALTER TABLE ingredients
              ADD CONSTRAINT chk_ingredients_minimum
              CHECK (minimum_stock >= 0 AND current_stock >= 0)
        `);
    }

    const payClause = ctx.normalizeSqlExpr(
        await ctx.getCheckClause('payments', 'chk_payments_amount')
    );
    const hasPayCheck = /\bamount\s*>=\s*0\b/.test(payClause) && /\bamount_usd\s*>=\s*0\b/.test(payClause);
    if (!hasPayCheck) {
        if (payClause) {
            await ctx.dropCheckConstraint('payments', 'chk_payments_amount');
        }
        await connection.query(`
            ALTER TABLE payments
              ADD CONSTRAINT chk_payments_amount CHECK (
                amount >= 0
                AND amount_usd >= 0
                AND received_amount >= amount
                AND change_usd >= 0
                AND change_khr >= 0
              )
        `);
    }

    const refClause = ctx.normalizeSqlExpr(
        await ctx.getCheckClause('refunds', 'chk_refunds_amount')
    );
    const hasRefCheck = /\bamount\s*>=\s*0\b/.test(refClause) && /\bamount_usd\s*>=\s*0\b/.test(refClause);
    if (!hasRefCheck) {
        if (refClause) {
            await ctx.dropCheckConstraint('refunds', 'chk_refunds_amount');
        }
        await connection.query(`
            ALTER TABLE refunds
              ADD CONSTRAINT chk_refunds_amount CHECK (
                amount >= 0
                AND amount_usd >= 0
                AND CHAR_LENGTH(TRIM(reason)) > 0
              )
        `);
    }
};

module.exports = { up };
