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

const { marketplace, image } = config.contractAddresses.v1;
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

// The form ethers gives an HTTP error, with the response's headers and body.
const OUTAGE =
    'bad response (status=503, headers={"accept-ranges":"bytes"}, body="<h1>orange</h1>", code=SERVER_ERROR)';
const selector = (signature) => ethers.utils.id(signature).slice(0, 10);
const badName = { [selector("name()")]: ethers.utils.hexZeroPad("0x01", 32) };

describe("monitor scripts", { concurrency: true }, () => {
    test("verify-deployed-truth tells an RPC error from a missing function", async () => {
        const output = await run("verify-deployed-truth.mjs", {
            callErrors: {
                [iface.getSighash("paused")]:
                    'processing response error (body="{\\"error\\":{\\"message\\":\\"execution reverted\\"}}")',
                [iface.getSighash("commissionAccount")]: OUTAGE,
            },
            callResults: badName,
        });
        assert.match(output, /marketplace: frontend ABI declares paused\(\) but it is absent/);
        assert.match(output, /marketplace: could not read commissionAccount\(\).*re-run first: bad response/);
        assert.doesNotMatch(output, /declares commissionAccount\(\) but it is absent/);
        // Answered "0x": no code behind the selector, and no error from the node.
        assert.match(output, /marketplace: frontend ABI declares owner\(\) but it is absent/);
        // Answered, but not with what the ABI says: drift, which a re-run repeats.
        assert.match(output, /text: name\(\) at \S+ answered or reverted with 0x0+1, which the frontend ABI cannot decode/);
        assert.doesNotMatch(output, /could not read name\(\)/);
    });

    test("verify-deployed-truth tells an RPC error from a log range that is too wide", async () => {
        const [outage, refused, lastProbeOut] = await Promise.all(
            [
                { message: OUTAGE },
                { message: "too wide blocks range, the limit is 100" },
                { message: OUTAGE, calls: [4] },
            ].map((logsError) => run("verify-deployed-truth.mjs", { logsError }))
        );
        for (const key of ["maxLogBlockRange", "maxUnfilteredLogBlockRange"]) {
            assert.match(outage, new RegExp(`could not probe config\\.${key}=.*re-run first: bad response`));
            assert.match(refused, new RegExp(`config\\.${key}=\\d+ is too wide for .*limit is 100`));
        }
        assert.doesNotMatch(outage, /is too wide/);
        assert.match(lastProbeOut, /could not probe config\.maxUnfilteredLogBlockRange=100 plus one/);
    });

    test("verify-deployed-truth reports drift even when a later contract cannot be read", async () => {
        const output = await run("verify-deployed-truth.mjs", {
            callResults: badName,
            codeErrors: { [image.toLowerCase()]: OUTAGE },
        });
        assert.match(output, /text: name\(\) at \S+ answered or reverted with/);
        assert.match(output, /image: could not finish checking \S+, re-run first if this is an outage: bad response/);
    });

    test("verify-deployed-truth reads a view whose name the ABI overloads", async () => {
        const output = await run("verify-deployed-truth.mjs", {
            callResults: { [selector("totalSupply()")]: ethers.utils.hexZeroPad("0x64", 32) },
            extraTextAbi: [
                {
                    type: "function",
                    name: "totalSupply",
                    inputs: [],
                    outputs: [{ type: "uint256", name: "" }],
                    stateMutability: "view",
                },
            ],
        });
        assert.match(output, /text: frontend ABI declares name\(\) but it is absent/);
        assert.doesNotMatch(output, /totalSupply/);
    });

    test("verify-deployed-truth stops at a wrong chain or an out-of-date node", async () => {
        const [wrongChain, stale] = await Promise.all([
            run("verify-deployed-truth.mjs", { chainId: 206 }),
            run("verify-deployed-truth.mjs", { headAge: 2 * 60 * 60 }),
        ]);
        assert.match(wrongChain, /FAIL: chain id: config says 207, \S+ reports 206/);
        assert.match(stale, /FAIL: \S+ is out of date: its latest block, \d+, is 1(19|20) minutes old/);
    });

    test("production-readiness counts a purchase as marketplace activity", async () => {
        const output = await run("production-readiness.mjs", { logs: [purchase] });
        assert.match(output, /discovery\s+reads ok/);
        assert.match(output, /1 marketplace log\(s\).*1 listing event\(s\)/);
    });

    test("production-readiness retries a log read that fails once", async () => {
        const output = await run("production-readiness.mjs", {
            logs: [purchase],
            logsError: { message: OUTAGE, calls: [1] },
        });
        assert.match(output, /1 marketplace log\(s\)/);
    });
});
