const Joi = require('joi');

const AUDIT_EXPORT_PERIODS = Object.freeze([
    'this_month',
    '1_month',
    '2_months',
    '6_months',
    '1_year',
    '2_years',
    '3_years',
    'custom'
]);

const MAX_EXPORT_ROWS = 5000;
const MAX_CUSTOM_RANGE_DAYS = 1096; // 3 years inclusive of leap day
const MAX_CUSTOM_SPAN_MS = MAX_CUSTOM_RANGE_DAYS * 86400000 + 86399999; // 1096d 23h 59m 59.999s

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_REGEX = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?(Z|[+-]\d{2}:?\d{2})?$/i;

const pad2 = (num) => String(num).padStart(2, '0');
const pad4 = (num) => String(num).padStart(4, '0');

const daysInMonth = (year, month1To12) =>
    new Date(Date.UTC(year, month1To12, 0)).getUTCDate();

const formatDateComponents = ({ year, month, day, hours, minutes, seconds }) => ({
    formatted: `${pad4(year)}-${pad2(month)}-${pad2(day)} ${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`,
    compactDate: `${pad4(year)}${pad2(month)}${pad2(day)}`
});

const parseCustomDateBoundary = (rawValue, isEnd = false) => {
    if (typeof rawValue !== 'string') {
        return null;
    }
    const trimmed = rawValue.trim();
    if (!trimmed) {
        return null;
    }

    const dateOnlyMatch = DATE_ONLY_REGEX.exec(trimmed);
    if (dateOnlyMatch) {
        const year = Number(dateOnlyMatch[1]);
        const month = Number(dateOnlyMatch[2]);
        const day = Number(dateOnlyMatch[3]);
        if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
            return null;
        }
        const hours = isEnd ? 23 : 0;
        const minutes = isEnd ? 59 : 0;
        const seconds = isEnd ? 59 : 0;
        const { formatted, compactDate } = formatDateComponents({ year, month, day, hours, minutes, seconds });
        return {
            year,
            month,
            day,
            hours,
            minutes,
            seconds,
            formatted,
            compactDate,
            wallMs: Date.UTC(year, month - 1, day, hours, minutes, seconds),
            utcMs: null
        };
    }

    const dateTimeMatch = DATE_TIME_REGEX.exec(trimmed);
    if (!dateTimeMatch) {
        return null;
    }

    const year = Number(dateTimeMatch[1]);
    const month = Number(dateTimeMatch[2]);
    const day = Number(dateTimeMatch[3]);
    const hours = Number(dateTimeMatch[4]);
    const minutes = Number(dateTimeMatch[5]);
    const seconds = dateTimeMatch[6] !== undefined ? Number(dateTimeMatch[6]) : 0;
    const millis = dateTimeMatch[7] !== undefined ? Number(dateTimeMatch[7].padEnd(3, '0')) : 0;
    const tz = dateTimeMatch[8] || null;

    if (
        year < 1000 || year > 9999 ||
        month < 1 || month > 12 ||
        day < 1 || day > daysInMonth(year, month) ||
        hours < 0 || hours > 23 ||
        minutes < 0 || minutes > 59 ||
        seconds < 0 || seconds > 59
    ) {
        return null;
    }

    if (tz) {
        let normalizedTz = tz.toUpperCase();
        if (normalizedTz !== 'Z') {
            const sign = normalizedTz[0];
            const digits = normalizedTz.slice(1).replace(':', '');
            const tzHours = Number(digits.slice(0, 2));
            const tzMinutes = Number(digits.slice(2, 4));
            if (tzHours > 23 || tzMinutes > 59) {
                return null;
            }
            normalizedTz = `${sign}${pad2(tzHours)}:${pad2(tzMinutes)}`;
        }
        const frac = `.${String(millis).padStart(3, '0')}`;
        const isoString = `${pad4(year)}-${pad2(month)}-${pad2(day)}T${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}${frac}${normalizedTz}`;
        const parsed = new Date(isoString);
        if (Number.isNaN(parsed.getTime())) {
            return null;
        }
        const local = {
            year: parsed.getFullYear(),
            month: parsed.getMonth() + 1,
            day: parsed.getDate(),
            hours: parsed.getHours(),
            minutes: parsed.getMinutes(),
            seconds: parsed.getSeconds()
        };
        if (local.year < 1000 || local.year > 9999) {
            return null;
        }
        const { formatted, compactDate } = formatDateComponents(local);
        return {
            ...local,
            formatted,
            compactDate,
            wallMs: Date.UTC(local.year, local.month - 1, local.day, local.hours, local.minutes, local.seconds, millis),
            utcMs: parsed.getTime()
        };
    }

    const { formatted, compactDate } = formatDateComponents({ year, month, day, hours, minutes, seconds });
    return {
        year,
        month,
        day,
        hours,
        minutes,
        seconds,
        formatted,
        compactDate,
        wallMs: Date.UTC(year, month - 1, day, hours, minutes, seconds, millis),
        utcMs: null
    };
};

const validateCustomDateRange = (startDate, endDate) => {
    const start = parseCustomDateBoundary(startDate, false);
    const end = parseCustomDateBoundary(endDate, true);
    if (!start || !end) {
        return { error: 'start_date and end_date must be valid YYYY-MM-DD or ISO date-time strings' };
    }
    const bothHaveUtc = start.utcMs !== null && end.utcMs !== null;
    const diffMs = bothHaveUtc ? end.utcMs - start.utcMs : end.wallMs - start.wallMs;
    if (diffMs < 0 || end.formatted < start.formatted) {
        return { error: 'end_date must be greater than or equal to start_date' };
    }
    if (diffMs > MAX_CUSTOM_SPAN_MS) {
        return { error: `Custom date range cannot exceed ${MAX_CUSTOM_RANGE_DAYS} days (3 years)` };
    }
    return { start, end };
};

const customDateStringValidator = (isEnd) => (value, helpers) => {
    const parsed = parseCustomDateBoundary(value, isEnd);
    if (!parsed) {
        return helpers.error('string.isoDate');
    }
    return value;
};

const getAuditLogsSchema = {
    query: Joi.object({
        page: Joi.number().integer().min(1).default(1),
        limit: Joi.number().integer().min(1).max(100).default(20),
        user_id: Joi.number().integer().positive().optional(),
        action: Joi.string().trim().max(100).optional(),
        table_name: Joi.string().trim().max(64).optional(),
        search: Joi.string().trim().max(150).allow('').optional(),
        start_date: Joi.date().iso().raw().optional(),
        end_date: Joi.date().iso().raw().optional()
    })
};

const getAuditLogByIdSchema = {
    params: Joi.object({
        id: Joi.number().integer().positive().required().messages({
            'number.base': 'Audit log ID must be a number',
            'number.integer': 'Audit log ID must be an integer',
            'number.positive': 'Audit log ID must be a positive number',
            'any.required': 'Audit log ID is required'
        })
    })
};

const exportAuditLogsPdfSchema = {
    query: Joi.object({
        period: Joi.string()
            .trim()
            .lowercase()
            .valid(...AUDIT_EXPORT_PERIODS)
            .required()
            .messages({
                'any.required': 'Export period is required',
                'any.only': `Period must be one of: ${AUDIT_EXPORT_PERIODS.join(', ')}`
            }),
        start_date: Joi.when('period', {
            is: 'custom',
            then: Joi.string()
                .trim()
                .custom(customDateStringValidator(false))
                .required()
                .messages({
                    'any.required': 'start_date is required when period is custom',
                    'string.isoDate': 'start_date must be a valid YYYY-MM-DD or ISO date-time string'
                }),
            otherwise: Joi.forbidden().messages({
                'any.unknown': 'start_date is only allowed when period is custom'
            })
        }),
        end_date: Joi.when('period', {
            is: 'custom',
            then: Joi.string()
                .trim()
                .custom(customDateStringValidator(true))
                .required()
                .messages({
                    'any.required': 'end_date is required when period is custom',
                    'string.isoDate': 'end_date must be a valid YYYY-MM-DD or ISO date-time string'
                }),
            otherwise: Joi.forbidden().messages({
                'any.unknown': 'end_date is only allowed when period is custom'
            })
        }),
        user_id: Joi.number().integer().positive().optional(),
        action: Joi.string().trim().max(100).optional(),
        table_name: Joi.string().trim().max(64).optional(),
        search: Joi.string().trim().max(150).allow('').optional()
    }).custom((value, helpers) => {
        if (value.period !== 'custom') {
            return value;
        }
        const check = validateCustomDateRange(value.start_date, value.end_date);
        if (check.error) {
            return helpers.message(check.error);
        }
        return value;
    })
};

module.exports = {
    AUDIT_EXPORT_PERIODS,
    MAX_EXPORT_ROWS,
    MAX_CUSTOM_RANGE_DAYS,
    MAX_CUSTOM_SPAN_MS,
    daysInMonth,
    formatDateComponents,
    parseCustomDateBoundary,
    validateCustomDateRange,
    getAuditLogsSchema,
    getAuditLogByIdSchema,
    exportAuditLogsPdfSchema
};
