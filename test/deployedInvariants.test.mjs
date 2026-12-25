import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import {
    commissionAccountNote,
    diffInvariants,
    loadPins,
    platformFeeProblems,
} from "../scripts/deployed-invariants.mjs";

const pinned = loadPins();

// Fixed addresses for the custody cases, so repinning the owner or the
// commission account changes no test here.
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

// Every expected message is built from the pins in use, so a custody or fee
// repin (#26, #27, #101) is a pin-file change only; test/repinIsPinOnly.test.mjs
// runs this unchanged file against repinned copies to prove it.
const views = pinned.marketplace.views;

test("chain state matching the pin reports no drift", () => {
    assert.deepEqual(diffInvariants(stateMatching(pinned), pinned), []);
});

test("every admin lever moving is reported, one line each", () => {
    const actual = stateMatching(pinned);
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

    assert.deepEqual(sorted(diffInvariants(actual, pinned)), sorted([
        ...Object.entries(drifted).map(
            ([fn, got]) => `marketplace.${fn}: pinned ${views[fn]}, chain reports ${got}`
        ),
        `image: deployed bytecode hash changed — pinned ${pinned.image.codeHash}, chain reports ${imageHash}`,
    ]));
});

test("a pinned view that stops answering is drift, not silence", () => {
    const actual = stateMatching(pinned);
    delete actual.marketplace.views.owner;
    assert.deepEqual(diffInvariants(actual, pinned), [
        `marketplace.owner: pinned ${views.owner}, but the call no longer answers`,
    ]);
});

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

test("the deployer pin is a checksummed address", () => {
    assert.equal(DEPLOYER, ethers.utils.getAddress(DEPLOYER));
});

// The backend rule names the deployer, not the owner, so the owner is not an
// input: today's state and "keep" after the transfer (owner VinuSafe) are the
// same row, and a rotation clears the note whoever owns the contract.
test("readiness: the commission-account note follows the deployer, not the owner", () => {
    for (const [commission, warns, why] of [
        [DEPLOYER, true, "today, and keep after the transfer: commission is the deployer"],
        [DEPLOYER.toLowerCase(), true, "the same, in different checksum casing"],
        [VINUSAFE, false, "rotation to VinuSafe"],
        [TREASURY, false, "rotation to a third-party treasury"],
    ]) {
        const note = commissionAccountNote(commission, DEPLOYER);
        if (warns) {
            assert.equal(
                note,
                `commerce: commissionAccount is the deployer (${DEPLOYER}), which the backend's AGENTS.md forbids. ` +
                    "Only an owner-only setCommissionAccount call can change it.",
                why
            );
        } else {
            assert.equal(note, null, why);
        }
    }
});

test("readiness: a missing deployer pin fails loudly instead of passing silently", () => {
    assert.throws(() => commissionAccountNote(DEPLOYER, undefined), /deployer is not an address/);
    assert.throws(() => commissionAccountNote("", DEPLOYER), /commissionAccount is not an address/);
});

// Pinned and live fees are both given here, so a fee repin changes no case.
test("readiness: the live platform fee must equal the pinned fee", () => {
    for (const [pinnedFee, liveFee, problems] of [
        ["500", "500", []],
        ["100", "100", []],
        ["500", "100", ["platformFeePercentage is 100 bps, pinned 500"]],
        ["100", "500", ["platformFeePercentage is 500 bps, pinned 100"]],
    ]) {
        // BigNumbers, as the readiness script reads them.
        const live = {
            platformFeePercentage: ethers.BigNumber.from(liveFee),
            lock: ethers.BigNumber.from(0),
            newPlatformFeePercentage: ethers.BigNumber.from(0),
        };
        assert.deepEqual(platformFeeProblems(live, pinnedFee), problems, `pinned ${pinnedFee}, live ${liveFee}`);
    }
});

test("readiness: a nonzero lock or newPlatformFeePercentage fails, naming both values", () => {
    for (const [lock, newFee] of [
        ["1700000000", "0"],
        ["0", "700"],
        ["1700000000", "700"],
    ]) {
        const live = {
            platformFeePercentage: ethers.BigNumber.from(views.platformFeePercentage),
            lock: ethers.BigNumber.from(lock),
            newPlatformFeePercentage: ethers.BigNumber.from(newFee),
        };
        assert.deepEqual(platformFeeProblems(live, views.platformFeePercentage), [
            `lock is ${lock} and newPlatformFeePercentage is ${newFee}, expected both to be 0`,
        ]);
    }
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
