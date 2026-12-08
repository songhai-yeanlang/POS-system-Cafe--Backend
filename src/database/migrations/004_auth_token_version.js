/**
 * Baseline migration 004 (commit f539101):
 * - Ensure users.token_version INT UNSIGNED NOT NULL DEFAULT 1 + chk_users_token_version
 * - On first upgrade (when token_version column is added), purge pre-C3 plaintext password_resets.reset_token
 *
 * Idempotent & compatible with both MySQL 8.0+ and MariaDB 10.11+.
 */
const up = async (connection, ctx) => {
    if (!(await ctx.hasColumn('users', 'token_version'))) {
        await connection.query(`
            ALTER TABLE users
              ADD COLUMN token_version INT UNSIGNED NOT NULL DEFAULT 1 AFTER is_active,
              ADD CONSTRAINT chk_users_token_version CHECK (token_version >= 1)
        `);
        if (await ctx.hasTable('password_resets')) {
            await connection.query(
                'UPDATE password_resets SET reset_token = NULL, is_used = TRUE WHERE reset_token IS NOT NULL'
            );
        }
        return;
    }

    if (!(await ctx.hasCheckConstraint('users', 'chk_users_token_version'))) {
        await connection.query(`
            ALTER TABLE users
              ADD CONSTRAINT chk_users_token_version CHECK (token_version >= 1)
        `);
    }
};

module.exports = { up };
