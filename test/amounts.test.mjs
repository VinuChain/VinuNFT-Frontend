import { test } from "node:test";
import assert from "node:assert/strict";
import * as _mod from "../src/common/amounts.js";

const {
    addAmounts,
    exactNumber,
    minAmount,
    positiveQuantity,
    subtractAmounts,
} = _mod.default || _mod;

const LIMIT = 2n ** 53n;

test("preview quantities accept only positive safe integers", () => {
    for (const input of [3, "3", "3.0", " +3 "]) {
        assert.equal(positiveQuantity(input), 3);
    }
    assert.equal(positiveQuantity("9007199254740991"), Number.MAX_SAFE_INTEGER);
    for (const input of [
        "",
        "3e",
        "3e0",
        "1e3",
        "3E2",
        "0x3",
        null,
        "1.5",
        "3.0000000000000001",
        "0.99999999999999999",
        "0",
        "-1",
        "9007199254740993",
        undefined,
    ]) {
        assert.equal(positiveQuantity(input), null);
    }
});

test("exactNumber is a Number below 2^53 and a BigInt from there up", () => {
    assert.equal(exactNumber("5"), 5);
    assert.equal(exactNumber(LIMIT - 1n), 2 ** 53 - 1);
    assert.equal(exactNumber(LIMIT), LIMIT);
    assert.equal(exactNumber((LIMIT + 1n).toString()), LIMIT + 1n);
});

test("sums and differences mix Numbers, BigInts and typed text exactly", () => {
    assert.equal(addAmounts(2, 3), 5);
    assert.equal(addAmounts(2, LIMIT + 1n), LIMIT + 3n);
    assert.equal(addAmounts(2 ** 53 - 1, 2), LIMIT + 1n);
    assert.equal(subtractAmounts("3", 2), 1);
    assert.equal(subtractAmounts(LIMIT + 1n, 5), 2 ** 53 - 4);
    assert.equal(subtractAmounts(1, LIMIT), exactNumber(1n - LIMIT));
});

test("values that are not whole numbers behave as plain arithmetic did", () => {
    assert.equal(subtractAmounts("1.5", 1), 0.5);
    assert.equal(subtractAmounts("1e3", 1), 999);
    assert.equal(addAmounts(null, 3), 3);
    assert.ok(Number.isNaN(addAmounts(undefined, 3)));
});

test("minAmount accepts a BigInt on either side", () => {
    assert.equal(minAmount(4, 3), 3);
    assert.equal(minAmount(LIMIT, 3), 3);
    assert.equal(minAmount(3, LIMIT), 3);
    assert.equal(minAmount(LIMIT + 1n, LIMIT), LIMIT);
});

test("a missing amount leaves the minimum unknown in either order", () => {
    for (const missing of [null, undefined]) {
        for (const known of [2n ** 60n, 3, 0]) {
            assert.equal(minAmount(known, missing), null);
            assert.equal(minAmount(missing, known), null);
        }
    }
});

// The preview and the submitted value must not disagree about what is typed.
test("the dialogs' schema takes the quantities the preview takes", async () => {
    const { default: schemas } = await import("../src/common/schemas.js");
    for (const input of ["1", "3", "3.0", "9007199254740991"]) {
        const { value, error } = schemas.buy.validate({ amount: input });
        assert.equal(error, undefined, input);
        assert.equal(value.amount, positiveQuantity(input), input);
    }
    for (const input of ["3e0", "1e3", "3E2", "1.5", "0", "-1", "0x3"]) {
        assert.ok(schemas.buy.validate({ amount: input }).error, input);
        assert.equal(positiveQuantity(input), null, input);
    }
    assert.equal(
        schemas.buy.validate({ amount: "1e3" }).error.message,
        '"Amount" must be a whole number, without an exponent'
    );
});
