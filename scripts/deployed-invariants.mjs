/**
 * Live-state drift detection for the deployed contracts.
 *
 * verify-deployed-truth.mjs proves every zero-arg view is *callable* and throws
 * the answer away, so it verifies shape and never state: pause could flip, the
 * fee could double and the commission account could move with the gate still
 * printing OK. This is the pure half — the values it compares are captured by
 * the reads that gate already performs, so pinning costs no extra RPC call.
 *
 * Pinning is by explicit key: a view is watched only because someone listed it
 * in deployed-invariants.json. Views that legitimately move (lastTokenId on
 * every mint) must never be pinned.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PIN_FILE = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "deployed-invariants.json"
);

export function loadPins(file = PIN_FILE) {
    return JSON.parse(readFileSync(file, "utf8"));
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The backend's custody rule (VinuNFT-Backend AGENTS.md, "Production
 * deployment rule"): the deployer key is never the commission account. The
 * rule names the deployer, not the owner, so it still applies once ownership
 * moves to a multisig, and rotating the commission account to that multisig
 * satisfies it.
 *
 * @param commissionAccount the Marketplace's live commissionAccount().
 * @param deployer the pinned deployer (`_deployer` in deployed-invariants.json).
 * @returns the readiness note to print, or null when the rule holds.
 */
export function commissionAccountNote(commissionAccount, deployer) {
    for (const [label, value] of [
        ["commissionAccount", commissionAccount],
        ["deployer", deployer],
    ]) {
        if (typeof value !== "string" || !ADDRESS.test(value)) {
            throw new Error(`${label} is not an address: ${value}`);
        }
    }
    if (commissionAccount.toLowerCase() !== deployer.toLowerCase()) return null;
    return (
        `commerce: commissionAccount is the deployer (${deployer}), which the backend's AGENTS.md forbids. ` +
        "Only an owner-only setCommissionAccount call can change it."
    );
}

/**
 * The readiness check on the Marketplace's fee views. The expected fee is the
 * committed pin, so a repin is a pin-file change only. The other two views are
 * held to zero here whatever the pin file says.
 *
 * @param live {platformFeePercentage, lock, newPlatformFeePercentage} as read
 *   from chain now (numbers, BigNumbers or strings).
 * @param pinnedFee `marketplace.views.platformFeePercentage` in
 *   deployed-invariants.json.
 * @returns one human-readable string per problem, empty when the check passes.
 */
export function platformFeeProblems(live, pinnedFee) {
    const problems = [];
    const [fee, lock, next] = [
        live.platformFeePercentage,
        live.lock,
        live.newPlatformFeePercentage,
    ].map(String);
    if (fee !== String(pinnedFee)) {
        problems.push(`platformFeePercentage is ${fee} bps, pinned ${pinnedFee}`);
    }
    if (lock !== "0" || next !== "0") {
        problems.push(`lock is ${lock} and newPlatformFeePercentage is ${next}, expected both to be 0`);
    }
    return problems;
}

/**
 * @param actual {name: {codeHash, views: {fn: value}}} as read from chain now.
 * @param pinned the committed file; `_`-prefixed keys are metadata, not contracts,
 *   and are skipped here (`_deployer` is read by production-readiness.mjs).
 * @returns one human-readable string per drift, empty when nothing moved.
 */
export function diffInvariants(actual, pinned) {
    const diffs = [];
    for (const [name, pin] of Object.entries(pinned)) {
        if (name.startsWith("_")) continue;
        const live = actual[name];
        if (!live) {
            diffs.push(`${name}: pinned in deployed-invariants.json but no such contract was read`);
            continue;
        }
        if (pin.codeHash && pin.codeHash !== live.codeHash) {
            diffs.push(
                `${name}: deployed bytecode hash changed — pinned ${pin.codeHash}, chain reports ${live.codeHash}`
            );
        }
        for (const [fn, want] of Object.entries(pin.views ?? {})) {
            const got = live.views?.[fn];
            if (got === undefined) {
                diffs.push(`${name}.${fn}: pinned ${want}, but the call no longer answers`);
            } else if (String(got) !== String(want)) {
                diffs.push(`${name}.${fn}: pinned ${want}, chain reports ${got}`);
            }
        }
    }
    return diffs;
}
