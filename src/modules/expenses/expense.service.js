const { connection: pool } = require('../../config/db.config');
const expensesModel = require('./expense.model');
const shiftModel = require('../shifts/shift.model');
const auditLogsModel = require('../audit-logs/audit-logs.model');
const ApiError = require('../../utils/api-error');

const DEFAULT_EXPENSE_CATEGORIES = [
    'INGREDIENTS',
    'SUPPLIES',
    'UTILITIES',
    'MAINTENANCE',
    'SALARY',
    'MARKETING',
    'RENT',
    'EQUIPMENT',
    'OTHER'
];

const normalizeIncurredAt = (val) => {
    if (!val) return null;
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return null;
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
            return trimmed;
        }
    }
    const parsed = new Date(val);
    return isNaN(parsed.getTime()) ? val : parsed;
};

const createExpense = async ({ user, expenseData, ipAddress }) => {
    const paymentMethod = expenseData.payment_method;
    const currency = expenseData.currency || 'USD';
    const amount = Number(expenseData.amount);

    if (amount <= 0) {
        throw ApiError.badRequest('Expense amount must be greater than 0');
    }

    // 1. Resolve Shift ID (Crucial for CASH payments & chk_expenses_cash_shift)
    let resolvedShiftId = null;

    if (paymentMethod === 'CASH') {
        if (expenseData.shift_id) {
            const specifiedShift = await shiftModel.findShiftById(expenseData.shift_id);
            if (!specifiedShift) {
                throw ApiError.notFound(`Shift #${expenseData.shift_id} not found`);
            }
            if (user.role !== 'OWNER' && Number(specifiedShift.user_id) !== Number(user.id)) {
                throw ApiError.forbidden('You can only record expenses against your own shift');
            }
            if (specifiedShift.status === 'CLOSED') {
                throw ApiError.badRequest('Cannot record a CASH expense against a closed shift');
            }
            resolvedShiftId = specifiedShift.id;
        } else {
            // Find current active shift for this user
            let activeShift = await shiftModel.findActiveShiftByUserId(user.id);
            if (!activeShift && user.role === 'OWNER') {
                const openShifts = await shiftModel.findAllShifts({ status: 'OPEN', limit: 1 });
                if (openShifts && openShifts.length > 0) {
                    activeShift = openShifts[0];
                }
            }
            if (!activeShift) {
                throw ApiError.badRequest(
                    'A cashier active open shift is required to record a CASH expense so it can be deducted from the drawer. Please open a shift first.'
                );
            }
            resolvedShiftId = activeShift.id;
        }
    } else {
        // KHQR or BANK_TRANSFER: shift_id is optional
        if (expenseData.shift_id) {
            const specifiedShift = await shiftModel.findShiftById(expenseData.shift_id);
            if (!specifiedShift) {
                throw ApiError.notFound(`Shift #${expenseData.shift_id} not found`);
            }
            if (user.role !== 'OWNER' && Number(specifiedShift.user_id) !== Number(user.id)) {
                throw ApiError.forbidden('You can only record expenses against your own shift');
            }
            resolvedShiftId = specifiedShift.id;
        }
    }

    // 2. Execute atomically under shift FOR SHARE lock (prevents closeShift race on CASH expenses)
    const connection = await pool.getConnection();
    let txStarted = false;
    let createdId;

    try {
        await connection.beginTransaction();
        txStarted = true;

        if (resolvedShiftId !== null) {
            const lockedShift = await shiftModel.findShiftForShare(resolvedShiftId, connection);
            if (!lockedShift) {
                throw ApiError.notFound(`Shift #${resolvedShiftId} not found`);
            }
            if (user.role !== 'OWNER' && Number(lockedShift.user_id) !== Number(user.id)) {
                throw ApiError.forbidden('You can only record expenses against your own shift');
            }
            if (paymentMethod === 'CASH' && lockedShift.status !== 'OPEN') {
                throw ApiError.badRequest('Cannot record a CASH expense against a closed shift');
            }
        }

        const settings = await expensesModel.getShopSettings(connection);
        const exchangeRate = currency === 'USD' ? 1.0 : (Number(settings?.exchange_rate) || 4100);

        createdId = await expensesModel.insertExpense({
            shiftId: resolvedShiftId,
            category: expenseData.category.trim(),
            description: expenseData.description.trim(),
            paymentMethod,
            currency,
            amount,
            exchangeRate,
            createdBy: user.id,
            incurredAt: normalizeIncurredAt(expenseData.incurred_at)
        }, connection);

        await connection.commit();
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback createExpense transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    // 3. Audit Log
    try {
        await auditLogsModel.insertAuditLog({
            userId: user.id,
            action: 'CREATE_EXPENSE',
            tableName: 'expenses',
            recordId: createdId,
            details: {
                category: expenseData.category.trim(),
                description: expenseData.description.trim(),
                payment_method: paymentMethod,
                currency,
                amount,
                shift_id: resolvedShiftId
            },
            ipAddress
        });
    } catch (err) {
        console.error('Failed to log audit for createExpense:', err.message);
    }

    // 4. Return complete record
    return await expensesModel.findExpenseById(createdId);
};

const getExpenseById = async ({ id }) => {
    const expense = await expensesModel.findExpenseById(id);
    if (!expense) {
        throw ApiError.notFound(`Expense #${id} not found`);
    }
    return expense;
};

const getAllExpenses = async ({ queryParams = {} }) => {
    const page = Math.max(1, Number(queryParams.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(queryParams.limit) || 20));
    const offset = (page - 1) * limit;

    let adjustedEndDate = queryParams.end_date;
    if (adjustedEndDate) {
        if (typeof adjustedEndDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(adjustedEndDate.trim())) {
            adjustedEndDate = `${adjustedEndDate.trim()} 23:59:59.999`;
        } else {
            const d = new Date(adjustedEndDate);
            if (!isNaN(d.getTime())) {
                d.setHours(23, 59, 59, 999);
                adjustedEndDate = d;
            }
        }
    }

    const filters = {
        shiftId: queryParams.shift_id ? Number(queryParams.shift_id) : undefined,
        category: queryParams.category,
        paymentMethod: queryParams.payment_method,
        currency: queryParams.currency,
        status: queryParams.status,
        createdBy: queryParams.created_by ? Number(queryParams.created_by) : undefined,
        startDate: queryParams.start_date,
        endDate: adjustedEndDate,
        search: queryParams.search,
        limit,
        offset
    };

    const [expenses, totalItems] = await Promise.all([
        expensesModel.findAllExpenses(filters),
        expensesModel.countAllExpenses(filters)
    ]);

    const totalPages = Math.ceil(totalItems / limit) || 1;

    return {
        expenses,
        pagination: {
            page,
            limit,
            total: totalItems,
            totalPages,
            total_items: totalItems,
            total_pages: totalPages,
            current_page: page
        }
    };
};

const updateExpense = async ({ id, user, updateData, ipAddress }) => {
    const existing = await expensesModel.findExpenseById(id);
    if (!existing) {
        throw ApiError.notFound(`Expense #${id} not found`);
    }

    if (existing.status !== 'ACTIVE') {
        throw ApiError.badRequest('Cannot update an expense that has been VOIDED');
    }

    // Pre-check authorization (re-verified authoritatively under row locks inside transaction)
    if (user.role !== 'OWNER' && Number(existing.created_by) !== Number(user.id)) {
        throw ApiError.forbidden('You can only update expenses created by yourself');
    }

    // Validate pure amount input upfront before acquiring a DB connection
    let validatedAmount;
    if (updateData.amount !== undefined) {
        validatedAmount = Number(updateData.amount);
        if (!Number.isFinite(validatedAmount) || validatedAmount <= 0) {
            throw ApiError.badRequest('Amount must be greater than 0');
        }
    }

    const expectedInitialShiftId = existing.shift_id !== null && existing.shift_id !== undefined
        ? Number(existing.shift_id)
        : null;
    let targetShiftId = expectedInitialShiftId;
    let assigningNewShift = false;

    if (targetShiftId === null && updateData.payment_method === 'CASH') {
        let activeShift = await shiftModel.findActiveShiftByUserId(user.id);
        if (!activeShift && user.role === 'OWNER') {
            const openShifts = await shiftModel.findAllShifts({ status: 'OPEN', limit: 1 });
            if (openShifts && openShifts.length > 0) {
                activeShift = openShifts[0];
            }
        }
        if (!activeShift) {
            throw ApiError.badRequest('Changing to CASH requires an active open shift');
        }
        targetShiftId = Number(activeShift.id);
        assigningNewShift = true;
    }

    const connection = await pool.getConnection();
    let txStarted = false;
    const fieldsToUpdate = {};

    try {
        await connection.beginTransaction();
        txStarted = true;

        // Global lock hierarchy: shifts (FOR UPDATE) -> expenses (FOR UPDATE)
        let lockedShift = null;
        if (targetShiftId !== null) {
            lockedShift = await shiftModel.findShiftForUpdate(targetShiftId, connection);
            if (!lockedShift) {
                if (assigningNewShift) {
                    throw ApiError.badRequest('Changing to CASH requires an active open shift');
                }
                throw ApiError.notFound(`Shift #${targetShiftId} not found`);
            }
        }

        const lockedExpense = await expensesModel.findExpenseForUpdate(id, connection);
        if (!lockedExpense) {
            throw ApiError.notFound(`Expense #${id} not found`);
        }
        if (lockedExpense.status !== 'ACTIVE') {
            throw ApiError.badRequest('Cannot update an expense that has been VOIDED');
        }

        const lockedExpenseShiftId = lockedExpense.shift_id !== null && lockedExpense.shift_id !== undefined
            ? Number(lockedExpense.shift_id)
            : null;
        if (lockedExpenseShiftId !== expectedInitialShiftId) {
            throw ApiError.conflict('Expense shift assignment changed concurrently. Please retry.');
        }

        // Authoritative authorization & shift status check under lock
        if (user.role !== 'OWNER') {
            if (Number(lockedExpense.created_by) !== Number(user.id)) {
                throw ApiError.forbidden('You can only update expenses created by yourself');
            }
            if (lockedShift && Number(lockedShift.user_id) !== Number(user.id)) {
                throw ApiError.forbidden('You can only update expenses belonging to your own shift');
            }
            if (lockedExpenseShiftId !== null && lockedShift && lockedShift.status === 'CLOSED') {
                throw ApiError.badRequest('Cannot edit an expense belonging to a closed shift');
            }
        }

        if (updateData.category !== undefined) {
            fieldsToUpdate.category = updateData.category.trim();
        }
        if (updateData.description !== undefined) {
            fieldsToUpdate.description = updateData.description.trim();
        }
        if (updateData.incurred_at !== undefined) {
            const normalizedIncurredAt = normalizeIncurredAt(updateData.incurred_at);
            if (normalizedIncurredAt !== null) {
                fieldsToUpdate.incurredAt = normalizedIncurredAt;
            }
        }

        const nextPaymentMethod = updateData.payment_method || lockedExpense.payment_method;
        const nextCurrency = updateData.currency || lockedExpense.currency;

        if (updateData.payment_method !== undefined) {
            fieldsToUpdate.paymentMethod = updateData.payment_method;
            if (nextPaymentMethod === 'CASH') {
                if (lockedExpenseShiftId !== null) {
                    if (lockedShift && lockedShift.status === 'CLOSED' && lockedExpense.payment_method !== 'CASH') {
                        throw ApiError.badRequest('Cannot change payment method to CASH on an expense belonging to a closed shift');
                    }
                } else {
                    if (!lockedShift || lockedShift.status !== 'OPEN') {
                        throw ApiError.badRequest('Changing to CASH requires an active open shift');
                    }
                    fieldsToUpdate.shiftId = lockedShift.id;
                }
            }
        }

        if (validatedAmount !== undefined) {
            fieldsToUpdate.amount = validatedAmount;
        }

        if (updateData.currency !== undefined) {
            fieldsToUpdate.currency = updateData.currency;
            const settings = await expensesModel.getShopSettings(connection);
            fieldsToUpdate.exchangeRate = nextCurrency === 'USD' ? 1.0 : (Number(settings?.exchange_rate) || 4100);
        }

        if (Object.keys(fieldsToUpdate).length > 0) {
            const affectedRows = await expensesModel.updateExpenseById(id, fieldsToUpdate, connection);
            if (affectedRows !== 1) {
                throw ApiError.conflict('Failed to update expense. Expense may have been modified or voided concurrently.');
            }
        }

        // Synchronize closed shift expected cash atomically inside the same transaction
        const effectiveShiftId = fieldsToUpdate.shiftId ?? lockedExpenseShiftId;
        if (effectiveShiftId !== null && lockedShift && lockedShift.status === 'CLOSED') {
            await shiftModel.syncClosedShiftExpectedCash(effectiveShiftId, connection);
        }

        await connection.commit();
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback updateExpense transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    // Audit Log
    try {
        await auditLogsModel.insertAuditLog({
            userId: user.id,
            action: 'UPDATE_EXPENSE',
            tableName: 'expenses',
            recordId: id,
            details: fieldsToUpdate,
            ipAddress
        });
    } catch (err) {
        console.error('Failed to log audit for updateExpense:', err.message);
    }

    return await expensesModel.findExpenseById(id);
};

const voidExpense = async ({ id, user, voidReason, ipAddress }) => {
    const existing = await expensesModel.findExpenseById(id);
    if (!existing) {
        throw ApiError.notFound(`Expense #${id} not found`);
    }

    if (existing.status === 'VOIDED') {
        throw ApiError.badRequest(`Expense #${id} is already VOIDED`);
    }

    // Pre-check authorization (re-verified authoritatively under row locks inside transaction)
    if (user.role !== 'OWNER' && Number(existing.created_by) !== Number(user.id)) {
        throw ApiError.forbidden('You can only void expenses created by yourself. OWNER can void any expense.');
    }

    const cleanReason = voidReason ? voidReason.trim() : '';
    if (!cleanReason) {
        throw ApiError.badRequest('Void reason is required and cannot be empty');
    }

    const targetShiftId = existing.shift_id !== null && existing.shift_id !== undefined
        ? Number(existing.shift_id)
        : null;

    const connection = await pool.getConnection();
    let txStarted = false;
    let lockedExpense;

    try {
        await connection.beginTransaction();
        txStarted = true;

        // Global lock hierarchy: shifts (FOR UPDATE) -> expenses (FOR UPDATE)
        let lockedShift = null;
        if (targetShiftId !== null) {
            lockedShift = await shiftModel.findShiftForUpdate(targetShiftId, connection);
            if (!lockedShift) {
                throw ApiError.notFound(`Shift #${targetShiftId} not found`);
            }
        }

        lockedExpense = await expensesModel.findExpenseForUpdate(id, connection);
        if (!lockedExpense) {
            throw ApiError.notFound(`Expense #${id} not found`);
        }
        if (lockedExpense.status === 'VOIDED') {
            throw ApiError.badRequest(`Expense #${id} is already VOIDED`);
        }

        const lockedExpenseShiftId = lockedExpense.shift_id !== null && lockedExpense.shift_id !== undefined
            ? Number(lockedExpense.shift_id)
            : null;
        if (lockedExpenseShiftId !== targetShiftId) {
            throw ApiError.conflict('Expense shift assignment changed concurrently. Please retry.');
        }

        if (user.role !== 'OWNER') {
            if (Number(lockedExpense.created_by) !== Number(user.id)) {
                throw ApiError.forbidden('You can only void expenses created by yourself. OWNER can void any expense.');
            }
            if (lockedShift && Number(lockedShift.user_id) !== Number(user.id)) {
                throw ApiError.forbidden('You can only void expenses belonging to your own shift. OWNER can void any expense.');
            }
            if (lockedShift && lockedShift.status === 'CLOSED') {
                throw ApiError.badRequest('Cannot void an expense belonging to a closed shift. Please contact an OWNER.');
            }
        }

        const affectedRows = await expensesModel.voidExpenseById({
            id,
            voidedBy: user.id,
            voidReason: cleanReason
        }, connection);
        if (affectedRows !== 1) {
            throw ApiError.conflict(`Failed to void expense #${id}. Expense may have already been voided.`);
        }

        if (lockedExpenseShiftId !== null && lockedShift && lockedShift.status === 'CLOSED') {
            await shiftModel.syncClosedShiftExpectedCash(lockedExpenseShiftId, connection);
        }

        await connection.commit();
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback voidExpense transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    // Audit Log
    try {
        await auditLogsModel.insertAuditLog({
            userId: user.id,
            action: 'VOID_EXPENSE',
            tableName: 'expenses',
            recordId: id,
            details: {
                previous_amount: lockedExpense.amount,
                currency: lockedExpense.currency,
                category: lockedExpense.category,
                void_reason: cleanReason
            },
            ipAddress
        });
    } catch (err) {
        console.error('Failed to log audit for voidExpense:', err.message);
    }

    return await expensesModel.findExpenseById(id);
};

const getExpenseSummary = async ({ queryParams = {} }) => {
    let adjustedEndDate = queryParams.end_date;
    if (adjustedEndDate) {
        if (typeof adjustedEndDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(adjustedEndDate.trim())) {
            adjustedEndDate = `${adjustedEndDate.trim()} 23:59:59.999`;
        } else {
            const d = new Date(adjustedEndDate);
            if (!isNaN(d.getTime())) {
                d.setHours(23, 59, 59, 999);
                adjustedEndDate = d;
            }
        }
    }

    const breakdown = await expensesModel.getExpenseSummary({
        startDate: queryParams.start_date,
        endDate: adjustedEndDate,
        shiftId: queryParams.shift_id ? Number(queryParams.shift_id) : undefined
    });

    let totalUsd = 0;
    let totalKhr = 0;
    let cashUsd = 0;
    let cashKhr = 0;
    let totalEquivalentUsd = 0;

    for (const row of breakdown) {
        const amt = Number(row.total_amount);
        if (row.currency === 'USD') {
            totalUsd += amt;
            if (row.payment_method === 'CASH') {
                cashUsd += amt;
            }
        } else if (row.currency === 'KHR') {
            totalKhr += amt;
            if (row.payment_method === 'CASH') {
                cashKhr += amt;
            }
        }
        totalEquivalentUsd += Number(row.total_amount_usd);
    }

    return {
        breakdown,
        totals: {
            total_usd: Number(totalUsd.toFixed(2)),
            total_khr: Math.round(totalKhr),
            cash_usd: Number(cashUsd.toFixed(2)),
            cash_khr: Math.round(cashKhr),
            total_equivalent_usd: Number(totalEquivalentUsd.toFixed(2))
        }
    };
};

const getCategories = () => {
    return DEFAULT_EXPENSE_CATEGORIES;
};

const deleteExpense = async ({ id, user, ipAddress }) => {
    if (!user || user.role !== 'OWNER') {
        throw ApiError.forbidden('Only OWNER is allowed to permanently delete expenses');
    }

    const existing = await expensesModel.findExpenseById(id);
    if (!existing) {
        throw ApiError.notFound(`Expense #${id} not found`);
    }

    const targetShiftId = existing.shift_id !== null && existing.shift_id !== undefined
        ? Number(existing.shift_id)
        : null;

    const connection = await pool.getConnection();
    let txStarted = false;
    let lockedExpense;

    try {
        await connection.beginTransaction();
        txStarted = true;

        // Global lock hierarchy: shifts (FOR UPDATE) -> expenses (FOR UPDATE)
        let lockedShift = null;
        if (targetShiftId !== null) {
            lockedShift = await shiftModel.findShiftForUpdate(targetShiftId, connection);
            if (!lockedShift) {
                throw ApiError.notFound(`Shift #${targetShiftId} not found`);
            }
        }

        lockedExpense = await expensesModel.findExpenseForUpdate(id, connection);
        if (!lockedExpense) {
            throw ApiError.notFound(`Expense #${id} not found`);
        }

        const lockedExpenseShiftId = lockedExpense.shift_id !== null && lockedExpense.shift_id !== undefined
            ? Number(lockedExpense.shift_id)
            : null;
        if (lockedExpenseShiftId !== targetShiftId) {
            throw ApiError.conflict('Expense shift assignment changed concurrently. Please retry.');
        }

        const deleted = await expensesModel.deleteExpenseById(id, connection);
        if (!deleted) {
            throw ApiError.conflict(`Failed to delete expense #${id}. Expense may have already been deleted.`);
        }

        if (lockedExpenseShiftId !== null && lockedShift && lockedShift.status === 'CLOSED') {
            await shiftModel.syncClosedShiftExpectedCash(lockedExpenseShiftId, connection);
        }

        await connection.commit();
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback deleteExpense transaction:', rollbackError.message);
            }
        }
        throw error;
    } finally {
        connection.release();
    }

    try {
        await auditLogsModel.insertAuditLog({
            userId: user?.id || null,
            action: 'DELETE_EXPENSE',
            tableName: 'expenses',
            recordId: id,
            details: {
                category: lockedExpense.category,
                description: lockedExpense.description,
                amount: lockedExpense.amount,
                currency: lockedExpense.currency
            },
            ipAddress
        });
    } catch (err) {
        console.error('Failed to log audit for deleteExpense:', err.message);
    }

    return true;
};

module.exports = {
    DEFAULT_EXPENSE_CATEGORIES,
    createExpense,
    getExpenseById,
    getAllExpenses,
    updateExpense,
    voidExpense,
    getExpenseSummary,
    getCategories,
    deleteExpense
};
