const auditLogsModel = require('./audit-logs.model');
const settingModel = require('../settings/setting.model');
const { buildAuditLogsPdfBuffer } = require('./audit-logs.pdf');
const {
    AUDIT_EXPORT_PERIODS,
    MAX_EXPORT_ROWS,
    MAX_CUSTOM_RANGE_DAYS,
    daysInMonth,
    formatDateComponents,
    validateCustomDateRange
} = require('./audit-logs.validation');
const ApiError = require('../../utils/api-error');

const AUDIT_EXPORT_PERIOD_LABELS = Object.freeze({
    this_month: 'This Month',
    '1_month': 'Last 1 Month',
    '2_months': 'Last 2 Months',
    '6_months': 'Last 6 Months',
    '1_year': 'Last 1 Year',
    '2_years': 'Last 2 Years',
    '3_years': 'Last 3 Years',
    custom: 'Custom Range'
});

const PRESET_ROLLING_MONTHS = Object.freeze({
    '1_month': 1,
    '2_months': 2,
    '6_months': 6,
    '1_year': 12,
    '2_years': 24,
    '3_years': 36
});

const VALID_PERIOD_SET = new Set(AUDIT_EXPORT_PERIODS);

const subtractMonthsSafe = (year, month1To12, day, monthsToSubtract) => {
    const totalMonths = year * 12 + (month1To12 - 1) - monthsToSubtract;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
    const clampedDay = Math.min(day, daysInMonth(targetYear, targetMonth));
    return { year: targetYear, month: targetMonth, day: clampedDay };
};

const resolveAuditExportDateRange = ({ period, startDate, endDate, now = new Date() } = {}) => {
    const normalizedPeriod = typeof period === 'string' ? period.trim().toLowerCase() : '';
    if (!VALID_PERIOD_SET.has(normalizedPeriod)) {
        throw ApiError.badRequest(`Invalid export period. Must be one of: ${AUDIT_EXPORT_PERIODS.join(', ')}`);
    }

    if (normalizedPeriod === 'custom') {
        if (!startDate || !endDate) {
            throw ApiError.badRequest('start_date and end_date are required when period is custom');
        }
        const check = validateCustomDateRange(String(startDate), String(endDate));
        if (check.error) {
            throw ApiError.badRequest(check.error);
        }
        return {
            period: 'custom',
            periodLabel: AUDIT_EXPORT_PERIOD_LABELS.custom,
            startDate: check.start.formatted,
            endDate: check.end.formatted,
            startDateCompact: check.start.compactDate,
            endDateCompact: check.end.compactDate
        };
    }

    if ((startDate !== undefined && startDate !== null && String(startDate).trim() !== '') ||
        (endDate !== undefined && endDate !== null && String(endDate).trim() !== '')) {
        throw ApiError.badRequest('start_date and end_date are only allowed when period is custom');
    }

    const referenceNow = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(referenceNow.getTime())) {
        throw ApiError.badRequest('Invalid reference date');
    }

    const currentYear = referenceNow.getFullYear();
    const currentMonth = referenceNow.getMonth() + 1;
    const currentDay = referenceNow.getDate();

    const startParts = normalizedPeriod === 'this_month'
        ? { year: currentYear, month: currentMonth, day: 1 }
        : subtractMonthsSafe(currentYear, currentMonth, currentDay, PRESET_ROLLING_MONTHS[normalizedPeriod]);

    const formattedStart = formatDateComponents({
        ...startParts,
        hours: 0,
        minutes: 0,
        seconds: 0
    });
    const formattedEnd = formatDateComponents({
        year: currentYear,
        month: currentMonth,
        day: currentDay,
        hours: 23,
        minutes: 59,
        seconds: 59
    });

    return {
        period: normalizedPeriod,
        periodLabel: AUDIT_EXPORT_PERIOD_LABELS[normalizedPeriod],
        startDate: formattedStart.formatted,
        endDate: formattedEnd.formatted,
        startDateCompact: formattedStart.compactDate,
        endDateCompact: formattedEnd.compactDate
    };
};

const getAllAuditLogs = async (queryParams = {}) => {
    const page = parseInt(queryParams.page, 10) || 1;
    const limit = parseInt(queryParams.limit, 10) || 20;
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
        userId: queryParams.user_id,
        action: queryParams.action,
        tableName: queryParams.table_name,
        search: queryParams.search ? String(queryParams.search).trim() : undefined,
        startDate: queryParams.start_date,
        endDate: adjustedEndDate,
        limit,
        offset
    };

    const [logs, total] = await Promise.all([
        auditLogsModel.findAuditLogs(filters),
        auditLogsModel.countAuditLogs(filters)
    ]);

    return {
        logs,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit)
        }
    };
};

const getAuditLogById = async (id) => {
    const log = await auditLogsModel.findAuditLogById(id);
    if (!log) {
        throw ApiError.notFound(`Audit log with ID ${id} not found`);
    }
    return log;
};

const createAuditLog = async ({ userId, action, tableName, recordId, details, ipAddress }) => {
    return await auditLogsModel.insertAuditLog({
        userId,
        action,
        tableName,
        recordId,
        details,
        ipAddress
    });
};

const exportAuditLogsPdf = async ({ query = {}, exportedBy = null, ipAddress = null, now = new Date() } = {}) => {
    const referenceNow = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(referenceNow.getTime())) {
        throw ApiError.badRequest('Invalid reference date');
    }

    const range = resolveAuditExportDateRange({
        period: query.period,
        startDate: query.start_date,
        endDate: query.end_date,
        now: referenceNow
    });

    const filters = {
        userId: query.user_id,
        action: query.action ? String(query.action).trim() : undefined,
        tableName: query.table_name ? String(query.table_name).trim() : undefined,
        search: query.search ? String(query.search).trim() : undefined,
        startDate: range.startDate,
        endDate: range.endDate
    };

    const [logs, total, shopSettings] = await Promise.all([
        auditLogsModel.findAuditLogsForExport({ ...filters, limit: MAX_EXPORT_ROWS }),
        auditLogsModel.countAuditLogs(filters),
        Promise.resolve()
            .then(() => settingModel.findSettings())
            .catch(() => null)
    ]);

    const exportedCount = logs.length;
    const totalCount = Math.max(Number(total) || 0, exportedCount);
    const truncated = totalCount > MAX_EXPORT_ROWS;
    const filename = `audit-logs-${range.period}-${range.startDateCompact}-to-${range.endDateCompact}.pdf`;

    const buffer = await buildAuditLogsPdfBuffer({
        logs,
        totalCount,
        exportedCount,
        truncated,
        maxRows: MAX_EXPORT_ROWS,
        period: range.period,
        periodLabel: range.periodLabel,
        startDate: range.startDate,
        endDate: range.endDate,
        filters,
        exportedBy,
        shopSettings,
        generatedAt: referenceNow
    });

    try {
        await auditLogsModel.insertAuditLog({
            userId: exportedBy?.id || null,
            action: 'EXPORT_AUDIT_LOGS_PDF',
            tableName: 'audit_logs',
            recordId: null,
            details: {
                period: range.period,
                start_date: range.startDate,
                end_date: range.endDate,
                filters: {
                    user_id: filters.userId || null,
                    action: filters.action || null,
                    table_name: filters.tableName || null,
                    search: filters.search || null
                },
                exported_count: exportedCount,
                total_count: totalCount,
                truncated
            },
            ipAddress: ipAddress || null
        });
    } catch (auditError) {
        console.error('Failed to record EXPORT_AUDIT_LOGS_PDF audit log:', auditError.message);
    }

    return {
        buffer,
        filename,
        period: range.period,
        periodLabel: range.periodLabel,
        startDate: range.startDate,
        endDate: range.endDate,
        totalCount,
        exportedCount,
        truncated
    };
};

module.exports = {
    MAX_EXPORT_ROWS,
    MAX_CUSTOM_RANGE_DAYS,
    AUDIT_EXPORT_PERIOD_LABELS,
    resolveAuditExportDateRange,
    getAllAuditLogs,
    getAuditLogById,
    createAuditLog,
    exportAuditLogsPdf
};
