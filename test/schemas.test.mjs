import { test } from "node:test";
import assert from "node:assert/strict";

const { default: schemas } = await import("../src/common/schemas.js");
const { default: sanitizeSchemas } = await import(
    "../src/common/sanitizeSchemas.js"
);

// etherValidator exercised via schemas.list

test("schemas.list: valid integer price passes", () => {
    const result = schemas.list.validate({
        amount: 1,
        price: "5",
        paymentToken: "USDT",
    });
    assert.equal(result.error, undefined);
});

test("schemas.list: trailing-dot price is accepted, without its dot", () => {
    const result = schemas.list.validate({
        amount: 1,
        price: "5.",
        paymentToken: "USDT",
    });
    assert.equal(result.error, undefined);
    assert.equal(result.value.price, "5");
});

test("schemas.list: 19-decimal price sets error (over-18-decimals)", () => {
    const result = schemas.list.validate({
        amount: 1,
        price: "1.1234567890123456789",
        paymentToken: "USDT",
    });
    assert.ok(result.error !== undefined, "expected a validation error");
});

for (const price of ["1e-7", "1e3", "1E3"]) {
    for (const form of ["list", "edit"]) {
        test(`schemas.${form}: refuses the exponent price ${price}`, () => {
            const result = schemas[form].validate({
                amount: 1,
                price,
                ...(form === "list" && { paymentToken: "USDT" }),
            });
            assert.equal(
                result.error?.message,
                '"Price" must be written as a plain number, without an exponent'
            );
        });
    }
}

test("sanitizeSchemas.validMarkdown.protocols.src does not include data URIs", () => {
    assert.equal(
        sanitizeSchemas.validMarkdown.protocols.src.includes("data"),
        false,
        "validMarkdown must not allow data: URIs in src to prevent data-URI XSS"
    );
});

// The transfer recipient used to reuse the mint form's conditional rule, whose
// condition no other form sets, so every string was accepted.

for (const bad of ["not-an-address", "0x123", "0xdeadbeef", "vinu.com", ""]) {
    test(`schemas.transfer: rejects recipient ${JSON.stringify(bad)}`, () => {
        const result = schemas.transfer.validate({ to: bad, amount: 1 });
        assert.ok(result.error !== undefined, "expected a validation error");
        assert.match(
            result.error.message,
            /valid Ethereum name or address/,
            "the message must say what a valid recipient looks like"
        );
    });
}

test("schemas.transfer: rejects a missing recipient", () => {
    const result = schemas.transfer.validate({ amount: 1 });
    assert.ok(result.error !== undefined, "expected a validation error");
    assert.match(result.error.message, /valid Ethereum name or address/);
});

for (const good of [
    "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
    "nobody.eth",
]) {
    test(`schemas.transfer: accepts recipient ${good}`, () => {
        const result = schemas.transfer.validate({ to: good, amount: 1 });
        assert.equal(result.error, undefined);
        assert.equal(result.value.to, good);
    });
}

// The mint form shares the rule but keeps its toggle, and must be unaffected.

test("schemas.mint: custom recipient still ignored while the toggle is off", () => {
    const result = schemas.mint.validate({
        editionSize: 1,
        royaltyPercentage: 5,
        useCustomRecipient: false,
        customRecipient: "",
        dataType: "text/plain",
    });
    assert.equal(result.error, undefined);
});

test("schemas.mint: custom recipient still validated while the toggle is on", () => {
    const bad = schemas.mint.validate({
        editionSize: 1,
        royaltyPercentage: 5,
        useCustomRecipient: true,
        customRecipient: "0x123",
        dataType: "text/plain",
    });
    assert.match(bad.error.message, /valid Ethereum name or address/);

    const good = schemas.mint.validate({
        editionSize: 1,
        royaltyPercentage: 5,
        useCustomRecipient: true,
        customRecipient: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
        dataType: "text/plain",
    });
    assert.equal(good.error, undefined);
});

test("schemas.mint: a content type the form cannot offer is rejected", () => {
    // The Ace-based HTML editor was reachable only through this value, and the
    // Create form never offered it. A schema that keeps accepting a dataType no
    // UI can produce is how the unreachable editor survived unnoticed.
    const result = schemas.mint.validate({
        editionSize: 1,
        royaltyPercentage: 5,
        useCustomRecipient: false,
        dataType: "text/html",
    });
    assert.ok(result.error, "text/html must not validate");
});

// The mint form's two numbers: "1e3" editions is not 1000, and "1e-7" has no
// decimal point for the two-decimals rule to count.
const mintForm = (overrides) => ({
    editionSize: "1",
    royaltyPercentage: "10",
    useCustomRecipient: false,
    dataType: "text/plain",
    ...overrides,
});

for (const editionSize of ["1e3", "1E0"]) {
    test(`schemas.mint: refuses the edition size ${editionSize}`, () => {
        const { error } = schemas.mint.validate(mintForm({ editionSize }));
        assert.equal(
            error?.message,
            '"Edition size" must be a whole number, without an exponent'
        );
    });
}

for (const royaltyPercentage of ["1e-7", "1e1", "5E-1"]) {
    test(`schemas.mint: refuses the royalty ${royaltyPercentage}`, () => {
        const { error } = schemas.mint.validate(
            mintForm({ royaltyPercentage })
        );
        assert.equal(
            error?.message,
            '"Royalty percentage" must be a plain number, without an exponent'
        );
    });
}

test("schemas.mint: the ends of the royalty range still pass", () => {
    for (const royaltyPercentage of ["0", "100"]) {
        const { value, error } = schemas.mint.validate(
            mintForm({ royaltyPercentage })
        );
        assert.equal(error, undefined, royaltyPercentage);
        assert.equal(value.royaltyPercentage, Number(royaltyPercentage));
    }
});

test("schemas.mint: plain numbers still pass", () => {
    const { value, error } = schemas.mint.validate(
        mintForm({ editionSize: "1000", royaltyPercentage: "2.25" })
    );
    assert.equal(error, undefined);
    assert.equal(value.editionSize, 1000);
    assert.equal(value.royaltyPercentage, 2.25);
});
