/**
 * Preload (`node --import`) that answers every RPC call from memory, so a
 * monitor script can be run whole with no network. ethers' handling above
 * `send`, such as turning a failed call into CALL_EXCEPTION, stays real.
 *
 * FAKE_CHAIN is JSON: { head, logs, failFirstGetLogs, callErrors }, where
 * `callErrors` maps a function selector to the message `send` throws. Below
 * `send`, ethers wraps the node's own message, so give it in the wrapped form.
 */
import { ethers } from "ethers";

const { head, logs = [], failFirstGetLogs = false, callErrors = {} } = JSON.parse(process.env.FAKE_CHAIN);
let getLogsCalls = 0;

const answers = {
    eth_chainId: () => "0xcf",
    eth_blockNumber: () => ethers.utils.hexValue(head),
    eth_getBalance: () => "0x0",
    eth_getCode: () => "0x60",
    eth_getLogs: ([filter]) => {
        getLogsCalls += 1;
        if (failFirstGetLogs && getLogsCalls === 1) throw new Error("429 Too Many Requests");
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
        return "0x";
    },
};

ethers.providers.JsonRpcProvider.prototype.send = async (method, params) => {
    if (!answers[method]) throw new Error(`fakeChain: unexpected ${method}`);
    return answers[method](params);
};
globalThis.fetch = async (url) => {
    throw new Error(`fakeChain: no network, refused ${url}`);
};
