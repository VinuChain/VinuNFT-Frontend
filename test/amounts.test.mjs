import { test } from "node:test";
import assert from "node:assert/strict";
import * as _mod from "../src/common/amounts.js";

const { addAmounts, exactNumber, minAmount, subtractAmounts } =
    _mod.default || _mod;

const LIMIT = 2n ** 53n;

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
    assert.ok(Number.isNaN(minAmount(undefined, 3)));
});
