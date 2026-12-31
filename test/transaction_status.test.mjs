import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { RecoilRoot } from "recoil";
import { ethers } from "ethers";
import { chainReceipt } from "./helpers/browserHarness.mjs";

const {
    classifyTransactionError,
    pruneTransactions,
    statusFromReceipt,
    TRANSACTION_MAX_AGE_MS,
    nextStoredTransactions,
    restoreUnresolved,
    RESTORE_WATCH_MS,
    useTransactionHelper,
    waitForResult,
    waitForSuccess,
} = await import("../src/common/transaction_status.js");
const { defaultReadProvider } = await import("../src/common/provider.js");

const eventually = async (check) => {
    for (let i = 0; i < 400 && !check(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(check());
};

const rawReceipt = (hash, fields) => ({
    ...chainReceipt(fields),
    transactionHash: hash,
});

const REPLACEMENT = `0x${"22".repeat(32)}`;

const replaced = (reason, extra = {}) => ({
    code: "TRANSACTION_REPLACED",
    reason,
    replacement: { hash: REPLACEMENT },
    ...extra,
});

test("a repriced transaction succeeded, on the replacement hash", () => {
    const receipt = { status: 1, blockNumber: 42, logs: [] };
    const result = classifyTransactionError(replaced("repriced", { receipt }));

    assert.equal(result.status, "success");
    assert.equal(result.hash, REPLACEMENT);
    assert.equal(result.receipt.blockNumber, 42);
    // A provider receipt has no parsed events; minting.js reads them unguarded.
    assert.deepEqual(result.receipt.events, []);
});

test("a repriced transaction that reverted is an error, on the replacement hash", () => {
    const receipt = { status: 0, blockNumber: 42, logs: [] };
    const result = classifyTransactionError(replaced("repriced", { receipt }));

    assert.equal(result.status, "error");
    assert.equal(result.hash, REPLACEMENT);
    assert.equal(result.transaction.hash, REPLACEMENT);
    assert.equal(result.errorMessage, "Transaction reverted on chain.");
});

test("a repriced transaction keeps events it already carries", () => {
    const events = [{ event: "TransferSingle" }];
    const result = classifyTransactionError(
        replaced("repriced", { receipt: { blockNumber: 42, events } })
    );

    assert.deepEqual(result.receipt.events, events);
});

test("a repriced mint's raw receipt still identifies the minted token", () => {
    // A repriced receipt comes from the provider, so its logs are raw. This one
    // is the harness's realistic TransferSingle — same encoding a wallet
    // returns — and the assertions below are the predicate mint.js and
    // minting.js actually run on `receipt.events`.
    const receipt = chainReceipt({
        transferSingle: { nft: "text", id: 7, amount: 1 },
    });
    const result = classifyTransactionError(replaced("repriced", { receipt }));

    const minted = result.receipt.events.filter(
        (event) =>
            event.event === "TransferSingle" &&
            event.args.from === ethers.constants.AddressZero
    );
    assert.equal(
        minted.length,
        1,
        "a sped-up mint that mined must still name its token"
    );
    assert.equal(minted[0].args[3].toString(), "7");
});

test("a log no shipped ABI describes survives decoding as a raw entry", () => {
    // ethers' own wait() leaves unparseable logs in place rather than dropping
    // them, and a receipt that silently loses logs is worse than one with none.
    const receipt = chainReceipt({ transferSingle: { nft: "text", id: 7 } });
    const stranger = { ...receipt.logs[0], address: `0x${"11".repeat(20)}` };
    const result = classifyTransactionError(
        replaced("repriced", { receipt: { ...receipt, logs: [stranger] } })
    );

    assert.equal(result.receipt.events.length, 1);
    assert.equal(result.receipt.events[0].event, undefined);
    assert.equal(result.receipt.events[0].address, stranger.address);
});

test("a cancelled transaction is an error naming the replacement", () => {
    const result = classifyTransactionError(replaced("cancelled"));

    assert.equal(result.status, "error");
    assert.equal(result.hash, REPLACEMENT);
    assert.match(result.errorMessage, /cancelled/i);
});

test("a replaced transaction is an error naming the replacement", () => {
    const result = classifyTransactionError(replaced("replaced"));

    assert.equal(result.status, "error");
    assert.equal(result.hash, REPLACEMENT);
    assert.match(result.errorMessage, /replaced/i);
});

test("anything else keeps the existing formatted error and no hash", () => {
    const result = classifyTransactionError({
        code: "UNPREDICTABLE_GAS_LIMIT",
        message: "execution reverted: not enough tokens",
    });

    assert.equal(result.status, "error");
    assert.equal(result.hash, undefined);
    assert.ok(result.errorMessage.length > 0);
});

const NOW = 1_700_000_000_000;
const stored = (updatedAt) => ({
    id: 0,
    name: "Buy NFTs #1",
    status: "approved",
    hash: `0x${"33".repeat(32)}`,
    updatedAt,
});

test("prune keeps a transaction from within the last day", () => {
    const kept = { a: stored(NOW - TRANSACTION_MAX_AGE_MS + 1000) };

    assert.deepEqual(pruneTransactions(kept, NOW), kept);
});

test("prune drops a transaction older than a day, so the key cannot grow forever", () => {
    const result = pruneTransactions(
        { old: stored(NOW - TRANSACTION_MAX_AGE_MS - 1), new: stored(NOW) },
        NOW
    );

    assert.deepEqual(Object.keys(result), ["new"]);
});

test("prune survives absent and malformed storage", () => {
    assert.deepEqual(pruneTransactions(null, NOW), {});
    assert.deepEqual(pruneTransactions({ a: null, b: {} }, NOW), {});
});

test("a mined receipt resolves a restored transaction to success", () => {
    const result = statusFromReceipt(stored(NOW), { status: 1 });

    assert.equal(result.status, "success");
    assert.equal(result.hash, stored(NOW).hash);
});

test("a reverted receipt resolves to error with a message the toast can render", () => {
    const result = statusFromReceipt(stored(NOW), { status: 0 });

    assert.equal(result.status, "error");
    // TransactionNotifications truncates errorMessage unguarded.
    assert.equal(typeof result.errorMessage, "string");
});

test("no receipt means no news, so the transaction stays pending", () => {
    assert.equal(statusFromReceipt(stored(NOW), null), null);
});

// === what survives a reload ===

test("a finished transaction is not kept for the next reload to replay", () => {
    // Every status carrying a hash used to be stored, and restoration replays
    // every stored entry into a toast. A completed purchase therefore raised
    // its "Transaction mined" toast again on every reload for 24 hours.
    const pending = nextStoredTransactions({}, 4, {
        status: "approved",
        name: "Buy NFTs #1",
        hash: `0x${"33".repeat(32)}`,
    }, NOW);
    assert.deepEqual(Object.keys(pending), ["4"]);

    for (const terminal of ["success", "error"]) {
        assert.deepEqual(
            nextStoredTransactions(pending, 4, {
                status: terminal,
                name: "Buy NFTs #1",
                hash: `0x${"33".repeat(32)}`,
            }, NOW),
            {},
            `a ${terminal} transaction has nothing left to re-resolve`
        );
    }
});

test("a restored transaction is watched until it settles", async () => {
    // The reload lost the original tx.wait(). One getTransactionReceipt on a
    // transaction still in the mempool returns null, and nothing ever asked
    // again: the notification stayed "approved" forever even after it mined.
    const seen = [];
    const provider = {
        send: async (method, [hash]) => {
            assert.equal(method, "eth_getTransactionReceipt");
            seen.push(hash.slice(0, 4));
            // Never settles for the first entry, mines on the third read for the second.
            if (hash.startsWith("0xaa")) return new Promise(() => {});
            return seen.length < 4 ? null : rawReceipt(hash);
        },
    };
    const entries = [
        { id: 1, status: "approved", hash: `0x${"aa".repeat(32)}` },
        { id: 2, status: "pending", hash: `0x${"bb".repeat(32)}` },
        { id: 3, status: "success", hash: `0x${"cc".repeat(32)}` },
    ];

    const updates = [];
    restoreUnresolved(
        entries,
        provider,
        (id, status) => updates.push([id, status.status]),
        1
    );
    // The unsettled first entry must not starve the second: the loop used to
    // await each transaction in turn.
    await eventually(() => updates.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(updates, [[2, "success"]]);
    // A single receipt query gives up too early, and a settled one is not re-watched.
    assert.deepEqual(seen, ["0xaa", "0xbb", "0xbb", "0xbb"]);
    assert.ok(RESTORE_WATCH_MS > 0, "the watch is bounded, so a dropped transaction stops polling");
});

test("a sped-up transaction is described by the hash that mined", () => {
    // The mint content function renders its own explorer link from
    // `transaction.hash`, overriding the default one. Handed the superseded
    // original, it sent the user to a hash the chain no longer has.
    const original = { hash: `0x${"11".repeat(32)}`, nonce: 7 };
    const result = classifyTransactionError(
        replaced("repriced", { receipt: { status: 1, blockNumber: 42, logs: [] } }),
        original
    );

    assert.equal(result.transaction.hash, REPLACEMENT);
    assert.equal(result.transaction.nonce, 7, "the rest of the transaction is unchanged");
    assert.equal(original.hash, `0x${"11".repeat(32)}`, "and the original is not mutated");
});

test("an ordinary failure still describes the transaction it was given", () => {
    const original = { hash: `0x${"11".repeat(32)}` };
    const result = classifyTransactionError(
        { code: "UNPREDICTABLE_GAS_LIMIT", message: "reverted" },
        original
    );

    assert.equal(result.transaction, original);
});

// === a transaction that was sent, with no answer about how it ended ===

const SENT = { hash: `0x${"11".repeat(32)}` };
const unanswered = () =>
    Object.assign(new Error("missing response"), { code: "SERVER_ERROR" });

test("a sent transaction whose result cannot be read is not a failure", () => {
    const wait = classifyTransactionError(unanswered(), SENT);
    // What ethers throws when the wallet sent it and looking it up failed.
    const lookup = classifyTransactionError(
        Object.assign(unanswered(), { transactionHash: SENT.hash })
    );

    for (const result of [wait, lookup]) {
        assert.equal(result.status, "approved");
        assert.equal(result.unread, true);
        assert.equal(result.hash, SENT.hash);
        assert.equal(result.errorMessage, undefined);
    }
});

test("a revert, a cancellation and a refusal are still failures", () => {
    const reverted = Object.assign(new Error("transaction failed"), {
        code: "CALL_EXCEPTION",
        transactionHash: SENT.hash,
        receipt: { status: 0 },
    });
    const refused = Object.assign(new Error("User rejected"), { code: 4001 });

    assert.equal(classifyTransactionError(reverted, SENT).status, "error");
    assert.equal(
        classifyTransactionError(replaced("cancelled"), SENT).status,
        "error"
    );
    assert.equal(classifyTransactionError(refused).status, "error");
});

test("an unread transaction is still there after a reload", () => {
    const { status, hash } = classifyTransactionError(unanswered(), SENT);
    const entries = nextStoredTransactions(
        {},
        4,
        { status, hash, unread: true, name: "Mint" },
        NOW
    );

    assert.equal(entries[4].hash, SENT.hash);
    assert.equal(entries[4].unread, true);
});

test("a watch asks again when the RPC does not answer", async () => {
    let asked = 0;
    const provider = {
        send: async (method, [hash]) => {
            asked += 1;
            if (asked < 3) throw unanswered();
            return rawReceipt(hash);
        },
    };
    const updates = [];

    await restoreUnresolved(
        [{ id: 1, status: "approved", hash: SENT.hash }],
        provider,
        (id, status) => updates.push([id, status.status, status.stale]),
        1
    );

    assert.equal(asked, 3);
    // Only the page that sent it can be out of date.
    assert.deepEqual(updates, [[1, "success", undefined]]);
});

test("an error after the receipt arrived is not reported as a failure", () => {
    // Building the success message can throw. The watch then finds the receipt.
    const result = classifyTransactionError(
        new Error("Could not find token ID in transaction receipt."),
        SENT
    );

    assert.equal(result.status, "approved");
    assert.equal(result.unread, true);
});

test("a watch never outlives its bound, even if its timer fires late", async (t) => {
    let now = NOW;
    t.mock.method(Date, "now", () => now);
    let asked = 0;
    const provider = {
        send: async () => {
            asked += 1;
            if (asked === 1) {
                now += 60000;
            } else {
                // Close to the end, and past it before the next read.
                now = NOW + RESTORE_WATCH_MS - 100;
                setTimeout(() => (now += 60000), 0);
            }
            throw unanswered();
        },
    };

    await restoreUnresolved(
        [{ id: 1, status: "approved", hash: SENT.hash }],
        provider,
        () => assert.fail("nothing is known, so nothing is reported"),
        5
    );

    assert.equal(asked, 2);
});

// === waiting for a transaction, after the RPC gave a false head ===

const HEAD = 14_700_000;
const SENDER = ethers.utils.getAddress(`0x${"a1".repeat(20)}`);
const SHOP = ethers.utils.getAddress(`0x${"b2".repeat(20)}`);
const { hexValue } = ethers.utils;
/** What `promise` gives, or `late` after `ms`. No timer is left behind. */
const within = (ms, promise, late) => {
    let timer;
    const limit = new Promise((resolve) => (timer = setTimeout(resolve, ms, late)));
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

/**
 * A chain behind ethers' own providers. `falseHead` gives each of them one head that
 * is 5,000 too high before the transaction is sent.
 */
async function openChain({ falseHead }) {
    const sent = { hash: SENT.hash, nonce: 7, to: SHOP, input: "0xabcdef", value: "0x5" };
    const chain = { head: HEAD, mined: null, status: "0x1", failing: false };
    const calls = [];
    // The blocks that were asked for with their transactions.
    const scanned = [];
    const raw = (tx) => ({
        ...tx,
        from: SENDER.toLowerCase(),
        nonce: hexValue(tx.nonce),
        gas: "0x5208",
        gasPrice: "0x1",
        type: "0x0",
        blockHash: null,
        blockNumber: null,
        transactionIndex: null,
    });
    const isMined = (hash) => chain.mined?.hash === hash;
    const answer = (method, [first] = []) => {
        switch (method) {
            case "eth_chainId":
                return "0xcf";
            case "eth_accounts":
                return [SENDER];
            case "eth_blockNumber":
                return hexValue(chain.head);
            case "eth_estimateGas":
                return "0x5208";
            case "eth_sendTransaction":
                return sent.hash;
            case "eth_getTransactionByHash":
                return first === sent.hash
                    ? { ...raw(sent), blockNumber: isMined(first) ? hexValue(chain.at) : null }
                    : null;
            case "eth_getTransactionCount":
                return hexValue(chain.mined ? 8 : 7);
            case "eth_getTransactionReceipt":
                return isMined(first)
                    ? rawReceipt(first, { status: chain.status, blockNumber: hexValue(chain.at) })
                    : null;
            case "eth_getBlockByNumber": {
                const number = Number(first);
                if (number > chain.head) return null;
                return {
                    number: first,
                    hash: `0x${"cd".repeat(32)}`,
                    parentHash: `0x${"ce".repeat(32)}`,
                    // One block a second.
                    timestamp: hexValue(0x65000000 + number - HEAD),
                    nonce: "0x0000000000000000",
                    difficulty: "0x0",
                    gasLimit: "0x1c9c380",
                    gasUsed: "0x0",
                    miner: ethers.constants.AddressZero,
                    extraData: "0x",
                    transactions:
                        chain.mined && number === chain.at ? [raw(chain.mined)] : [],
                };
            }
            default:
                throw new Error(`unexpected ${method}`);
        }
    };
    const reader = new ethers.providers.StaticJsonRpcProvider("http://127.0.0.1:0", 207);
    reader.send = async (method, params) => {
        calls.push(method);
        if (chain.failing) throw unanswered();
        const result = answer(method, params);
        if (method === "eth_getBlockByNumber" && params[1]) {
            scanned.push(Number(params[0]));
        }
        return chain.instead ? chain.instead(method, params, result) : result;
    };
    // What the wallet answers while it is on another chain. The account has sent more
    // there, and `chain.foreign` is a transaction with the same nonce in each block.
    const elsewhere = (method, [first] = []) => {
        switch (method) {
            case "eth_chainId":
                return "0x38";
            case "eth_getTransactionCount":
                return hexValue(99);
            case "eth_getTransactionByHash":
                return null;
            case "eth_getTransactionReceipt":
                return first === chain.foreign?.hash
                    ? rawReceipt(first, { status: "0x1", blockNumber: hexValue(chain.head) })
                    : null;
            case "eth_getBlockByNumber":
                return {
                    ...answer(method, [first]),
                    transactions: chain.foreign ? [raw({ ...sent, ...chain.foreign })] : [],
                };
            default:
                return answer(method, [first]);
        }
    };
    const wallet = new ethers.providers.Web3Provider({
        request: async ({ method, params }) => {
            chain.onRequest?.(method, params);
            if (chain.elsewhere) {
                const result = elsewhere(method, params);
                // Not at once: ethers keeps the network it read until the next tick.
                await new Promise((resolve) => setTimeout(resolve, 2));
                return result;
            }
            return chain.wallet && method === (chain.walletMethod ?? "eth_getTransactionReceipt")
                ? chain.wallet(() => answer(method, params))
                : answer(method, params);
        },
    });
    wallet.pollingInterval = 20;

    chain.head = HEAD + (falseHead ? 5000 : 0);
    await Promise.all([wallet.getBlockNumber(), reader.getBlockNumber()]);
    chain.head = HEAD;
    calls.length = 0;
    // ethers looks for a replacement in the blocks after it was mined, too.
    const growing = setInterval(() => (chain.head += 1), 100);
    const request = { to: SHOP, data: "0xabcdef", value: 5 };
    const send = () => wallet.getSigner().sendTransaction(request);
    const sendForHash = () => wallet.getSigner().sendUncheckedTransaction(request);
    /** Mine `tx`, the one that was sent or what takes its place, in a new block. */
    const mine = (tx = {}, status = "0x1") => {
        chain.mined = { ...sent, ...tx };
        chain.status = status;
        chain.head += 1;
        chain.at = chain.head;
    };
    // Ends every wait that is left, and ethers' polling, which goes on for good after
    // a false head. The process would not exit otherwise.
    const close = () => {
        clearInterval(growing);
        chain.instead = null;
        chain.failing = false;
        chain.elsewhere = false;
        chain.onRequest = null;
        mine();
        wallet.removeAllListeners();
        wallet.polling = false;
        Object.defineProperty(wallet, "polling", { get: () => false, set() {} });
    };
    return { chain, calls, scanned, reader, wallet, send, sendForHash, mine, close };
}

/** The app checks for itself every ten seconds, and looks up every two. Not here. */
const hurryChecks = (t) => {
    const { setTimeout: later } = globalThis;
    t.mock.method(globalThis, "setTimeout", (run, ms, ...args) =>
        later(run, ms === 10000 || ms === 2000 ? 50 : ms, ...args)
    );
};

const cancelled = { hash: REPLACEMENT, to: SENDER, input: "0x", value: "0x0" };
const ENDINGS = [
    ["mined", {}, "0x1", undefined, undefined, "success"],
    ["reverted", {}, "0x0", "CALL_EXCEPTION", "transaction failed", "error"],
    ["sped up", { hash: REPLACEMENT }, "0x1", "TRANSACTION_REPLACED", "repriced", "success"],
    [
        "sped up and reverted",
        { hash: REPLACEMENT },
        "0x0",
        "TRANSACTION_REPLACED",
        "repriced",
        "error",
    ],
    ["cancelled", cancelled, "0x1", "TRANSACTION_REPLACED", "cancelled", "error"],
    [
        "replaced",
        { hash: REPLACEMENT, input: "0x1234" },
        "0x1",
        "TRANSACTION_REPLACED",
        "replaced",
        "error",
    ],
];

for (const [ending, tx, minedStatus, code, reason, status] of ENDINGS) {
    // With a normal head ethers' own `wait` decides: the second check gets no answer.
    for (const falseHead of [false, true]) {
        test(`a transaction that is ${ending} ends the same ${
            falseHead ? "after a false head" : "with a normal head"
        }`, async () => {
            const { chain, reader, send, mine, close } = await openChain({ falseHead });
            try {
                const transaction = await send();
                chain.failing = !falseHead;
                const waiting = waitForResult(
                    transaction,
                    reader,
                    falseHead ? 20 : 500
                ).then(
                    (receipt) => ({ receipt }),
                    (error) => ({ error })
                );
                await new Promise((resolve) => setTimeout(resolve, 100));
                mine(tx, minedStatus);
                const { receipt, error } = await within(5000, waiting, {
                    error: new Error("still waiting"),
                });

                assert.notEqual(error?.message, "still waiting");
                assert.equal(error?.code, code);
                assert.equal(error?.reason, reason);
                const result = error
                    ? classifyTransactionError(error, transaction)
                    : { status: "success", hash: receipt.transactionHash, receipt };
                assert.equal(result.status, status);
                if (code !== "CALL_EXCEPTION") {
                    assert.equal(result.hash, tx.hash ?? SENT.hash);
                }
                const mined = receipt ?? error.receipt;
                assert.equal(mined.status, Number(minedStatus));
                assert.equal(mined.blockNumber, chain.at);
                if (code === "TRANSACTION_REPLACED") {
                    assert.equal(error.cancelled, reason !== "repriced");
                }
            } finally {
                close();
            }
        });
    }
}

test("a transaction restored after a false head is resolved", async () => {
    const { reader, mine, close } = await openChain({ falseHead: true });
    const updates = [];
    const watching = restoreUnresolved(
        [{ id: 1, status: "approved", hash: SENT.hash }],
        reader,
        (id, { status }) => updates.push([id, status]),
        20
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(updates, []);
    mine();
    await within(5000, watching);
    close();
    assert.deepEqual(updates, [[1, "success"]]);
});

test("an RPC that does not answer never ends the wait", async () => {
    const { chain, calls, reader, send, mine, close } = await openChain({
        falseHead: true,
    });
    try {
        const transaction = await send();
        chain.failing = true;
        let ended = false;
        const waiting = waitForResult(transaction, reader, 20).finally(() => (ended = true));
        await eventually(() => calls.length > 8);
        assert.equal(ended, false);
        mine();
        chain.failing = false;
        assert.equal((await waiting).transactionHash, SENT.hash);
    } finally {
        close();
    }
});

test("each check of a pending transaction costs two calls, and none follows ethers' answer", async () => {
    const { chain, calls, reader, send, mine, close } = await openChain({
        falseHead: false,
    });
    try {
        const transaction = await send();
        const waiting = waitForResult(transaction, reader, 20);
        await eventually(() => calls.length >= 8);
        assert.deepEqual(calls.slice(0, 8), [
            ...Array(4)
                .fill(["eth_getTransactionReceipt", "eth_getTransactionCount"])
                .flat(),
        ]);
        // Only the wallet's node says that it was mined.
        chain.failing = true;
        mine();
        await waiting;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const after = calls.length;
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(calls.length, after);
    } finally {
        close();
    }
});

/** Waits for a transaction after a false head, and says how that ended. */
async function endOf(chain, before = () => {}, after = () => {}, ms = 5000) {
    try {
        const transaction = await chain.send();
        await before();
        const waiting = waitForResult(transaction, chain.reader, 20).then(
            () => "mined",
            (error) => error.reason
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        await after();
        return await within(ms, waiting, "still waiting");
    } finally {
        chain.close();
    }
}
const spedUp = { hash: REPLACEMENT };

test("a replacement is found however long the RPC was away", async (t) => {
    const chain = await openChain({ falseHead: true });
    let away = 0;
    const { now } = Date;
    t.mock.method(Date, "now", () => now() + away);
    const ending = await endOf(
        chain,
        () => (chain.chain.failing = true),
        () => {
            chain.mine(spedUp);
            chain.chain.head += 300;
            away = 300 * 1000;
            chain.chain.failing = false;
        }
    );
    assert.equal(ending, "repriced");
});

test("a replacement is found after the computer's clock was set back", async (t) => {
    const chain = await openChain({ falseHead: true });
    let back = 0;
    const { now } = Date;
    t.mock.method(Date, "now", () => now() - back);
    const ending = await endOf(chain, undefined, () => {
        chain.mine(spedUp);
        chain.chain.head += 5;
        back = 600 * 1000;
    });
    assert.equal(ending, "repriced");
});

test("a replacement that was mined just before the wait is found", async () => {
    const chain = await openChain({ falseHead: true });
    const ending = await endOf(chain, () => {
        chain.mine(spedUp);
        chain.chain.head += 40;
    });
    assert.equal(ending, "repriced");
});

test("a transaction is not taken for its own replacement", async () => {
    // Its block and its nonce are there before its receipt, which comes between
    // two reads of the same check.
    const chain = await openChain({ falseHead: true });
    const ending = await endOf(chain, undefined, () => {
        chain.mine();
        let hidden = 1;
        chain.chain.instead = (method, params, result) =>
            method === "eth_getTransactionReceipt" && hidden-- > 0 ? null : result;
    });
    assert.equal(ending, "mined");
});

test("a replacement is found by a node without the newest block", async () => {
    const chain = await openChain({ falseHead: true });
    const ending = await endOf(chain, undefined, () => {
        chain.mine(spedUp);
        chain.chain.head += 3;
        chain.chain.instead = (method, [number], result) =>
            method === "eth_getBlockByNumber" && Number(number) >= chain.chain.head
                ? null
                : result;
    });
    assert.equal(ending, "repriced");
});

test("a new block that changed is read again", async () => {
    const chain = await openChain({ falseHead: true });
    const ending = await endOf(chain, undefined, () => {
        chain.mine(spedUp);
        let empty = 1;
        chain.chain.instead = (method, [number, full], result) =>
            full && Number(number) === chain.chain.at && empty-- > 0
                ? { ...result, transactions: [] }
                : result;
    });
    assert.equal(ending, "repriced");
});

for (const [what, instead] of [
    ["a minute before the wait", (result) => ({ ...result, transactions: [] })],
    ["at the oldest block the node has", () => null],
]) {
    test(`a search that finds nothing stops ${what}`, async () => {
        const chain = await openChain({ falseHead: true });
        const { scanned } = chain;
        const oldest = HEAD - 70;
        const ending = await endOf(chain, undefined, () => {
            chain.mine(spedUp);
            chain.chain.instead = (method, [, full], result) =>
                method === "eth_getBlockByNumber" && full ? instead(result) : result;
        }, 1000);
        assert.equal(ending, "still waiting");
        assert.ok(scanned.length > 0);
        assert.ok(Math.min(...scanned) > oldest, `${Math.min(...scanned)}`);
        // An old block that was read is not read again.
        const old = HEAD - 30;
        assert.ok(scanned.filter((number) => number === old).length <= 1);
    });
}

test("a search stops once ethers has answered", async () => {
    const { chain, scanned, reader, send, mine, close } = await openChain({
        falseHead: false,
    });
    try {
        const waiting = waitForResult(await send(), reader, 20);
        chain.instead = async (method, [, full], result) => {
            if (method === "eth_getTransactionReceipt") return null;
            if (!full) return result;
            await new Promise((resolve) => setTimeout(resolve, 40));
            return { ...result, transactions: [] };
        };
        chain.wallet = () => null;
        mine();
        await eventually(() => scanned.length > 0);
        chain.wallet = null;
        await waiting;
        const read = scanned.length;
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.ok(scanned.length <= read + 1, `${scanned.length - read} more`);
    } finally {
        close();
    }
});

for (const [ending, tx, status, hash] of [
    ["mined", {}, "0x1", SENT.hash],
    ["sped up", spedUp, "0x1", REPLACEMENT],
    ["sped up and reverted", spedUp, "0x0", null],
    ["cancelled", cancelled, "0x1", null],
]) {
    test(`waiting for success gives ${hash ? "the mined hash" : "an error"}: ${ending}`, async (t) => {
        hurryChecks(t);
        const { wallet, sendForHash, mine, close } = await openChain({ falseHead: true });
        try {
            const sent = await sendForHash();
            const waiting = waitForSuccess(sent, wallet);
            // Mined once the RPC has shown the transaction as pending.
            await new Promise((resolve) => setTimeout(resolve, 100));
            mine(tx, status);
            if (hash) assert.equal(await waiting, hash);
            else await assert.rejects(waiting, { code: "TRANSACTION_REPLACED" });
        } finally {
            close();
        }
    });
}

for (const [what, method, bad] of [
    ["does not find the transaction", "eth_getTransactionByHash", () => null],
    ["cannot look the transaction up", "eth_getTransactionByHash", unanswered],
    ["cannot read the receipt", "eth_getTransactionReceipt", unanswered],
]) {
    for (const [ending, tx, hash] of [
        ["mined", {}, SENT.hash],
        ["cancelled", cancelled, null],
    ]) {
        test(`success is waited for when the RPC first ${what}: ${ending}`, async (t) => {
            hurryChecks(t);
            const { chain, wallet, sendForHash, mine, close } = await openChain({
                falseHead: false,
            });
            try {
                let reads = 0;
                chain.walletMethod = method;
                chain.wallet = (real) => {
                    reads += 1;
                    if (reads > 3) return real();
                    const answer = bad();
                    if (answer) throw answer;
                    return answer;
                };
                const sent = [];
                const waiting = waitForSuccess(sendForHash(), wallet, (hash) =>
                    sent.push([hash, reads])
                );
                waiting.catch(() => {});
                await eventually(() => reads > 3);
                await new Promise((resolve) => setTimeout(resolve, 50));
                mine(tx);
                if (hash) assert.equal(await waiting, hash);
                else await assert.rejects(waiting, { code: "TRANSACTION_REPLACED" });
                // Known before anything was read.
                assert.deepEqual(sent, [[SENT.hash, 0]]);
            } finally {
                close();
            }
        });
    }
}

const FOREIGN = `0x${"f0".repeat(32)}`;

for (const falseHead of [false, true]) {
    test(`a wallet on another network says nothing about the transaction${
        falseHead ? ", also after a false head" : ""
    }`, async (t) => {
        hurryChecks(t);
        const { chain, wallet, sendForHash, mine, close } = await openChain({ falseHead });
        try {
            let ended = false;
            const waiting = waitForSuccess(sendForHash(), wallet).finally(() => (ended = true));
            // ethers and the app have both begun to look.
            await new Promise((resolve) => setTimeout(resolve, 200));
            let counts = 0;
            chain.foreign = { hash: FOREIGN, input: "0x1234" };
            chain.elsewhere = true;
            chain.onRequest = (method) => (counts += method === "eth_getTransactionCount");
            await eventually(() => counts > 3);
            assert.equal(ended, false);
            // It is mined on its own network, which the wallet can't see from there.
            mine();
            await new Promise((resolve) => setTimeout(resolve, 200));
            assert.equal(ended, false);
            chain.elsewhere = false;
            assert.equal(await within(5000, waiting, "still waiting"), SENT.hash);
        } finally {
            close();
        }
    });
}

for (const [what, foreign] of [
    ["is not taken for the replacement", { hash: FOREIGN, input: "0x1234" }],
    ["does not hide the replacement", null],
]) {
    test(`a block of another network, read during the search, ${what}`, async (t) => {
        hurryChecks(t);
        const { chain, wallet, sendForHash, mine, close } = await openChain({
            falseHead: true,
        });
        try {
            const waiting = waitForSuccess(sendForHash(), wallet).catch((e) => e);
            await new Promise((resolve) => setTimeout(resolve, 200));
            chain.foreign = foreign;
            let lowest = Infinity;
            // The wallet is switched as the search asks for its first block.
            chain.onRequest = (method, params) => {
                if (method === "eth_getBlockByNumber" && params[1]) {
                    lowest = Math.min(lowest, Number(params[0]));
                    chain.elsewhere = true;
                }
            };
            mine({ hash: REPLACEMENT });
            // Old enough for the search to remember its block.
            chain.head += 30;
            // Without the check the search would go on, past the replacement's block.
            await new Promise((resolve) => setTimeout(resolve, foreign ? 300 : 1500));
            chain.onRequest = null;
            chain.elsewhere = false;
            assert.equal(await within(5000, waiting, "still waiting"), REPLACEMENT);
        } finally {
            close();
        }
    });
}

test("a replacement on another network is not reported after switching back", async (t) => {
    hurryChecks(t);
    const { chain, wallet, sendForHash, mine, close } = await openChain({
        falseHead: true,
    });
    try {
        const waiting = waitForSuccess(sendForHash(), wallet).catch((e) => e);
        await new Promise((resolve) => setTimeout(resolve, 200));
        chain.foreign = { hash: FOREIGN };
        let looked = false;
        chain.onRequest = (method, params) => {
            if (looked) return;
            if (method === "eth_getBlockByNumber" && params[1]) chain.elsewhere = true;
            if (method === "eth_getTransactionReceipt" && params[0] === FOREIGN) {
                looked = true;
                // The other network still answers this one.
                setTimeout(() => (chain.elsewhere = false), 0);
            }
        };
        mine({ hash: REPLACEMENT });
        await new Promise((resolve) => setTimeout(resolve, 400));
        chain.onRequest = null;
        chain.elsewhere = false;
        assert.equal(await within(5000, waiting, "still waiting"), REPLACEMENT);
    } finally {
        close();
    }
});

test("waiting for success ends at once when nothing was sent", async () => {
    const refused = Object.assign(new Error("User rejected"), { code: 4001 });
    await assert.rejects(
        waitForSuccess(Promise.reject(refused), {}, () => assert.fail("nothing was sent")),
        refused
    );
});

test("a page learns that its mint was mined, and which token, after a false head", async (t) => {
    const { reader, send, mine, close } = await openChain({ falseHead: true });
    hurryChecks(t);
    t.mock.method(defaultReadProvider, "send", async (method, params) => {
        const result = await reader.send(method, params);
        if (method !== "eth_getTransactionReceipt" || !result) return result;
        return {
            ...chainReceipt({ transferSingle: { nft: "text", id: 7 } }),
            transactionHash: params[0],
            logs: chainReceipt({ transferSingle: { nft: "text", id: 7 } }).logs.map((log) => ({
                ...log,
                transactionHash: params[0],
            })),
        };
    });
    let handleTransaction;
    renderToString(
        createElement(
            RecoilRoot,
            null,
            createElement(() => {
                handleTransaction = useTransactionHelper();
                return null;
            })
        )
    );
    const seen = [];
    try {
        const handling = handleTransaction(send, "Mint", (status, transaction, ok, receipt) => {
            seen.push([status, ok, receipt?.events[0].args.id.toString()]);
        });
        await eventually(() => seen.length === 2);
        await new Promise((resolve) => setTimeout(resolve, 100));
        mine();
        const result = await within(5000, handling, "still waiting");

        assert.equal(result.success, true);
        assert.deepEqual(seen, [
            ["pending", undefined, undefined],
            ["approved", undefined, undefined],
            ["success", true, "7"],
        ]);
    } finally {
        close();
    }
});
