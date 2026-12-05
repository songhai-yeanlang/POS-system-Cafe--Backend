const Joi = require('joi');

const updateSettingsSchema = {
    body: Joi.object({
        shop_name: Joi.string().trim().min(1).max(150).optional().messages({
            'string.empty': 'Shop name cannot be empty',
            'string.min': 'Shop name must be at least 1 character',
            'string.max': 'Shop name cannot exceed 150 characters'
        }),
        address: Joi.string().trim().max(500).allow(null, '').optional().messages({
            'string.max': 'Address cannot exceed 500 characters'
        }),
        phone: Joi.string().trim().max(30).allow(null, '').optional().messages({
            'string.max': 'Phone cannot exceed 30 characters'
        }),
        logo: Joi.string()
            .trim()
            .max(500)
            .pattern(/^(?!.*\.\.)(?!.*\\)(\/uploads\/logo\/[a-zA-Z0-9._-]+|https?:\/\/.+)$/)
            .allow(null, '')
            .optional()
            .messages({
                'string.max': 'Logo URL/path cannot exceed 500 characters',
                'string.pattern.base': 'Logo must be a valid /uploads/logo/ path or HTTP(S) URL'
            }),
        exchange_rate: Joi.number().positive().precision(6).optional().messages({
            'number.base': 'Exchange rate must be a valid number',
            'number.positive': 'Exchange rate must be greater than 0'
        }),
        receipt_footer: Joi.string().trim().max(500).allow(null, '').optional().messages({
            'string.max': 'Receipt footer cannot exceed 500 characters'
        }),
        receipt_width: Joi.string().valid('58', '80').optional().messages({
            'any.only': 'Receipt width must be either 58 or 80'
        })
    }).min(1).messages({
        'object.min': 'At least one field must be provided to update settings'
    })
};

const VALID_CLEAR_TARGETS = [
    'ALL',
    'ORDERS',
    'SHIFTS',
    'EXPENSES',
    'DISCOUNT_CODES',
    'INVENTORY',
    'STOCK_MOVEMENTS',
    'RECIPES',
    'PRODUCTS',
    'CATEGORIES',
    'AUDIT_LOGS'
];

const CLEAR_DATA_CONFIRM_PHRASE = 'CLEAR_DATA';

const clearDataSchema = {
    body: Joi.object({
        targets: Joi.array()
            .items(
                Joi.string()
                    .trim()
                    .uppercase()
                    .valid(...VALID_CLEAR_TARGETS)
                    .messages({
                        'string.base': 'Each target must be a string',
                        'string.empty': 'Target cannot be empty',
                        'any.only': `Target must be one of: ${VALID_CLEAR_TARGETS.join(', ')}`
                    })
            )
            .min(1)
            .max(VALID_CLEAR_TARGETS.length)
            .unique()
            .custom((value, helpers) => {
                if (value.includes('ALL') && value.length > 1) {
                    return helpers.error('array.allExclusive');
                }
                return value;
            })
            .required()
            .messages({
                'array.base': 'Targets must be a non-empty array of valid clear targets',
                'array.min': 'At least one target must be specified',
                'array.max': `Targets cannot exceed ${VALID_CLEAR_TARGETS.length} items`,
                'array.unique': 'Duplicate clear targets are not allowed',
                'array.allExclusive': '"ALL" cannot be combined with other targets',
                'any.required': 'Targets array is required'
            }),
        confirm: Joi.string()
            .valid(CLEAR_DATA_CONFIRM_PHRASE)
            .required()
            .messages({
                'any.only': `Confirmation must equal "${CLEAR_DATA_CONFIRM_PHRASE}"`,
                'any.required': `Confirmation phrase "${CLEAR_DATA_CONFIRM_PHRASE}" is required`
            }),
        owner_password: Joi.string()
            .min(1)
            .max(128)
            .required()
            .messages({
                'string.empty': 'OWNER password is required to clear system data',
                'string.max': 'OWNER password cannot exceed 128 characters',
                'any.required': 'OWNER password is required to clear system data'
            })
    })
        .required()
        .messages({
            'any.required': 'Request body is required',
            'object.base': 'Request body must be a JSON object'
        })
};

module.exports = {
    updateSettingsSchema,
    clearDataSchema,
    VALID_CLEAR_TARGETS,
    CLEAR_DATA_CONFIRM_PHRASE
};
