/**
 * A uint256 as a Number up to the safe integer limit, then a BigInt from 2^53 up.
 *
 * Both compare with `<`, `>`, `==` and `<=`. Adding or subtracting them needs
 * the helpers below, because JavaScript throws when the two types are mixed,
 * and JSX needs `.toString()`: React renders a bare BigInt as nothing.
 */
export function exactNumber(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) || Number.isNaN(number)
        ? number
        : BigInt(value);
}

// Digits, with an optional "+" and an all-zero fraction. No exponent: a typed
// "1e3" is refused rather than read as 1000.
const WHOLE_NUMBER = /^\s*\+?\d+(\.0*)?\s*$/;

/**
 * Form previews use only quantities that can be submitted as whole numbers.
 * `quantitySchema` in schemas.js accepts the same values.
 */
export function positiveQuantity(value) {
    // Checked as typed, because Number() rounds "3.0000000000000001" to 3.
    if (typeof value === "string" && !WHOLE_NUMBER.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 1 ? number : null;
}

function combine(a, b, sign) {
    try {
        return exactNumber(BigInt(a) + BigInt(sign) * BigInt(b));
    } catch {
        // Not whole numbers: a balance still loading, or a half-typed form
        // value such as "1.5". Plain arithmetic, as for any other Number.
        return Number(a) + sign * Number(b);
    }
}

export const addAmounts = (a, b) => combine(a, b, 1);
export const subtractAmounts = (a, b) => combine(a, b, -1);

/** Math.min, which throws when it is given a BigInt. */
export function minAmount(a, b) {
    if (a == null || b == null) return null;
    if (typeof a !== "bigint" && typeof b !== "bigint") {
        return Math.min(a, b);
    }
    return b < a ? b : a;
}
