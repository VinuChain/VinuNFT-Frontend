import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import {
    commissionAccountNote,
    diffInvariants,
    loadPins,
} from "../scripts/deployed-invariants.mjs";

const pinned = loadPins();

// Fixed addresses for the custody cases. Nothing below reads the pinned owner
// or commission account as "today's value", so repinning either one (after
// the ownership transfer or a commission rotation) changes no test here.
const DEPLOYER = pinned._deployer;
const VINUSAFE = "0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a";
const TREASURY = "0x000000000000000000000000000000000000bEEF";

/** The committed pins with marketplace views replaced, as a repin would. */
const repinned = (views) => {
    const copy = structuredClone(pinned);
    Object.assign(copy.marketplace.views, views);
    return copy;
};

/** The live values as verify-deployed-truth.mjs captures them, unmutated. */
const stateMatching = (pins) =>
    Object.fromEntries(
        Object.entries(pins)
            .filter(([name]) => !name.startsWith("_"))
            .map(([name, pin]) => [
                name,
                { codeHash: pin.codeHash, views: { ...(pin.views ?? {}) } },
            ])
    );

const sorted = (lines) => [...lines].sort();

// The drift suite runs against the committed pins and against each custody
// repin. Every expected message is built from the pins in use, so a repin is
// a pin-file change only.
const variants = {
    "today's pins": pinned,
    "owner repinned to VinuSafe": repinned({ owner: VINUSAFE }),
    "owner and commission repinned to VinuSafe": repinned({
        owner: VINUSAFE,
        commissionAccount: VINUSAFE,
    }),
    "owner to VinuSafe, commission to a treasury": repinned({
        owner: VINUSAFE,
        commissionAccount: TREASURY,
    }),
};

for (const [variant, pins] of Object.entries(variants)) {
    const views = pins.marketplace.views;

    test(`${variant}: chain state matching the pin reports no drift`, () => {
        assert.deepEqual(diffInvariants(stateMatching(pins), pins), []);
    });

    test(`${variant}: every admin lever moving is reported, one line each`, () => {
        const actual = stateMatching(pins);
        const drifted = {
            paused: views.paused === "true" ? "false" : "true",
            platformFeePercentage: views.platformFeePercentage === "1000" ? "1001" : "1000",
            commissionAccount:
                views.commissionAccount === "0xdEaD000000000000000000000000000000000000"
                    ? "0xdEaD000000000000000000000000000000000001"
                    : "0xdEaD000000000000000000000000000000000000",
            PLATFORM_FEE_TIMELOCK: views.PLATFORM_FEE_TIMELOCK === "3600" ? "3601" : "3600",
        };
        Object.assign(actual.marketplace.views, drifted);
        const imageHash = `0x${"11".repeat(32)}`;
        actual.image.codeHash = imageHash;

        assert.deepEqual(sorted(diffInvariants(actual, pins)), sorted([
            ...Object.entries(drifted).map(
                ([fn, got]) => `marketplace.${fn}: pinned ${views[fn]}, chain reports ${got}`
            ),
            `image: deployed bytecode hash changed — pinned ${pins.image.codeHash}, chain reports ${imageHash}`,
        ]));
    });

    test(`${variant}: a pinned view that stops answering is drift, not silence`, () => {
        const actual = stateMatching(pins);
        delete actual.marketplace.views.owner;
        assert.deepEqual(diffInvariants(actual, pins), [
            `marketplace.owner: pinned ${views.owner}, but the call no longer answers`,
        ]);
    });
}

// The verifier decodes addresses through ethers (checksummed) and compares
// strings exactly, so the owner repin must use the checksummed form.
test("an owner pinned to VinuSafe matches a chain reporting VinuSafe; the lowercase pin does not", () => {
    const live = stateMatching(pinned);
    live.marketplace.views.owner = VINUSAFE;

    const safePin = repinned({ owner: VINUSAFE });
    assert.deepEqual(diffInvariants(live, safePin), []);
    assert.equal(
        live.marketplace.views.commissionAccount,
        safePin.marketplace.views.commissionAccount,
        "the commission account pin is untouched by the owner repin"
    );

    const lowerPin = repinned({ owner: VINUSAFE.toLowerCase() });
    assert.deepEqual(diffInvariants(live, lowerPin), [
        `marketplace.owner: pinned ${VINUSAFE.toLowerCase()}, chain reports ${VINUSAFE}`,
    ]);
});

test("the deployer is recorded once, checksummed, outside the drift comparison", () => {
    assert.equal(DEPLOYER, ethers.utils.getAddress(DEPLOYER));
    assert.equal(typeof pinned._deployer, "string");
    // `_` keys are prose for diffInvariants: a state with no such contract
    // still reports no drift.
    assert.deepEqual(diffInvariants(stateMatching(pinned), pinned), []);
});

// The backend rule names the deployer, not the owner.
test("readiness: today's state (owner and commission both the deployer) warns", () => {
    assert.match(
        commissionAccountNote(DEPLOYER, DEPLOYER),
        new RegExp(`commissionAccount is the deployer \\(${DEPLOYER}\\)`)
    );
});

test("readiness: keep after the transfer (owner VinuSafe, commission the deployer) warns", () => {
    // Case does not hide it: chain and pin may differ in checksum casing.
    assert.ok(commissionAccountNote(DEPLOYER.toLowerCase(), DEPLOYER));
    assert.ok(commissionAccountNote(DEPLOYER, DEPLOYER));
});

test("readiness: rotating the commission account to VinuSafe does not warn", () => {
    assert.equal(commissionAccountNote(VINUSAFE, DEPLOYER), null);
});

test("readiness: rotating the commission account to a third-party treasury does not warn", () => {
    assert.equal(commissionAccountNote(TREASURY, DEPLOYER), null);
});

test("readiness: a missing deployer pin fails loudly instead of passing silently", () => {
    assert.throws(() => commissionAccountNote(DEPLOYER, undefined), /deployer is not an address/);
    assert.throws(() => commissionAccountNote("", DEPLOYER), /commissionAccount is not an address/);
});

// The reason pinning is by explicit key: a generic "pin every zero-arg view"
// scheme would pin lastTokenId and red-light the gate on every legitimate mint.
test("no value that legitimately moves is pinned", () => {
    for (const [name, pin] of Object.entries(pinned)) {
        if (name.startsWith("_")) continue;
        assert.ok(
            !("lastTokenId" in (pin.views ?? {})),
            `${name} pins lastTokenId, which changes on every mint`
        );
    }
});

test("the pin covers the levers the marketplace owner can pull", () => {
    for (const fn of [
        "paused",
        "platformFeePercentage",
        "commissionAccount",
        "owner",
        "lock",
        "newPlatformFeePercentage",
        "PLATFORM_FEE_TIMELOCK",
    ]) {
        assert.ok(fn in pinned.marketplace.views, `marketplace.${fn} is not pinned`);
    }
    for (const name of ["marketplace", "text", "image"]) {
        assert.match(pinned[name].codeHash, /^0x[0-9a-f]{64}$/);
    }
});
