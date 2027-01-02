import { test } from "node:test";
import assert from "node:assert/strict";

const _mod = await import("../src/common/listingWarning.js");
const { listingWarning } = _mod.default || _mod;

const NONE = 'You don\'t have any "free" (not tied to listings) tokens. ';
const TIED = "tied to existing listings, making some listings unfulfillable.";

test("with no free token, every token listed is a tied one", () => {
    assert.equal(
        listingWarning(1, 0),
        `${NONE}Proceeding will use 1 token ${TIED}`
    );
    assert.equal(
        listingWarning(3, 0),
        `${NONE}Proceeding will use 3 tokens ${TIED}`
    );
});

test("one free token is singular", () => {
    assert.equal(
        listingWarning(2, 1),
        `You only have 1 "free" (not tied to listings) token. Proceeding will use 1 token ${TIED}`
    );
});

test("several free tokens and several over are plural", () => {
    assert.equal(
        listingWarning(5, 2),
        `You only have 2 "free" (not tied to listings) tokens. Proceeding will use 3 tokens ${TIED}`
    );
});
