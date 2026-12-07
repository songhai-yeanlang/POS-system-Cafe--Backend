const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { connection: pool } = require('../../config/db.config');
const authModel = require('./auth.model');
const auditLogsModel = require('../audit-logs/audit-logs.model');
const ApiError = require('../../utils/api-error');
const env = require('../../config/env.config');
const mailer = require('../../utils/mailer.util');

const REFRESH_TOKEN_EXPIRY_DAYS = 7;

const hashToken = (token) => {
    return crypto.createHash('sha256').update(token).digest('hex');
};

const generateRefreshTokenString = () => {
    return crypto.randomBytes(40).toString('hex');
};

const parsePositiveSafeInt = (value) => {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 1 ? value : null;
    }
    if (typeof value === 'string' && /^\d+$/.test(value)) {
        const parsed = Number(value);
        return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
    }
    return null;
};

const generateAccessToken = (user, sessionId) => {
    const userId = parsePositiveSafeInt(user?.id);
    const tokenVersion = parsePositiveSafeInt(user?.token_version);
    const parsedSessionId = parsePositiveSafeInt(sessionId);
    if (!userId) {
        throw new Error('User ID must be a positive safe integer');
    }
    if (!tokenVersion) {
        throw new Error('User token_version must be a positive safe integer');
    }
    if (!parsedSessionId) {
        throw new Error('Session ID must be a positive safe integer');
    }

    return jwt.sign(
        {
            id: userId,
            email: user.email,
            role: user.role,
            name: user.name,
            tv: tokenVersion,
            sid: parsedSessionId
        },
        env.jwt.secret,
        {
            algorithm: 'HS256',
            expiresIn: env.jwt.expiresIn
        }
    );
};

const logAudit = async ({ userId = null, action, tableName, recordId = null, details = null, ipAddress = null }) => {
    try {
        await auditLogsModel.insertAuditLog({
            userId,
            action,
            tableName,
            recordId,
            details,
            ipAddress
        });
    } catch (err) {
        console.error(`[AUDIT_LOG_ERROR] Failed to record ${action}:`, err.message);
    }
};

const loginUser = async ({ email, password, userAgent, ipAddress }) => {
    // 1. Find user by email
    const user = await authModel.findUserByEmail(email);
    if (!user) {
        await logAudit({
            userId: null,
            action: 'LOGIN_FAILED',
            tableName: 'users',
            recordId: null,
            details: { email, reason: 'User not found', userAgent },
            ipAddress
        });
        throw ApiError.unauthorized('Invalid email or password');
    }

    // 2. Check if account is active
    if (!user.is_active) {
        await logAudit({
            userId: user.id,
            action: 'LOGIN_FAILED',
            tableName: 'users',
            recordId: user.id,
            details: { email, reason: 'Account deactivated', userAgent },
            ipAddress
        });
        throw ApiError.forbidden('Your account has been deactivated');
    }

    // 3. Verify password
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    if (!isPasswordValid) {
        await logAudit({
            userId: user.id,
            action: 'LOGIN_FAILED',
            tableName: 'users',
            recordId: user.id,
            details: { email, reason: 'Incorrect password', userAgent },
            ipAddress
        });
        throw ApiError.unauthorized('Invalid email or password');
    }

    // 4. Re-verify active status & password hash under FOR UPDATE lock, update last login,
    // and insert refresh token atomically so concurrent password reset/deactivation cannot be bypassed.
    const rawRefreshToken = generateRefreshTokenString();
    const tokenHash = hashToken(rawRefreshToken);

    const connection = await pool.getConnection();
    let txStarted = false;
    let lockedUser = null;
    let sessionId = null;
    let concurrentAuthRejection = null;

    try {
        await connection.beginTransaction();
        txStarted = true;

        lockedUser = await authModel.findUserByIdForUpdate(user.id, connection);
        if (!lockedUser || lockedUser.password_hash !== user.password_hash) {
            concurrentAuthRejection = {
                reason: 'Credentials changed during login',
                error: ApiError.unauthorized('Invalid email or password')
            };
            await connection.rollback();
            txStarted = false;
        } else if (!lockedUser.is_active) {
            concurrentAuthRejection = {
                reason: 'Account deactivated',
                error: ApiError.forbidden('Your account has been deactivated')
            };
            await connection.rollback();
            txStarted = false;
        } else {
            await authModel.updateLastLogin(lockedUser.id, connection);
            sessionId = await authModel.saveRefreshToken(
                {
                    userId: lockedUser.id,
                    tokenHash,
                    userAgent: userAgent || null,
                    ipAddress: ipAddress || null,
                    expiryDays: REFRESH_TOKEN_EXPIRY_DAYS
                },
                connection
            );
            await connection.commit();
            txStarted = false;
        }
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback loginUser transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    if (concurrentAuthRejection) {
        await logAudit({
            userId: user.id,
            action: 'LOGIN_FAILED',
            tableName: 'users',
            recordId: user.id,
            details: { email, reason: concurrentAuthRejection.reason, userAgent },
            ipAddress
        });
        throw concurrentAuthRejection.error;
    }

    // 5. Generate access token bound to fresh locked token_version (tv) and refresh session (sid)
    const token = generateAccessToken(lockedUser, sessionId);

    // 6. Audit log: record successful login
    await logAudit({
        userId: lockedUser.id,
        action: 'LOGIN',
        tableName: 'users',
        recordId: lockedUser.id,
        details: { email: lockedUser.email, role: lockedUser.role, userAgent },
        ipAddress
    });

    return {
        token,
        refreshToken: rawRefreshToken,
        user: {
            id: lockedUser.id,
            name: lockedUser.name,
            email: lockedUser.email,
            role: lockedUser.role
        }
    };
};

const refreshAccessToken = async ({ refreshToken, userAgent, ipAddress }) => {
    if (!refreshToken || typeof refreshToken !== 'string') {
        throw ApiError.unauthorized('Refresh token is required');
    }

    // 1. Pre-read hint without holding a transaction connection for unknown tokens
    const tokenHash = hashToken(refreshToken);
    const tokenHint = await authModel.findRefreshToken(tokenHash);
    if (!tokenHint) {
        throw ApiError.unauthorized('Invalid refresh token');
    }

    const newRawRefreshToken = generateRefreshTokenString();
    const newTokenHash = hashToken(newRawRefreshToken);

    const connection = await pool.getConnection();
    let txStarted = false;
    let reuseAlert = null;
    let rotatedUser = null;
    let newSessionId = null;

    try {
        await connection.beginTransaction();
        txStarted = true;

        // Strict lock hierarchy: users (FOR UPDATE) -> refresh_tokens (FOR UPDATE)
        const user = await authModel.findUserByIdForUpdate(tokenHint.user_id, connection);
        const tokenRecord = await authModel.findRefreshToken(tokenHash, connection, { forUpdate: true });

        if (!tokenRecord || !user || Number(tokenRecord.user_id) !== Number(user.id)) {
            throw ApiError.unauthorized('Invalid refresh token');
        }

        // 2. Token Reuse Detection (OAuth2 RFC 6819 Security Standard):
        // Under FOR UPDATE lock, a revoked token means replay/theft — revoke ALL sessions & bump token_version atomically.
        if (tokenRecord.revoked_at) {
            await authModel.revokeAllUserSessions(user.id, connection);
            await connection.commit();
            txStarted = false;
            reuseAlert = { userId: user.id, recordId: tokenRecord.id };
        } else {
            // 3. Verify token has not expired (using DB clock evaluation)
            const isExpired = tokenRecord.is_expired !== undefined && tokenRecord.is_expired !== null
                ? Boolean(tokenRecord.is_expired)
                : new Date(tokenRecord.expires_at) <= new Date();
            if (isExpired) {
                throw ApiError.unauthorized('Refresh token has expired');
            }

            // 4. Verify associated user is active
            if (!user.is_active) {
                throw ApiError.forbidden('Your account has been deactivated');
            }

            // 5. Atomic refresh token rotation (conditional revoke + new session insert)
            const revoked = await authModel.revokeRefreshToken(tokenRecord.id, connection);
            if (!revoked) {
                await authModel.revokeAllUserSessions(user.id, connection);
                await connection.commit();
                txStarted = false;
                reuseAlert = { userId: user.id, recordId: tokenRecord.id };
            } else {
                newSessionId = await authModel.saveRefreshToken(
                    {
                        userId: user.id,
                        tokenHash: newTokenHash,
                        userAgent: userAgent || tokenRecord.user_agent,
                        ipAddress: ipAddress || tokenRecord.ip_address,
                        expiryDays: REFRESH_TOKEN_EXPIRY_DAYS
                    },
                    connection
                );
                await connection.commit();
                txStarted = false;
                rotatedUser = user;
            }
        }
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback refreshAccessToken transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    if (reuseAlert) {
        await logAudit({
            userId: reuseAlert.userId,
            action: 'SECURITY_ALERT_TOKEN_REUSE',
            tableName: 'refresh_tokens',
            recordId: reuseAlert.recordId,
            details: {
                message: 'Revoked refresh token was reused. All active sessions have been revoked to protect the account.',
                userAgent
            },
            ipAddress
        });

        throw ApiError.unauthorized('Suspicious activity detected: Revoked token was reused. All active sessions have been terminated for security.');
    }

    // 6. Generate new access token bound to rotated session ID & current token_version
    const newAccessToken = generateAccessToken(rotatedUser, newSessionId);

    return {
        token: newAccessToken,
        refreshToken: newRawRefreshToken
    };
};

const getMe = async (userId) => {
    const user = await authModel.findUserById(userId);
    if (!user) {
        throw ApiError.notFound('User not found');
    }

    if (!user.is_active) {
        throw ApiError.forbidden('Your account has been deactivated');
    }

    return user;
};

const updateProfile = async ({ userId, name, ipAddress }) => {
    const user = await authModel.findUserById(userId);
    if (!user) {
        throw ApiError.notFound('User not found');
    }

    if (!user.is_active) {
        throw ApiError.forbidden('Your account has been deactivated');
    }

    await authModel.updateProfile(userId, { name });

    await logAudit({
        userId,
        action: 'UPDATE_PROFILE',
        tableName: 'users',
        recordId: userId,
        details: { oldName: user.name, newName: name },
        ipAddress
    });

    return await authModel.findUserById(userId);
};

const logoutUser = async ({ refreshToken, userAgent, ipAddress }) => {
    if (!refreshToken || typeof refreshToken !== 'string') {
        throw ApiError.badRequest('Refresh token is required');
    }

    const tokenHash = hashToken(refreshToken);
    const tokenRecord = await authModel.findRefreshToken(tokenHash);

    // Conditionally revoke this session (also invalidates its bound JWT via sid check)
    if (tokenRecord && !tokenRecord.revoked_at) {
        const revoked = await authModel.revokeRefreshToken(tokenRecord.id);
        if (revoked) {
            await logAudit({
                userId: tokenRecord.user_id,
                action: 'LOGOUT',
                tableName: 'refresh_tokens',
                recordId: tokenRecord.id,
                details: { userAgent },
                ipAddress
            });
        }
    }

    return true;
};

const logoutAllSessions = async ({ userId, ipAddress }) => {
    await authModel.revokeAllUserSessions(userId);

    await logAudit({
        userId,
        action: 'LOGOUT_ALL',
        tableName: 'refresh_tokens',
        recordId: null,
        details: { message: 'All active sessions revoked' },
        ipAddress
    });

    return true;
};

const changePassword = async ({ userId, currentPassword, newPassword, ipAddress }) => {
    const connection = await pool.getConnection();
    let txStarted = false;
    let failedPasswordError = null;

    try {
        await connection.beginTransaction();
        txStarted = true;

        // 1. Lock user row FOR UPDATE so concurrent password/session mutations serialize cleanly
        const user = await authModel.findUserByIdForUpdate(userId, connection);
        if (!user) {
            throw ApiError.notFound('User not found');
        }

        if (!user.is_active) {
            throw ApiError.forbidden('Your account has been deactivated');
        }

        // 2. Verify current password
        const isCurrentValid = await bcrypt.compare(currentPassword, user.password_hash);
        if (!isCurrentValid) {
            await connection.rollback();
            txStarted = false;
            failedPasswordError = ApiError.badRequest('Incorrect current password');
        } else {
            // 3. Ensure new password is not the same as current password
            const isSamePassword = await bcrypt.compare(newPassword, user.password_hash);
            if (isSamePassword) {
                throw ApiError.badRequest('New password must be different from current password');
            }

            // 4. Hash new password
            const salt = await bcrypt.genSalt(10);
            const newPasswordHash = await bcrypt.hash(newPassword, salt);

            // 5. Atomically update password + bump token_version, invalidate pending resets, and revoke all refresh tokens
            await authModel.updatePassword(userId, newPasswordHash, connection, { bumpTokenVersion: true });
            await authModel.invalidatePreviousResets(userId, null, connection);
            await authModel.revokeAllUserRefreshTokens(userId, connection);

            await connection.commit();
            txStarted = false;
        }
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback changePassword transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    if (failedPasswordError) {
        await logAudit({
            userId,
            action: 'CHANGE_PASSWORD_FAILED',
            tableName: 'users',
            recordId: userId,
            details: { reason: 'Incorrect current password' },
            ipAddress
        });
        throw failedPasswordError;
    }

    // 6. Audit log: record password change
    await logAudit({
        userId,
        action: 'CHANGE_PASSWORD',
        tableName: 'users',
        recordId: userId,
        details: { message: 'Password changed successfully' },
        ipAddress
    });

    return true;
};

const forgotPasswordCooldowns = new Map();

const forgotPassword = async ({ email, ipAddress }) => {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cooldownSeconds = 60;

    // 1. Uniform cooldown check (prevents email enumeration between existing and non-existing accounts)
    const lastRequestedAt = forgotPasswordCooldowns.get(cleanEmail);
    if (lastRequestedAt) {
        const elapsedSeconds = Math.floor((Date.now() - lastRequestedAt) / 1000);
        if (elapsedSeconds < cooldownSeconds) {
            const secondsLeft = Math.max(1, cooldownSeconds - elapsedSeconds);
            throw ApiError.badRequest(`Please wait ${secondsLeft} seconds before requesting a new OTP.`);
        }
        forgotPasswordCooldowns.delete(cleanEmail);
    }

    const user = await authModel.findUserByEmail(email);
    if (!user || !user.is_active) {
        forgotPasswordCooldowns.set(cleanEmail, Date.now());
        return {
            message: 'OTP has been sent to your email'
        };
    }

    // 2. DB Cooldown protection: Check if user requested an OTP less than 60 seconds ago
    const latestReset = await authModel.findLatestResetByEmail(email);
    if (latestReset) {
        const elapsedSeconds = latestReset.seconds_since_created !== undefined && latestReset.seconds_since_created !== null
            ? Number(latestReset.seconds_since_created)
            : Math.floor((Date.now() - new Date(latestReset.created_at).getTime()) / 1000);
        if (elapsedSeconds < cooldownSeconds) {
            const secondsLeft = Math.max(1, cooldownSeconds - elapsedSeconds);
            throw ApiError.badRequest(`Please wait ${secondsLeft} seconds before requesting a new OTP.`);
        }
    }

    // 3. Generate 6-digit OTP & hash with bcrypt
    const otp = crypto.randomInt(100000, 1000000).toString();
    const salt = await bcrypt.genSalt(10);
    const otpHash = await bcrypt.hash(otp, salt);

    // 4. Save to database with 10-minute expiration computed on DB clock
    const createdResetId = await authModel.createPasswordReset({
        userId: user.id,
        email: user.email,
        otpHash,
        expiryMinutes: 10
    });

    // 5. Send OTP to user's email; roll back newly created reset record if SMTP fails
    try {
        await mailer.sendResetPasswordOtp({
            to: user.email,
            name: user.name,
            otp
        });
    } catch (mailError) {
        await authModel.deletePasswordResetById(createdResetId);
        forgotPasswordCooldowns.delete(cleanEmail);
        throw mailError;
    }

    // 6. Invalidate previous active requests for this user only after email succeeds
    await authModel.invalidatePreviousResets(user.id, createdResetId);
    forgotPasswordCooldowns.set(cleanEmail, Date.now());

    // 7. Audit log
    await logAudit({
        userId: user.id,
        action: 'FORGOT_PASSWORD_REQUEST',
        tableName: 'password_resets',
        recordId: createdResetId,
        details: { email: user.email },
        ipAddress
    });

    return {
        message: 'OTP has been sent to your email'
    };
};

const verifyOtp = async ({ email, otp, ipAddress }) => {
    // 1. Pre-read active unverified reset without acquiring a tx connection for unknown/expired requests
    const resetHint = await authModel.findActiveResetByEmail(email);
    if (!resetHint || resetHint.reset_token) {
        throw ApiError.badRequest('No active password reset request found or OTP has expired. Please request a new OTP.');
    }

    const connection = await pool.getConnection();
    let txStarted = false;
    let invalidOtpRemaining = null;
    let verifiedReset = null;
    let rawResetToken = null;

    try {
        await connection.beginTransaction();
        txStarted = true;

        // Strict lock hierarchy: users (FOR UPDATE) -> password_resets (FOR UPDATE)
        const user = await authModel.findUserByIdForUpdate(resetHint.user_id, connection);
        if (!user || !user.is_active) {
            throw ApiError.forbidden('Your account has been deactivated');
        }

        const reset = await authModel.findActiveResetByEmail(email, connection, { forUpdate: true });
        if (!reset || reset.reset_token || Number(reset.user_id) !== Number(user.id)) {
            throw ApiError.badRequest('No active password reset request found or OTP has expired. Please request a new OTP.');
        }

        // 2. Brute-force protection under FOR UPDATE lock (checked BEFORE bcrypt)
        if (reset.attempts >= 5) {
            throw ApiError.badRequest('Too many incorrect attempts. This OTP is now locked for security. Please request a new OTP.');
        }

        // 3. Verify OTP
        const isMatch = await bcrypt.compare(otp, reset.otp_hash);
        if (!isMatch) {
            await authModel.incrementResetAttempts(reset.id, connection);
            await connection.commit();
            txStarted = false;
            invalidOtpRemaining = Math.max(0, 4 - reset.attempts);
        } else {
            // 4. Generate secure reset token; store ONLY its SHA-256 hash in DB
            rawResetToken = crypto.randomBytes(32).toString('hex');
            const resetTokenHash = hashToken(rawResetToken);

            const tokenSaved = await authModel.saveResetToken(reset.id, resetTokenHash, connection);
            if (!tokenSaved) {
                throw ApiError.badRequest('No active password reset request found or OTP has expired. Please request a new OTP.');
            }

            await connection.commit();
            txStarted = false;
            verifiedReset = { id: reset.id, userId: reset.user_id };
        }
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback verifyOtp transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    if (invalidOtpRemaining !== null) {
        throw ApiError.badRequest(`Invalid OTP code. You have ${invalidOtpRemaining} attempts remaining.`);
    }

    // 5. Audit log (never logs raw or hashed reset token)
    await logAudit({
        userId: verifiedReset.userId,
        action: 'VERIFY_OTP_SUCCESS',
        tableName: 'password_resets',
        recordId: verifiedReset.id,
        details: { email },
        ipAddress
    });

    return {
        resetToken: rawResetToken
    };
};

const resetPassword = async ({ resetToken, newPassword, ipAddress }) => {
    if (!resetToken || typeof resetToken !== 'string') {
        throw ApiError.badRequest('Invalid or expired reset token. Please request a new password reset.');
    }

    // 1. Hash incoming resetToken and pre-read without acquiring a tx connection for invalid tokens
    const resetTokenHash = hashToken(resetToken);
    const resetHint = await authModel.findResetByToken(resetTokenHash);
    if (!resetHint) {
        throw ApiError.badRequest('Invalid or expired reset token. Please request a new password reset.');
    }

    const connection = await pool.getConnection();
    let txStarted = false;
    let resetUserId = null;

    try {
        await connection.beginTransaction();
        txStarted = true;

        // Strict lock hierarchy: users (FOR UPDATE) -> password_resets (FOR UPDATE)
        const user = await authModel.findUserByIdForUpdate(resetHint.user_id, connection);
        if (!user) {
            throw ApiError.notFound('User associated with this reset token not found');
        }

        if (!user.is_active) {
            throw ApiError.forbidden('Your account has been deactivated');
        }

        const reset = await authModel.findResetByToken(resetTokenHash, connection, { forUpdate: true });
        if (!reset || Number(reset.user_id) !== Number(user.id)) {
            throw ApiError.badRequest('Invalid or expired reset token. Please request a new password reset.');
        }

        // 2. Prevent setting the same password
        const isSamePassword = await bcrypt.compare(newPassword, user.password_hash);
        if (isSamePassword) {
            throw ApiError.badRequest('New password must be different from your current password');
        }

        // 3. Hash new password
        const salt = await bcrypt.genSalt(10);
        const newPasswordHash = await bcrypt.hash(newPassword, salt);

        // 4. Atomically consume reset token, invalidate any remaining resets, update password + bump token_version, and revoke all sessions
        const consumed = await authModel.markResetAsUsed(reset.id, connection);
        if (!consumed) {
            throw ApiError.badRequest('Invalid or expired reset token. Please request a new password reset.');
        }

        await authModel.invalidatePreviousResets(user.id, reset.id, connection);
        await authModel.updatePassword(user.id, newPasswordHash, connection, { bumpTokenVersion: true });
        await authModel.revokeAllUserRefreshTokens(user.id, connection);

        await connection.commit();
        txStarted = false;
        resetUserId = user.id;
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback resetPassword transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    // 5. Audit log
    await logAudit({
        userId: resetUserId,
        action: 'RESET_PASSWORD',
        tableName: 'users',
        recordId: resetUserId,
        details: { message: 'Password reset via OTP successfully' },
        ipAddress
    });

    return {
        message: 'Password has been reset successfully. Please log in with your new password.'
    };
};

module.exports = {
    loginUser,
    refreshAccessToken,
    getMe,
    updateProfile,
    logoutUser,
    logoutAllSessions,
    changePassword,
    forgotPassword,
    verifyOtp,
    resetPassword
};