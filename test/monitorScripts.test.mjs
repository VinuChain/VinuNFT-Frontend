import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ethers } from "ethers";
import * as configModule from "../src/config.js";

const config = configModule.default?.default ?? configModule.default;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fakeChain = pathToFileURL(resolve(root, "test/helpers/fakeChain.mjs")).href;
const marketplaceAbi = JSON.parse(readFileSync(resolve(root, "src/abis/Marketplace.json"), "utf8"));
const iface = new ethers.utils.Interface(marketplaceAbi.abi ?? marketplaceAbi);

const { marketplace } = config.contractAddresses.v1;
const head = Math.max(...Object.values(config.firstBlocks.v1).map(Number)) + 10;

/** Runs a monitor script against the fake chain and resolves to all it printed. */
const run = (script, chain) =>
    new Promise((done, reject) => {
        execFile(
            process.execPath,
            ["--import", "tsx", "--import", fakeChain, resolve(root, "scripts", script)],
            {
                cwd: root,
                timeout: 60_000,
                env: { ...process.env, FAKE_CHAIN: JSON.stringify({ head, ...chain }) },
            },
            // Exit 1 is expected: the fake chain matches almost no pinned state.
            (error, stdout, stderr) =>
                error?.killed ? reject(error) : done(stdout + stderr)
        );
    });

const address = (n) => ethers.utils.hexZeroPad(ethers.utils.hexlify(n), 20);
const purchase = {
    ...iface.encodeEventLog("TokenPurchased", [address(1), 1, address(2), address(3), 0, 1, address(4), 5]),
    address: marketplace,
    blockNumber: ethers.utils.hexValue(head),
    blockHash: ethers.constants.HashZero,
    transactionHash: ethers.constants.HashZero,
    transactionIndex: "0x0",
    logIndex: "0x0",
    removed: false,
};

describe("monitor scripts", { concurrency: true }, () => {
    test("verify-deployed-truth tells an RPC error from a missing function", async () => {
        const output = await run("verify-deployed-truth.mjs", {
            callErrors: {
                [iface.getSighash("paused")]:
                    'processing response error (body="{\\"error\\":{\\"message\\":\\"execution reverted\\"}}")',
                [iface.getSighash("commissionAccount")]: "503 Service Unavailable",
            },
        });
        assert.match(output, /marketplace: frontend ABI declares paused\(\) but it is absent/);
        assert.match(output, /marketplace: could not read commissionAccount\(\).*503 Service Unavailable/);
        assert.doesNotMatch(output, /declares commissionAccount\(\) but it is absent/);
    });

    test("production-readiness counts a purchase as marketplace activity", async () => {
        const output = await run("production-readiness.mjs", { logs: [purchase] });
        assert.match(output, /discovery\s+reads ok/);
        assert.match(output, /1 marketplace log\(s\).*1 listing event\(s\)/);
    });

    test("production-readiness retries a log read that fails once", async () => {
        const output = await run("production-readiness.mjs", { logs: [purchase], failFirstGetLogs: true });
        assert.match(output, /1 marketplace log\(s\)/);
    });
});
