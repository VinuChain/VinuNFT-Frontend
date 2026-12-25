/**
 * Preload (`node --import`) that answers every RPC call from memory, so a
 * monitor script can be run whole with no network. ethers' handling above
 * `send`, such as turning a failed call into CALL_EXCEPTION, stays real.
 *
 * FAKE_CHAIN is JSON: { head, headAge, chainId, logs, logsError, codeErrors,
 * callErrors, callResults, extraTextAbi }. `headAge` is in seconds. `codeErrors`
 * maps a lower-case address to the message reading its code throws, and
 * `extraTextAbi` is added to src/abis/TextNFT.json as the script reads it.
 * `logsError` is { message, calls }: log reads with those numbers, counted from
 * 1, throw the message; without `calls` they all do. `callErrors` and
 * `callResults` map a function selector to the message `send` throws or the data
 * it returns, and any other call answers "0x". Below `send`, ethers wraps errors,
 * so give messages in the wrapped form.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { ethers } from "ethers";

const {
    head,
    headAge = 0,
    chainId = 207,
    logs = [],
    logsError,
    codeErrors = {},
    callErrors = {},
    callResults = {},
    extraTextAbi,
} = JSON.parse(process.env.FAKE_CHAIN);
let getLogsCalls = 0;

const answers = {
    eth_chainId: () => ethers.utils.hexValue(chainId),
    eth_getBlockByNumber: () => ({
        number: ethers.utils.hexValue(head),
        timestamp: ethers.utils.hexValue(Math.floor(Date.now() / 1000) - headAge),
    }),
    eth_blockNumber: () => ethers.utils.hexValue(head),
    eth_getBalance: () => "0x0",
    eth_getCode: ([address]) => {
        const message = codeErrors[address.toLowerCase()];
        if (message) throw new Error(message);
        return "0x60";
    },
    eth_getLogs: ([filter]) => {
        getLogsCalls += 1;
        if (logsError && (logsError.calls ?? [getLogsCalls]).includes(getLogsCalls)) {
            throw new Error(logsError.message);
        }
        return logs.filter(
            (log) =>
                log.address.toLowerCase() === filter.address?.toLowerCase() &&
                Number(log.blockNumber) >= Number(filter.fromBlock) &&
                Number(log.blockNumber) <= Number(filter.toBlock)
        );
    },
    eth_call: ([{ data }]) => {
        const message = callErrors[data.slice(0, 10)];
        if (message) throw new Error(message);
        return callResults[data.slice(0, 10)] ?? "0x";
    },
};

ethers.providers.JsonRpcProvider.prototype.send = async (method, params) => {
    if (!answers[method]) throw new Error(`fakeChain: unexpected ${method}`);
    return answers[method](params);
};
globalThis.fetch = async (url) => {
    throw new Error(`fakeChain: no network, refused ${url}`);
};

if (extraTextAbi) {
    const { readFileSync } = fs;
    fs.readFileSync = (path, ...rest) => {
        const text = readFileSync(path, ...rest);
        if (!/TextNFT\.json$/.test(path)) return text;
        const raw = JSON.parse(text);
        return JSON.stringify([...(raw.abi ?? raw), ...extraTextAbi]);
    };
    syncBuiltinESMExports();
}
