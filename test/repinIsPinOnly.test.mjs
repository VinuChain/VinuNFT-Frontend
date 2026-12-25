/**
 * The custody tickets (VinuNFT-Frontend #26 owner to VinuSafe, #27 commission
 * rotation) and the fee repin (#101) must be pin-file changes only. This proves
 * it the direct way: copy the drift module and its test file byte for byte into
 * a scratch tree, write a repinned deployed-invariants.json beside them, and
 * run that unchanged test file. If any expected message were still hardcoded, a
 * repin would fail here.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COPIED = ["scripts/deployed-invariants.mjs", "test/deployedInvariants.test.mjs"];
const PIN = "scripts/deployed-invariants.json";
const VINUSAFE = "0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a";

/** Runs the copied test file against `pins`; returns the TAP counts. */
function runAgainst(pins) {
    const dir = mkdtempSync(join(tmpdir(), "vinunft-repin-"));
    try {
        for (const path of COPIED) {
            mkdirSync(dirname(join(dir, path)), { recursive: true });
            copyFileSync(join(root, path), join(dir, path));
            assert.deepEqual(readFileSync(join(dir, path)), readFileSync(join(root, path)));
        }
        writeFileSync(join(dir, PIN), `${JSON.stringify(pins, null, 2)}\n`);
        // The test file imports ethers; resolve it from this checkout.
        symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
        // A fresh runner, not a subtest of this one: drop the parent's context.
        const { NODE_TEST_CONTEXT, ...env } = process.env;
        const run = spawnSync(
            process.execPath,
            ["--test", "--test-reporter=tap", join(dir, "test/deployedInvariants.test.mjs")],
            { cwd: dir, encoding: "utf8", env, timeout: 60_000 }
        );
        if (run.error) throw run.error;
        const count = (key) => Number(run.stdout.match(new RegExp(`^# ${key} (\\d+)$`, "m"))?.[1]);
        return { status: run.status, pass: count("pass"), fail: count("fail"), output: run.stdout + run.stderr };
    } finally {
        // Unlink the junction first so the recursive delete can never reach
        // into the real node_modules.
        const link = join(dir, "node_modules");
        if (existsSync(link)) unlinkSync(link);
        rmSync(dir, { recursive: true, force: true });
    }
}

const committed = JSON.parse(readFileSync(join(root, PIN), "utf8"));
const repin = (views) => {
    const copy = structuredClone(committed);
    Object.assign(copy.marketplace.views, views);
    copy._captured = "repinned by test/repinIsPinOnly.test.mjs";
    return copy;
};

const baseline = runAgainst(committed);

test("the copied suite passes against the committed pins (the control)", () => {
    assert.equal(baseline.status, 0, baseline.output);
    assert.equal(baseline.fail, 0, baseline.output);
    assert.ok(baseline.pass > 0, baseline.output);
});

for (const [name, views] of Object.entries({
    "#26 owner to VinuSafe": { owner: VINUSAFE },
    "#27 commission rotated to VinuSafe": { commissionAccount: VINUSAFE },
    "#26 and #27 together": { owner: VINUSAFE, commissionAccount: VINUSAFE },
    "#101 platform fee to 100 bps": { platformFeePercentage: "100" },
})) {
    test(`repin ${name}: the unchanged test file passes, every test still runs`, () => {
        const result = runAgainst(repin(views));
        assert.equal(result.status, 0, result.output);
        assert.equal(result.fail, 0, result.output);
        assert.equal(result.pass, baseline.pass, result.output);
    });
}

test("the check is not vacuous: a pin that breaks an invariant fails the copied suite", () => {
    const broken = repin({});
    broken.marketplace.views.lastTokenId = "1";
    const result = runAgainst(broken);
    assert.notEqual(result.status, 0, result.output);
    assert.ok(result.fail > 0, result.output);
});
