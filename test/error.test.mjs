import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";

const { formatError, isTransportFailure } = await import(
    "../src/common/error.js"
);

const logger = new ethers.utils.Logger("test");
const { errors } = ethers.utils.Logger;
const RPC = "https://rpc.vinuchain.org";
const requestBody = JSON.stringify({
    method: "eth_call",
    params: [{ to: "0x8974", data: "0x571733ab" }, "latest"],
    id: 57,
    jsonrpc: "2.0",
});

// Built with ethers' own logger, so message, reason and code are what the page
// gets, not a paraphrase of them.
const missingResponse = () =>
    logger.makeError("missing response", errors.SERVER_ERROR, {
        requestBody,
        requestMethod: "POST",
        serverError: new TypeError("Failed to fetch"),
        url: RPC,
    });
const noNetwork = () =>
    logger.makeError("could not detect network", errors.NETWORK_ERROR, {
        event: "noNetwork",
    });
const noRevertData = (error) =>
    logger.makeError(
        "missing revert data in call exception; Transaction reverted without a reason string",
        errors.CALL_EXCEPTION,
        { data: "0x", transaction: { to: "0x8974", data: "0x571733ab" }, error }
    );
/** What ethers throws when the node answers with a JSON-RPC error. */
const nodeAnswer = (code, message) => {
    const error = Object.assign(new Error(message), { code });
    return logger.makeError("processing response error", errors.SERVER_ERROR, {
        body: JSON.stringify({ jsonrpc: "2.0", id: 57, error: { code, message } }),
        error,
        requestBody,
        requestMethod: "POST",
        url: RPC,
    });
};
const tooManyRequests = () =>
    logger.makeError("bad response", errors.SERVER_ERROR, {
        status: 429,
        headers: {},
        body: "<h1>429 Too Many Requests</h1>",
        requestBody,
        requestMethod: "POST",
        url: RPC,
    });
const timeout = () =>
    logger.makeError("timeout", errors.TIMEOUT, {
        requestBody,
        requestMethod: "POST",
        timeout: 120000,
        url: RPC,
    });

let logged;
beforeEach(() => {
    logged = mock.method(console, "error", () => {});
});
afterEach(() => logged.mock.restore());

function shown(error) {
    const text = formatError(error);
    assert.doesNotMatch(
        text,
        /[{}]|requestBody|jsonrpc|https?:|\beth_|SERVER_ERROR|CALL_EXCEPTION/i
    );
    assert.equal(logged.mock.calls.at(-1).arguments[0], error);
    return text;
}

const TRANSPORT = {
    "could not detect network": noNetwork(),
    "missing response": missingResponse(),
    "missing revert data, with no cause given": noRevertData(undefined),
    "missing revert data, from a request with no answer": noRevertData(missingResponse()),
    "an HTTP 429": tooManyRequests(),
    "a timeout": timeout(),
    "a wallet's internal error": Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 }),
    "gas that could not be estimated because nothing answered": logger.makeError(
        "cannot estimate gas; transaction may fail or may require manual gas limit",
        errors.UNPREDICTABLE_GAS_LIMIT,
        { error: missingResponse(), method: "estimateGas" }
    ),
    "a plain error that quotes the request": new Error(`failed (requestBody=${requestBody})`),
};

test("every way of not being answered reads as one sentence with a next step", () => {
    const sentences = new Set();
    for (const [what, error] of Object.entries(TRANSPORT)) {
        assert.equal(isTransportFailure(error), true, what);
        sentences.add(shown(error));
    }
    assert.equal(sentences.size, 1);
    assert.match([...sentences][0], /public RPC is busy.*Retry/);
});

test("an answer from the node is not a transport failure", () => {
    for (const error of [
        nodeAnswer(-32000, "too wide blocks range, the limit is 100000"),
        noRevertData(nodeAnswer(3, "execution reverted")),
        new TypeError("Cannot read properties of undefined"),
        null,
        undefined,
        "text",
    ]) {
        assert.equal(isTransportFailure(error), false, String(error));
    }
    // It still never reaches the page raw.
    assert.match(shown(nodeAnswer(-32000, "missing trie node")), /public RPC/);
});

test("a revert reason is kept as plain text", () => {
    const decoded = logger.makeError(
        'call revert exception; VM Exception while processing transaction: reverted with reason string "Not the owner"',
        errors.CALL_EXCEPTION,
        {
            method: "burn(uint256)",
            data: "0x08c379a0",
            errorArgs: ["Not the owner"],
            errorName: "Error",
            errorSignature: "Error(string)",
            reason: "Not the owner",
        }
    );
    const estimated = logger.makeError(
        "cannot estimate gas; transaction may fail or may require manual gas limit",
        errors.UNPREDICTABLE_GAS_LIMIT,
        {
            reason: "execution reverted: Not the owner",
            method: "estimateGas",
            error: nodeAnswer(3, "execution reverted: Not the owner"),
        }
    );
    const fromWallet = Object.assign(new Error("Internal JSON-RPC error."), {
        code: -32603,
        data: { code: 3, message: "execution reverted: Not the owner" },
    });
    for (const error of [decoded, estimated, fromWallet]) {
        assert.equal(shown(error), "Not the owner");
        assert.equal(isTransportFailure(error), false);
    }
});

test("a revert with no usable reason says so", () => {
    for (const error of [
        noRevertData(nodeAnswer(3, "execution reverted")),
        nodeAnswer(3, "execution reverted: see https://evil.example/claim"),
    ]) {
        assert.equal(shown(error), "The contract refused this without a readable reason.");
    }
});

test("a wallet rejection says the user did it", () => {
    const rejected = Object.assign(new Error("User rejected the request."), { code: 4001 });
    for (const error of [
        rejected,
        logger.makeError("user rejected transaction", errors.ACTION_REJECTED, {
            action: "sendTransaction",
            transaction: { to: "0x8974" },
        }),
        { message: "MetaMask Tx Signature: User denied transaction signature." },
        logger.makeError("processing response error", errors.SERVER_ERROR, { error: rejected }),
    ]) {
        assert.equal(shown(error), "You rejected the request in your wallet");
    }
});

test("a wallet on another network is told so, not that the RPC is busy", () => {
    // What ethers throws once the wallet has moved to another chain.
    const changed = logger.makeError("underlying network changed", errors.NETWORK_ERROR, {
        event: "changed",
        network: { chainId: 207, name: "unknown" },
        detectedNetwork: { chainId: 1, name: "homestead" },
    });
    assert.equal(isTransportFailure(changed), false);
    assert.equal(
        shown(changed),
        "Your wallet is on another network. Switch it to VinuChain and try again."
    );
    // What a wallet answers when it does not know the chain it is asked for.
    assert.equal(
        shown(
            Object.assign(new Error("Unrecognized chain ID. Try adding the chain first."), {
                code: 4902,
            })
        ),
        "Unrecognized chain ID. Try adding the chain first."
    );
});

test("other errors keep their own words, without what ethers appends", () => {
    assert.equal(
        shown(
            logger.makeError(
                "insufficient funds for intrinsic transaction cost",
                errors.INSUFFICIENT_FUNDS,
                { error: nodeAnswer(-32000, "insufficient funds"), method: "estimateGas" }
            )
        ),
        "insufficient funds for intrinsic transaction cost"
    );
    // A mined transaction that failed is not a busy RPC.
    assert.equal(
        shown(
            logger.makeError("transaction failed", errors.CALL_EXCEPTION, {
                transactionHash: "0xab",
                transaction: {},
                receipt: { status: 0 },
            })
        ),
        "transaction failed"
    );
    assert.equal(
        shown(
            Object.assign(new Error("Internal JSON-RPC error."), {
                code: -32603,
                data: { code: -32000, message: "nonce too low" },
            })
        ),
        "Internal JSON-RPC error: nonce too low."
    );
    assert.equal(shown(new Error("Could not resolve ENS name.")), "Could not resolve ENS name.");
    for (const nothing of [null, undefined, {}, new Error("")]) {
        assert.equal(shown(nothing), "Unknown error.");
    }
});
