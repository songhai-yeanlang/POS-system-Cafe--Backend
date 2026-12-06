/**
 * Exact decimal money utilities matching MySQL DECIMAL(12,2) half-away-from-zero
 * arithmetic using BigInt integer cents (avoids IEEE-754 floating-point drift).
 */

const MAX_INPUT_LENGTH = 100;
const MAX_SCALE = 310;
// Maximum positive amount representable in MySQL DECIMAL(12,2) columns
const MAX_DECIMAL_12_2_USD = 9999999999.99;
// 1,000x larger than MySQL DECIMAL(12,2) max while remaining 100% lossless
// to the exact cent in IEEE-754 binary64 Number.
const MAX_EXACT_USD_CENTS = 999999999999999n;

/**
 * Converts a finite number or numeric string to exact integer cents (BigInt)
 * using single-pass half-away-from-zero rounding on the 3rd decimal digit.
 */
const toCents = (value) => {
    if (typeof value !== 'number' && typeof value !== 'string') {
        throw new TypeError('Money value must be a finite number or numeric string');
    }

    let trimmed = null;
    if (typeof value === 'string') {
        if (value.length > MAX_INPUT_LENGTH) {
            throw new RangeError('Money value string exceeds maximum supported length');
        }
        trimmed = value.trim();
        if (trimmed === '') {
            throw new TypeError('Money value must be a finite number');
        }
    }

    const num = typeof value === 'number' ? value : Number(trimmed);
    if (!Number.isFinite(num)) {
        throw new TypeError('Money value must be a finite number');
    }

    const rawStr = trimmed !== null ? trimmed : String(num);
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(rawStr);
    if (!match || (!match[2] && !match[3])) {
        throw new TypeError(`Invalid decimal format: ${rawStr}`);
    }

    if (num === 0) {
        return 0n;
    }

    const [, sign, intPart = '', fracPart = '', expStr] = match;
    const isNegative = sign === '-';
    const exp = expStr !== undefined ? Number(expStr) : 0;
    const digits = (intPart + fracPart).replace(/^0+/, '');
    if (!digits) {
        return 0n;
    }

    // Exact value in cents = BigInt(digits) * 10^scale
    const scale = exp - fracPart.length + 2;
    if (!Number.isSafeInteger(scale) || scale > MAX_SCALE) {
        throw new RangeError('Money value exceeds supported decimal scale');
    }

    let cents;
    if (scale >= 0) {
        cents = BigInt(digits) * (10n ** BigInt(scale));
    } else {
        const cut = digits.length + scale;
        if (cut < 0) {
            return 0n;
        }
        cents = cut > 0 ? BigInt(digits.slice(0, cut)) : 0n;
        // Single-pass half-away-from-zero rounding (matches MySQL DECIMAL ROUND(x, 2))
        if (digits[cut] >= '5') {
            cents += 1n;
        }
    }

    return isNegative && cents > 0n ? -cents : cents;
};

/**
 * Converts exact integer cents (BigInt) back to a 2-decimal USD Number.
 */
const centsToUsd = (cents) => {
    if (typeof cents !== 'bigint') {
        throw new TypeError('Cents value must be a BigInt');
    }
    if (cents === 0n) {
        return 0;
    }
    const isNegative = cents < 0n;
    const abs = isNegative ? -cents : cents;
    if (abs > MAX_EXACT_USD_CENTS) {
        throw new RangeError('Money value exceeds exact 2-decimal USD range');
    }
    const whole = abs / 100n;
    const frac = (abs % 100n).toString().padStart(2, '0');
    return Number(`${isNegative ? '-' : ''}${whole}.${frac}`);
};

/**
 * Rounds a finite number or numeric string to 2 decimal places (half-away-from-zero).
 */
const roundUsd = (value) => centsToUsd(toCents(value));

/**
 * Exact MySQL DECIMAL(12,2) parity for:
 *   ROUND((subtotal * discount_value) / 100, 2)
 */
const calculatePercentDiscount = (subtotal, percent) => {
    const subtotalCents = toCents(subtotal);
    const percentBp = toCents(percent); // 2-decimal percentage in basis points (0..10000)
    const rawSubtotal = Number(subtotal);
    const rawPercent = Number(percent);

    if (rawSubtotal < 0) {
        throw new RangeError('Subtotal cannot be negative');
    }
    if (subtotalCents > MAX_EXACT_USD_CENTS) {
        throw new RangeError('Subtotal exceeds exact 2-decimal USD range');
    }
    if (rawPercent < 0 || rawPercent > 100) {
        throw new RangeError('Percentage discount must be between 0 and 100');
    }

    const discountCents = (subtotalCents * percentBp + 5000n) / 10000n;
    return centsToUsd(discountCents);
};

/**
 * Exact USD net total calculation: max(0, subtotal - discountAmount).
 */
const calculateNetTotal = (subtotal, discountAmount) => {
    const subtotalCents = toCents(subtotal);
    const discountCents = toCents(discountAmount);

    if (Number(subtotal) < 0 || Number(discountAmount) < 0) {
        throw new RangeError('Subtotal and discount amount cannot be negative');
    }
    if (subtotalCents > MAX_EXACT_USD_CENTS || discountCents > MAX_EXACT_USD_CENTS) {
        throw new RangeError('Money value exceeds exact 2-decimal USD range');
    }

    const netCents = subtotalCents > discountCents ? subtotalCents - discountCents : 0n;
    return centsToUsd(netCents);
};

module.exports = {
    MAX_DECIMAL_12_2_USD,
    toCents,
    centsToUsd,
    roundUsd,
    calculatePercentDiscount,
    calculateNetTotal
};
