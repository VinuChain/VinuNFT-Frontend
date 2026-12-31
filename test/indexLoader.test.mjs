import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import { ethers } from "ethers";
import { fakeIndexedDb } from "./helpers/fakeIndexedDb.mjs";

const {
    INDEX_BUSY,
    loadIndex,
    listingRowsFromIndex,
    profileFromIndex,
    _resetIndex,
} = await import("../src/common/indexLoader.js");
const {
    _resetLogCache,
    queryFilterChunked,
    readHead,
    scanContracts,
    SCAN_CONCURRENCY,
} = await import(
    "../src/common/eventScan.js"
);
const { deserialize, emptyState, ingest, serialize } = await import(
    "../src/common/indexer.js"
);
const { readStoredIndex, rejectStored } = await import(
    "../src/common/indexCache.js"
);
const { scanToHead } = await import("../src/common/history.js");
const { paceProvider } = await import("../src/common/rpcPacer.js");

const fixture = JSON.parse(
    fs.readFileSync(new URL("./fixtures-chain207-logs.json", import.meta.url))
);
const abi = (name) =>
    JSON.parse(
        fs.readFileSync(new URL(`../src/abis/${name}.json`, import.meta.url))
    ).abi;

const TEXT = fixture.contracts.text.address;
const MARKETPLACE = fixture.contracts.marketplace.address;
const ALICE = "0x12BD0b15D5010De455DCe7944265Fe1D35a84023";
const BOB = "0x90e839B02e0285bf3dC52FaeB96a967352e4f2f4";
const WVC = "0xEd8c5530a0A086a12f57275728128a60DFf04230";
const HEAD = fixture.capturedAtBlock;
// An ERC-20 outside config.tokens and an NFT collection outside config, both
// reachable: listToken constrains neither the payment token nor the collection.
const UNKNOWN_TOKEN = ethers.utils.getAddress(`0x${"de".repeat(20)}`);
const UNKNOWN_COLLECTION = ethers.utils.getAddress(`0x${"ab".repeat(20)}`);

const textIface = new ethers.utils.Interface(abi("TextNFT"));
const marketplaceIface = new ethers.utils.Interface(abi("Marketplace"));
const erc20Iface = new ethers.utils.Interface([
    "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

const ALL_LOGS = Object.values(fixture.logs).flat();

// One request covers all three contracts, in ranges of 100,001 blocks from the
// earliest of their first blocks.
const FIRST_BLOCK = 2232056;
const RANGES = Math.ceil((HEAD - FIRST_BLOCK + 1) / 100001);

/**
 * Node counts timers in whole milliseconds, so one can fire a millisecond or
 * two early on the finer clock these tests read. A few ms allow for that.
 */
const TIMER_EARLY_MS = 5;

/** A 429 as a browser reports it: no CORS header, so no response at all. */
const maskedThrottle = () =>
    Object.assign(
        new Error(
            'missing response (requestBody="{\\"method\\":\\"eth_getLogs\\"}", url="https://rpc.vinuchain.org", code=SERVER_ERROR)'
        ),
        { code: "SERVER_ERROR", serverError: new TypeError("Failed to fetch") }
    );

/** Only what ethers and the scan need from a provider, plus counters. */
function fakeProvider({
    logs = ALL_LOGS,
    head = HEAD,
    // (fromBlock, attempt) => an error to throw, or nothing to answer.
    failLogs = () => null,
    failReceipts = false,
    textUri = "data:text/markdown,# hi",
    // 500 bps at every block unless a test stages a rate change. The live
    // receipts prove 500: sale 1 paid 0.05 of a 1.0 WVC total.
    feeBpsAt = () => 500,
} = {}) {
    const counts = { getLogs: 0, call: 0, receipt: 0 };
    const calls = [];
    const attempts = new Map();
    const formatter = new ethers.providers.Formatter();
    const provider = {
        counts,
        calls,
        head,
        // Mutable like `head`: a reorg test stages different content for the
        // same token id across two loads.
        textUri,
        _isProvider: true,
        getNetwork: async () => ({ chainId: 207, name: "vinu" }),
        resolveName: async (name) => name,
        getBlockNumber: async () => provider.head,
        formatter,
        failLogs,
        // When each log request arrived, and for which block it started.
        logRequests: [],
        async getLogs({ address, fromBlock, toBlock }) {
            counts.getLogs += 1;
            const attempt = (attempts.get(fromBlock) ?? 0) + 1;
            attempts.set(fromBlock, attempt);
            provider.logRequests.push({ fromBlock, at: performance.now() });
            const error = provider.failLogs(fromBlock, attempt);
            if (error) {
                throw error;
            }
            const wanted = [address].flat().map((a) => a.toLowerCase());
            return logs.filter(
                (log) =>
                    wanted.includes(log.address.toLowerCase()) &&
                    log.blockNumber >= fromBlock &&
                    log.blockNumber <= toBlock
            );
        },
        async send(method, params) {
            if (method === "eth_getTransactionReceipt") {
                return provider.receipt(params[0]);
            }
            if (method === "eth_blockNumber") {
                return ethers.utils.hexValue(await provider.getBlockNumber());
            }
            assert.equal(method, "eth_getLogs");
            const [{ address, fromBlock, toBlock }] = params;
            assert.deepEqual(
                address,
                ["marketplace", "text", "image"].map((name) =>
                    fixture.contracts[name].address.toLowerCase()
                )
            );
            return provider.getLogs({
                address,
                fromBlock: Number(fromBlock),
                toBlock: Number(toBlock),
            });
        },
        // Dispatches on selector AND block tag: a stub that ignores the block
        // cannot tell a per-sale historical read from the current rate, which
        // is the whole point of the settlement resolution below.
        async call({ to, data }, blockTag) {
            counts.call += 1;
            const target = String(to).toLowerCase();
            if (target === MARKETPLACE.toLowerCase()) {
                calls.push({ fn: "platformFeePercentage", blockTag });
                return marketplaceIface.encodeFunctionResult(
                    "platformFeePercentage",
                    [feeBpsAt(blockTag)]
                );
            }
            const fragment = textIface.getFunction(data.slice(0, 10));
            const args = textIface.decodeFunctionData(fragment, data);
            calls.push({ fn: fragment.name, blockTag, args });
            if (fragment.name === "authorOf") {
                return textIface.encodeFunctionResult("authorOf", [ALICE]);
            }
            if (fragment.name === "textURI") {
                return textIface.encodeFunctionResult("textURI", [
                    provider.textUri,
                ]);
            }
            if (fragment.name === "royaltyInfo") {
                const base = ethers.BigNumber.from(args[1]);
                return textIface.encodeFunctionResult("royaltyInfo", [
                    ALICE,
                    base.mul(1000).div(10000),
                ]);
            }
            throw new Error(`unstubbed call ${fragment.name}`);
        },
        async receipt(hash) {
            counts.receipt += 1;
            if (failReceipts) {
                throw new Error("receipt unavailable");
            }
            return {
                status: 1,
                transactionHash: hash,
                logs: (fixture.purchaseReceiptLegs[hash] ?? []).map((leg) =>
                    rawLog(
                        erc20Iface,
                        leg.token,
                        "Transfer",
                        [leg.from, leg.to, leg.value],
                        0
                    )
                ),
            };
        },
    };
    return provider;
}

function reset() {
    _resetIndex();
    _resetLogCache();
}

function rawLog(iface, address, name, values, blockNumber, logIndex = 0) {
    const { data, topics } = iface.encodeEventLog(iface.getEvent(name), values);
    return {
        address: address.toLowerCase(),
        topics,
        data,
        blockNumber,
        transactionIndex: 0,
        logIndex,
        transactionHash: `0x${String(blockNumber).padStart(64, "0")}`,
        removed: false,
    };
}

// ---------------------------------------------------------------------------
// The seam: chain -> fold -> derived state
// ---------------------------------------------------------------------------

test("the loader folds the whole deployed history and reports the block it reached", async () => {
    reset();
    const provider = fakeProvider();
    const { state, headBlock } = await loadIndex(provider);

    assert.equal(headBlock, HEAD);
    assert.equal(state.lastIndexedBlock, HEAD);
    // Every log the three contracts have ever emitted (11 + 4 + 2), minus the
    // two that carry no indexed state: OwnershipTransferred and URI.
    assert.equal(Object.keys(state.events).length, 15);
    assert.equal(
        state.listings["text:1:1"].amount,
        fixture.liveReads["listings(text,1,1)"].amount
    );
});

test("cold and warm scan cost: one request per range for all three contracts, then only the tail", async () => {
    reset();
    const provider = fakeProvider();

    await loadIndex(provider);
    const cold = provider.counts.getLogs;
    const coldCalls = provider.counts.call;

    assert.equal(RANGES, 125);
    assert.equal(cold, RANGES);
    // Measured, not remembered: 3 authorOf (one per token ever sighted), 2
    // platformFeePercentage and 2 royaltyInfo (one pair per sale, at that
    // sale's block), 1 textURI (one per listed text token). Plus 2 receipts,
    // counted separately below.
    assert.equal(coldCalls, 8);
    assert.equal(provider.counts.receipt, 2);

    // A revisit with the head advanced re-reads only the reorg rescan window.
    provider.head = HEAD + 50;
    await loadIndex(provider);
    const warm = provider.counts.getLogs - cold;
    assert.equal(warm, 1, "a warm load must not repeat the full pass");
    assert.equal(
        provider.counts.call - coldCalls,
        0,
        "creators already resolved must not be re-read"
    );
});

test("concurrent consumers share one pass", async () => {
    reset();
    const provider = fakeProvider();
    await Promise.all([loadIndex(provider), loadIndex(provider)]);
    assert.equal(provider.counts.getLogs, RANGES);
});

test("the combined scan folds to the same state as one scan per contract", async () => {
    reset();
    const provider = fakeProvider();
    const targets = ["marketplace", "text", "image"].map((name) => ({
        contract: new ethers.Contract(
            fixture.contracts[name].address,
            { marketplace: marketplaceIface, text: textIface }[name] ??
                new ethers.utils.Interface(abi("ImageNFT")),
            provider
        ),
        fromBlock: fixture.contracts[name].firstBlock,
    }));
    const fold = (scans) =>
        targets.reduce(
            (state, { contract, fromBlock }, i) =>
                ingest(state, scans[i], {
                    address: contract.address,
                    fromBlock,
                    toBlock: HEAD,
                }),
            emptyState()
        );

    const separate = [];
    for (const { contract, fromBlock } of targets) {
        separate.push(await queryFilterChunked(contract, {}, fromBlock, HEAD));
    }
    _resetLogCache();
    const combined = await scanContracts(targets, HEAD);

    assert.deepEqual(
        combined.map((events) => events.length),
        separate.map((events) => events.length)
    );
    assert.equal(combined.flat().length, 17);
    assert.deepEqual(serialize(fold(combined)), serialize(fold(separate)));
});

test("a combined scan stops if the wallet has moved to another chain", async () => {
    reset();
    const provider = fakeProvider();
    provider.getNetwork = async () => {
        throw new Error("underlying network changed");
    };
    const targets = ["marketplace", "text", "image"].map((name) => ({
        contract: new ethers.Contract(
            fixture.contracts[name].address,
            textIface,
            provider
        ),
        fromBlock: fixture.contracts[name].firstBlock,
    }));
    await assert.rejects(scanContracts(targets, HEAD), /network changed/);
    assert.equal(provider.counts.getLogs, 0);
});

test("a combined scan neither drops nor repeats what some contracts already have cached", async () => {
    const provider = fakeProvider();
    const targets = [
        ["marketplace", marketplaceIface],
        ["text", textIface],
        ["image", new ethers.utils.Interface(abi("ImageNFT"))],
    ].map(([name, iface]) => ({
        contract: new ethers.Contract(
            fixture.contracts[name].address,
            iface,
            provider
        ),
        fromBlock: fixture.contracts[name].firstBlock,
    }));
    const ids = (events) =>
        events.map((e) => `${e.blockNumber}:${e.logIndex}:${e.event}`);

    reset();
    const cold = (await scanContracts(targets, HEAD)).map(ids);
    assert.equal(cold.flat().length, 17);

    // Each contract's cache ends at a block of its own, or it has none. The
    // heights fall between logs, so a cached log can be on either side of where
    // the shared scan starts.
    const blocks = ALL_LOGS.map((log) => log.blockNumber).sort((a, b) => a - b);
    const heights = [null, blocks[4] + 200, blocks[12] + 200, HEAD];
    for (const marketplace of heights) {
        for (const text of heights) {
            for (const image of heights) {
                reset();
                const cached = [marketplace, text, image];
                for (const [i, { contract, fromBlock }] of targets.entries()) {
                    if (cached[i] !== null) {
                        await queryFilterChunked(contract, {}, fromBlock, cached[i]);
                    }
                }
                assert.deepEqual(
                    (await scanContracts(targets, HEAD)).map(ids),
                    cold,
                    `cached up to ${cached}`
                );
            }
        }
    }
});

test("history after the index reuses its scan", async () => {
    reset();
    const provider = fakeProvider();
    const text = new ethers.Contract(TEXT, textIface, provider);
    const history = () =>
        queryFilterChunked(text, {}, fixture.contracts.text.firstBlock, HEAD);
    await loadIndex(provider);
    const afterIndex = provider.counts.getLogs;
    assert.equal((await history()).length, fixture.logs.text.length);
    assert.equal(provider.counts.getLogs, afterIndex);
});

test("a 429 on the first attempt of every range costs exactly one more attempt each", async () => {
    reset();
    const provider = fakeProvider({
        failLogs: (_, attempt) => (attempt === 1 ? maskedThrottle() : null),
    });
    const { state } = await loadIndex(provider);
    assert.equal(provider.counts.getLogs, 2 * RANGES);
    assert.equal(state.lastIndexedBlock, HEAD);

    const [first, second] = provider.logRequests
        .filter(({ fromBlock }) => fromBlock === FIRST_BLOCK)
        .map(({ at }) => at);
    assert.ok(
        second - first >= 300 - TIMER_EARLY_MS,
        `retried after ${second - first} ms`
    );
});

test("a range that fails three times fails the load, keeps the old index and stops the scan", async (t) => {
    t.mock.method(console, "error", () => {});
    reset();
    const provider = fakeProvider();
    const before = await loadIndex(provider);
    const listed = Object.keys(before.state.listings).length;

    // From here the cached tail is stale and the RPC refuses one range of many.
    provider.head = HEAD + 40 * 100001;
    const refused = HEAD + 1 - 128 + 2 * 100001;
    provider.failLogs = (fromBlock) =>
        fromBlock === refused ? maskedThrottle() : null;

    await assert.rejects(() => loadIndex(provider), { message: INDEX_BUSY });
    const asked = provider.logRequests.filter((r) => r.fromBlock === refused);
    assert.equal(asked.length, 3);
    const [a, b, c] = asked.map(({ at }) => at);
    assert.ok(
        b - a >= 300 - TIMER_EARLY_MS && c - b >= 600 - TIMER_EARLY_MS,
        `pauses ${b - a} and ${c - b} ms`
    );

    // Nothing more is sent once the load has rejected.
    const sent = provider.counts.getLogs;
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(provider.counts.getLogs, sent);

    // Running the load again, as Refresh does, works. It starts from the index
    // the failure left alone: the creators and fee splits read for that one are
    // still known, so none is read again.
    provider.failLogs = () => null;
    const calls = provider.counts.call;
    const { state } = await loadIndex(provider);
    assert.equal(state.lastIndexedBlock, HEAD + 40 * 100001);
    assert.equal(Object.keys(state.listings).length, listed);
    assert.equal(provider.counts.call, calls);
});

test("a failed range stops the ranges after it", async (t) => {
    t.mock.method(console, "error", () => {});
    reset();
    // Not a transport failure, so it is final at once.
    const provider = fakeProvider({
        failLogs: (fromBlock) =>
            fromBlock === FIRST_BLOCK ? new Error("too wide blocks range") : null,
    });
    await assert.rejects(() => loadIndex(provider), /too wide blocks range/);
    assert.ok(
        provider.counts.getLogs <= 8,
        `${provider.counts.getLogs} of ${RANGES} ranges were still sent`
    );
});

test("the head block read is retried like a range", async () => {
    reset();
    const provider = fakeProvider();
    let reads = 0;
    provider.getBlockNumber = async () => {
        reads += 1;
        if (reads < 3) {
            throw maskedThrottle();
        }
        return HEAD;
    };
    const { headBlock } = await loadIndex(provider);
    assert.equal(headBlock, HEAD);
    // And once more before the last range.
    assert.equal(reads, 4);
});

test("a load the RPC would not answer says so in plain words", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    reset();
    const raw = maskedThrottle();
    const provider = fakeProvider({ failLogs: () => raw });
    const error = await loadIndex(provider).then(
        () => assert.fail("the load must reject"),
        (e) => e
    );
    assert.equal(
        error.message,
        "VinuChain's public RPC is busy, so the index could not load. Nothing is lost on chain. Try Refresh in a minute."
    );
    assert.doesNotMatch(error.message, /[{}]|requestBody|eth_|https?:/);
    assert.equal(logged.mock.calls[0].arguments[0], raw);
});

// ---------------------------------------------------------------------------
// Listing rows
// ---------------------------------------------------------------------------

test("listing rows reproduce the live chain state, with the balance folded not read", async () => {
    reset();
    const provider = fakeProvider();
    const { state, formats } = await loadIndex(provider);
    const callsBefore = provider.counts.call;

    const { rows, unrecognisedPaymentToken, unknownCollection } =
        listingRowsFromIndex(state, formats);

    assert.equal(unrecognisedPaymentToken, 0);
    assert.equal(unknownCollection, 0);
    assert.deepEqual(rows, [
        {
            nftType: "text",
            tokenId: 1,
            listingId: 1,
            seller: ALICE,
            amount: fixture.liveReads["listings(text,1,1)"].amount,
            price: "50.0",
            priceRaw: fixture.liveReads["listings(text,1,1)"].price,
            paymentToken: "wvc",
            paymentTokenAddress: WVC,
            sellerBalance:
                fixture.liveReads[`balanceOf(text,${ALICE},1)`],
            // Every unit in existence, folded from the transfers: 98 with the
            // seller and 2 with the buyer. It is NOT the listed amount.
            supply: 100,
            creator: fixture.liveReads["authorOf(text,1)"],
            creatorKnown: true,
            format: "text/markdown",
        },
    ]);
    // The delisted slot 0 is folded to zero and never becomes a row.
    assert.equal(state.listings["text:1:0"].amount, 0);
    assert.equal(
        provider.counts.call,
        callsBefore,
        "sellerBalance must come from the fold, not a balanceOf call"
    );
});

test("a listing the app cannot price or link is counted, never silently dropped", async () => {
    reset();
    const provider = fakeProvider({
        logs: [
            ...ALL_LOGS,
            rawLog(
                marketplaceIface,
                MARKETPLACE,
                "TokenListed",
                [
                    TEXT,
                    9,
                    ALICE,
                    0,
                    1,
                    UNKNOWN_TOKEN,
                    ethers.utils.parseUnits("1", 18),
                ],
                3700000
            ),
            rawLog(
                marketplaceIface,
                MARKETPLACE,
                "TokenListed",
                [
                    UNKNOWN_COLLECTION,
                    1,
                    ALICE,
                    0,
                    1,
                    WVC,
                    ethers.utils.parseUnits("1", 18),
                ],
                3700001
            ),
        ],
    });

    const { state, formats } = await loadIndex(provider);
    const { rows, unrecognisedPaymentToken, unknownCollection } =
        listingRowsFromIndex(state, formats);

    assert.equal(unrecognisedPaymentToken, 1);
    assert.equal(unknownCollection, 1);
    // The unrecognised-token listing is a real active listing on a collection
    // this app can link, so it is rendered without a price rather than hidden.
    // Only the unknown COLLECTION has no route and stays counted-not-shown.
    assert.equal(rows.length, 2);
    const unpriced = rows.find((row) => row.tokenId === 9);
    assert.equal(unpriced.paymentToken, null);
    assert.equal(unpriced.price, null);
    assert.equal(unpriced.priceRaw, null);
    assert.equal(unpriced.paymentTokenAddress, UNKNOWN_TOKEN);
});

// ---------------------------------------------------------------------------
// Address profiles
// ---------------------------------------------------------------------------

test("a profile covers every edition, listing and sale, not a recent window", async () => {
    reset();
    const { state } = await loadIndex(fakeProvider());

    const alice = profileFromIndex(state, ALICE);
    assert.deepEqual(
        alice.owned.find((n) => n.type === "text" && n.id === 1),
        { type: "text", id: 1, balance: 98 }
    );
    assert.deepEqual(alice.listed, [{ type: "text", id: 1 }]);
    assert.deepEqual(alice.sold, [{ type: "text", id: 1 }]);
    assert.deepEqual(alice.bought, []);
    // Both sales are of the same token; it is listed once, not twice.
    assert.equal(state.sales.length, 2);

    const bob = profileFromIndex(state, BOB);
    assert.deepEqual(bob.owned, [{ type: "text", id: 1, balance: 2 }]);
    assert.deepEqual(bob.bought, [{ type: "text", id: 1 }]);
    assert.deepEqual(bob.created, []);
    assert.deepEqual(bob.listed, []);

    // Case-insensitive: an address typed in lower case is the same address.
    assert.deepEqual(profileFromIndex(state, BOB.toLowerCase()), bob);
});

test("a token outside any recent window is still in the profile and the rows", async () => {
    reset();
    // Two live listings 100 token ids apart. The older one is what any
    // latest-N window drops, so asserting on the newer one alone would pass
    // against the very bound this change removes.
    const listed = (tokenId, block, units) => [
        rawLog(
            textIface,
            TEXT,
            "TransferSingle",
            [ALICE, ethers.constants.AddressZero, ALICE, tokenId, units],
            block
        ),
        rawLog(
            marketplaceIface,
            MARKETPLACE,
            "TokenListed",
            [TEXT, tokenId, ALICE, 0, 2, WVC, ethers.utils.parseUnits("7", 18)],
            block + 1
        ),
    ];
    const provider = fakeProvider({
        logs: [...ALL_LOGS, ...listed(4000, 3700000, 5), ...listed(4100, 3700010, 9)],
    });

    const { state } = await loadIndex(provider);
    const { rows } = listingRowsFromIndex(state);

    assert.deepEqual(
        rows.map((r) => r.tokenId).sort((a, b) => a - b),
        [1, 4000, 4100],
        "every active listing is reachable, not just the newest tokens"
    );

    const old = rows.find((r) => r.tokenId === 4000);
    assert.equal(old.sellerBalance, 5);
    assert.equal(old.price, "7.0");
    assert.ok(
        profileFromIndex(state, ALICE).owned.some((n) => n.id === 4000),
        "and the same token must appear in its owner's profile"
    );
});

// ---------------------------------------------------------------------------
// Row fields the card needs: raw price, supply, creator, format
// ---------------------------------------------------------------------------

test("a failed format read degrades the field, never the listing", async () => {
    reset();
    const provider = fakeProvider();
    provider.call = async () => {
        provider.counts.call += 1;
        throw new Error("reverted");
    };
    const { state, formats } = await loadIndex(provider);
    const { rows } = listingRowsFromIndex(state, formats);

    assert.equal(rows.length, 1, "the listing survives every failed read");
    assert.equal(rows[0].format, null);
    assert.equal(rows[0].creator, null);
    // The row must say the creator was not READ. Handing the content policy a
    // plain null lets an address-scoped hide be bypassed by a reseller.
    assert.equal(rows[0].creatorKnown, false);
    assert.equal(rows[0].supply, 100, "supply is folded, so no read can lose it");
});

// ---------------------------------------------------------------------------
// Settlement: the fee split of each sale, read at that sale's own block
// ---------------------------------------------------------------------------

test("each sale's split is derived at its own block and agrees with its receipt", async () => {
    reset();
    const provider = fakeProvider();
    const { state } = await loadIndex(provider);

    const byBlock = Object.fromEntries(
        state.sales.map((sale) => [sale.blockNumber, sale.settlement])
    );

    // tx 0x49d5516e: 0.05 platform, 0.095 royalty, 0.855 to the seller.
    assert.equal(byBlock[3696011].platformFee, "50000000000000000");
    assert.equal(byBlock[3696011].creatorFee, "95000000000000000");
    assert.equal(byBlock[3696011].sellerProceeds, "855000000000000000");
    // tx 0xf1a390bc: 2.5 / 4.75 / 42.75.
    assert.equal(byBlock[3698029].platformFee, "2500000000000000000");
    assert.equal(byBlock[3698029].creatorFee, "4750000000000000000");
    assert.equal(byBlock[3698029].sellerProceeds, "42750000000000000000");

    for (const sale of state.sales) {
        assert.equal(
            sale.settlement.legsAgree,
            true,
            "the derived split must reproduce the ERC-20 legs the buyer actually paid"
        );
    }

    // Both reads are tagged with the sale's block, never "latest".
    for (const call of provider.calls) {
        if (call.fn === "platformFeePercentage" || call.fn === "royaltyInfo") {
            assert.ok(
                [3696011, 3698029].includes(call.blockTag),
                `${call.fn} was read at ${call.blockTag}, not at the sale's block`
            );
        }
    }
});

test("a fee rate that changed between sales is not back-applied to both", async () => {
    reset();
    // decreasePlatformFeePercentage emits no event on the deployed generation,
    // so the only way to know a past rate is to read it at that past block.
    const provider = fakeProvider({
        feeBpsAt: (blockTag) => (blockTag === 3696011 ? 500 : 250),
    });
    const { state } = await loadIndex(provider);
    const byBlock = Object.fromEntries(
        state.sales.map((sale) => [sale.blockNumber, sale.settlement])
    );

    assert.equal(byBlock[3696011].platformFeeBps, 500);
    assert.equal(byBlock[3698029].platformFeeBps, 250);
    // 250 bps of 50 WVC is 1.25, where the current-rate shortcut says 2.50.
    assert.equal(byBlock[3698029].platformFee, "1250000000000000000");
    assert.equal(
        byBlock[3698029].legsAgree,
        false,
        "and the receipt legs say so, which is what makes the flag worth showing"
    );
});

test("a sale whose historical reads fail stays indexed with no split invented", async () => {
    reset();
    const provider = fakeProvider({ failReceipts: true });
    const { state } = await loadIndex(provider);

    assert.equal(state.sales.length, 2);
    for (const sale of state.sales) {
        assert.equal(
            sale.settlement,
            null,
            "an unreadable split is unknown, not zero"
        );
    }
});

test("settlements and formats are resolved once, not on every load", async () => {
    reset();
    const provider = fakeProvider();
    await loadIndex(provider);
    const cold = provider.counts.call;
    const coldReceipts = provider.counts.receipt;

    provider.head = HEAD + 50;
    await loadIndex(provider);
    assert.equal(provider.counts.call - cold, 0);
    assert.equal(provider.counts.receipt - coldReceipts, 0);
});

test("a refresh after a reorg drops the orphaned listing instead of keeping it", async () => {
    reset();
    // Inside the 128-block tail eventScan re-reads, so the second pass gets a
    // canonical answer for this very block rather than a cached one.
    const ORPHAN_BLOCK = HEAD - 5;
    const orphan = rawLog(
        marketplaceIface,
        MARKETPLACE,
        "TokenListed",
        [TEXT, 9, ALICE, 77, 1, WVC, ethers.utils.parseUnits("1", 18)],
        ORPHAN_BLOCK,
        7
    );
    const logs = [...ALL_LOGS, orphan];
    const provider = fakeProvider({ logs });

    const first = await loadIndex(provider);
    assert.equal(
        first.state.listings["text:9:77"]?.amount,
        1,
        "the listing must be folded while its block is canonical"
    );

    // The chain reorganises: that block is replaced and its log is gone. The
    // head advances, or the scan would be served entirely from cache.
    logs.splice(logs.indexOf(orphan), 1);
    provider.head = HEAD + 1;

    const second = await loadIndex(provider);
    assert.equal(
        second.state.listings["text:9:77"],
        undefined,
        "a listing whose log was orphaned must not survive the refresh"
    );
    assert.equal(
        listingRowsFromIndex(second.state, second.formats).rows.filter(
            (row) => row.listingId === 77
        ).length,
        0,
        "no row may be rendered from an orphaned log"
    );
});

test("a reorg that orphans a listed token re-reads its format, not the cached one", async () => {
    reset();
    // `formatCache` is a `textURI` READ cached per token for the lifetime of
    // the tab, and it is module state the fold's rewind cannot reach. A token
    // whose mint the rewind orphaned can come back from the canonical chain
    // with different content, so its cached format has to go with it — or the
    // marketplace keeps labelling the new token with the orphan's MIME type.
    const orphanBlock = HEAD - 5;
    const logs = [
        ...ALL_LOGS,
        rawLog(
            textIface,
            TEXT,
            "TransferSingle",
            [ALICE, ethers.constants.AddressZero, ALICE, 12, 1],
            orphanBlock,
            3
        ),
        rawLog(
            marketplaceIface,
            MARKETPLACE,
            "TokenListed",
            [TEXT, 12, ALICE, 91, 1, WVC, ethers.utils.parseUnits("1", 18)],
            orphanBlock,
            4
        ),
    ];
    const provider = fakeProvider({ logs, textUri: "data:text/plain,orphan" });

    const first = await loadIndex(provider);
    assert.equal(first.formats["text:12"], "text/plain");

    // The chain replaces that block: same token id, different content.
    provider.textUri = "data:text/markdown,canonical";
    provider.head = HEAD + 1;
    const second = await loadIndex(provider);

    assert.equal(
        second.formats["text:12"],
        "text/markdown",
        "an orphaned token's format must be re-read, not remembered"
    );
});

test("a reorg that leaves the head at the same height still drops the orphan", async () => {
    reset();
    // A reorg does not have to lengthen the chain. Block N can be replaced by a
    // different block N between two loads, and then the head the loader sees is
    // unchanged — so eventScan's "already scanned to this block" shortcut would
    // hand back the very logs the rewind just dropped, and the orphan would
    // survive the fix that exists to remove it.
    const orphan = rawLog(
        marketplaceIface,
        MARKETPLACE,
        "TokenListed",
        [TEXT, 9, ALICE, 78, 1, WVC, ethers.utils.parseUnits("1", 18)],
        HEAD - 5,
        7
    );
    const logs = [...ALL_LOGS, orphan];
    const provider = fakeProvider({ logs });

    const first = await loadIndex(provider);
    assert.equal(first.state.listings["text:9:78"]?.amount, 1);

    logs.splice(logs.indexOf(orphan), 1);
    // The head does NOT move. Everything else about the chain has.
    const cold = provider.counts.getLogs;
    const second = await loadIndex(provider);

    assert.equal(
        second.state.listings["text:9:78"],
        undefined,
        "an orphan must not survive a reorg the head height does not reveal"
    );
    assert.equal(
        provider.counts.getLogs - cold,
        1,
        "and it must cost one tail range, not a fresh full pass"
    );
});

test("a profile omits collections this app cannot render", async () => {
    reset();
    // `listToken` accepts any NFT address, so an indexed token can carry an
    // nftType that is just a contract address. AddressPage hands each reference
    // to NFTCard, which looks up config and ABI by type and throws on
    // contract construction — one such listing broke the whole profile.
    const provider = fakeProvider({
        logs: [
            ...ALL_LOGS,
            rawLog(
                textIface,
                UNKNOWN_COLLECTION,
                "TransferSingle",
                [ALICE, ethers.constants.AddressZero, ALICE, 5, 3],
                3700000
            ),
            rawLog(
                marketplaceIface,
                MARKETPLACE,
                "TokenListed",
                [UNKNOWN_COLLECTION, 5, ALICE, 0, 1, WVC, ethers.utils.parseUnits("1", 18)],
                3700001
            ),
        ],
    });

    const { state } = await loadIndex(provider);
    const alice = profileFromIndex(state, ALICE);

    assert.ok(
        state.tokens[`${UNKNOWN_COLLECTION.toLowerCase()}:5`],
        "anti-vacuity: the index must actually hold that token"
    );
    for (const [section, refs] of Object.entries(alice)) {
        assert.deepEqual(
            refs.filter((ref) => !["text", "image"].includes(ref.type)),
            [],
            `${section} must carry no reference the card cannot render`
        );
    }
    // The renderable relationships survive.
    assert.ok(alice.owned.some((ref) => ref.type === "text" && ref.id === 1));
});

// ---------------------------------------------------------------------------
// The stored index: what a reload costs, and what it may show
// ---------------------------------------------------------------------------

const STORED = "vinunft-index";

const ORIGINALS = Object.fromEntries(
    ["indexedDB", "navigator", "BroadcastChannel", "document"].map(
        (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]
    )
);

/** Set a global for the rest of the test. */
function setGlobal(t, name, value) {
    const had = ORIGINALS[name];
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
        delete globalThis[name];
        if (had) Object.defineProperty(globalThis, name, had);
    });
}

/** One tab with storage but no Web Locks, which is enough to survive a reload. */
function withStorage(t) {
    const data = new Map();
    setGlobal(t, "indexedDB", fakeIndexedDb(data));
    // Newer Node versions have Web Locks, but no `document` to go with them.
    setGlobal(t, "navigator", {});
    reset();
    return data;
}

/** The app's own RPC, which paces itself. Any other provider is a wallet's. */
const ownRpc = (options) =>
    paceProvider(fakeProvider(options), (send) => send());

const storedBlock = (data) =>
    JSON.parse(JSON.parse(data.get(STORED)).index).lastIndexedBlock;

/** Without the block each creator was read at: a later scan reads it later. */
const comparable = (state) => {
    const { creators, tokens, ...rest } = structuredClone(state);
    Object.values(creators).forEach((entry) => delete entry.blockNumber);
    Object.values(tokens).forEach((token) => delete token.creatorReadAtBlock);
    return { ...rest, creators, tokens };
};

const listedAt = (block, listingId, logIndex = 7) =>
    rawLog(
        marketplaceIface,
        MARKETPLACE,
        "TokenListed",
        [TEXT, 1, ALICE, listingId, 1, WVC, ethers.utils.parseUnits("1", 18)],
        block,
        logIndex
    );

test("a reload reads one range for up to 99,873 new blocks, and folds to what a cold scan does", async (t) => {
    const logs = [
        ...ALL_LOGS,
        listedAt(HEAD - 5, 70),
        listedAt(HEAD + 1, 71),
        listedAt(HEAD + 99873, 72),
    ];
    for (const [newBlocks, ranges] of [
        [0, 1],
        [50, 1],
        [99873, 1],
        [99874, 2],
        [250000, 3],
    ]) {
        const data = withStorage(t);
        await loadIndex(ownRpc({ logs }));
        assert.equal(storedBlock(data), HEAD);

        reset();
        const provider = ownRpc({ logs, head: HEAD + newBlocks });
        const warm = await loadIndex(provider);
        assert.equal(provider.counts.getLogs, ranges, `${newBlocks} blocks`);
        // Creators and fee splits came from storage: one textURI is left.
        assert.equal(provider.counts.call, 1);
        assert.equal(provider.counts.receipt, 0);
        assert.equal(storedBlock(data), HEAD + newBlocks);

        withStorage(t);
        const cold = await loadIndex(ownRpc({ logs, head: HEAD + newBlocks }));
        assert.deepEqual(comparable(warm.state), comparable(cold.state));
        assert.deepEqual(warm.formats, cold.formats);
        assert.equal(warm.headBlock, cold.headBlock);
        assert.equal(
            Object.keys(warm.state.events).length,
            newBlocks < 1 ? 16 : newBlocks < 99873 ? 17 : 18
        );
    }
});

test("later loads in a tab that started from the stored index still read one range", async (t) => {
    const data = withStorage(t);
    await loadIndex(ownRpc());
    reset();
    const logs = [...ALL_LOGS, listedAt(HEAD + 300, 73)];
    const provider = ownRpc({ logs, head: HEAD + 200 });
    await loadIndex(provider);
    provider.head = HEAD + 400;
    const { state } = await loadIndex(provider);
    assert.equal(provider.counts.getLogs, 2);
    assert.equal(state.listings["text:1:73"].amount, 1);
    assert.equal(storedBlock(data), HEAD + 400);
});

test("a stored log that the chain dropped, or marks as removed, disappears after a reload", async (t) => {
    for (const gone of ["missing", "removed"]) {
        withStorage(t);
        const orphan = listedAt(HEAD - 127, 74);
        const kept = listedAt(HEAD - 128, 75);
        const before = await loadIndex(
            ownRpc({ logs: [...ALL_LOGS, kept, orphan] })
        );
        assert.ok(before.state.listings["text:1:74"]);

        reset();
        const logs = [...ALL_LOGS, kept];
        if (gone === "removed") logs.push({ ...orphan, removed: true });
        const { state } = await loadIndex(ownRpc({ logs, head: HEAD }));
        assert.equal(state.listings["text:1:74"], undefined, gone);
        assert.ok(state.listings["text:1:75"]);
    }
});

test("a stored index a little past the head is shown as it is, and one far past it is scanned again", async (t) => {
    const logs = [...ALL_LOGS, listedAt(HEAD, 76)];
    const data = withStorage(t);
    const before = await loadIndex(ownRpc({ logs }));

    reset();
    const lagging = ownRpc({ logs: ALL_LOGS, head: HEAD - 128 });
    const { state, headBlock } = await loadIndex(lagging);
    assert.equal(lagging.counts.getLogs, 0);
    assert.equal(headBlock, HEAD - 128);
    assert.deepEqual(state, before.state);
    assert.equal(storedBlock(data), HEAD);

    reset();
    const behind = ownRpc({ logs: ALL_LOGS, head: HEAD - 129 });
    const again = await loadIndex(behind);
    assert.equal(behind.counts.getLogs, RANGES);
    assert.equal(again.state.lastIndexedBlock, HEAD - 129);
    assert.equal(again.state.listings["text:1:76"], undefined);
    assert.equal(storedBlock(data), HEAD - 129);
});

test("an open tab treats a head behind its own index the same way", async (t) => {
    // No storage, so this is the tab's memory alone.
    reset();
    const provider = ownRpc();
    await loadIndex(provider);
    provider.head = HEAD - 128;
    assert.equal((await loadIndex(provider)).state.lastIndexedBlock, HEAD);
    assert.equal(provider.counts.getLogs, RANGES);
    provider.head = HEAD - 129;
    const { state } = await loadIndex(provider);
    assert.equal(state.lastIndexedBlock, HEAD - 129);
    assert.equal(provider.counts.getLogs, 2 * RANGES);
});

/**
 * Another tab: the loader and the log cache again, each with a memory of its
 * own. The sources load as CommonJS, where a query string alone gives the same
 * module back.
 */
const { cache } = createRequire(import.meta.url);
let tabs = 0;
const openTab = async () => {
    for (const file of Object.keys(cache)) {
        if (/[\\/]common[\\/](indexLoader|indexCache|eventScan)\.js/.test(file)) {
            delete cache[file];
        }
    }
    tabs += 1;
    const tab = await import(`../src/common/indexLoader.js?tab=${tabs}`);
    assert.notEqual(tab.loadIndex, loadIndex);
    return tab.loadIndex;
};

test("a tab that is a block behind does not bring back what another tab corrected", async (t) => {
    const data = withStorage(t);
    const orphan = listedAt(HEAD, 99);
    const has = ({ state }) => "text:1:99" in state.listings;

    const behind = ownRpc({ logs: [...ALL_LOGS, orphan] });
    assert.ok(has(await loadIndex(behind)));
    const other = await openTab();
    assert.ok(!has(await other(ownRpc())));
    const corrected = data.get(STORED);

    // The tab that still remembers the orphan refreshes through a node that is
    // behind, so it cannot check it.
    behind.head = HEAD - 1;
    assert.ok(!has(await loadIndex(behind)));
    assert.equal(data.get(STORED), corrected);
});

/** What the store holds. */
function kindOf(data) {
    const text = data.get(STORED);
    if (text === undefined) return "nothing";
    if (text === "broken") return text;
    return "index" in JSON.parse(text) ? "index" : "mark";
}

test("a tab that is behind stores nothing", async (t) => {
    const data = withStorage(t);
    const provider = ownRpc();
    await loadIndex(provider);
    data.clear();
    provider.head = HEAD - 1;
    assert.equal((await loadIndex(provider)).state.lastIndexedBlock, HEAD);
    assert.equal(kindOf(data), "mark");

    // So a stored index never gives way to one of fewer blocks.
    provider.head = HEAD;
    await loadIndex(provider);
    const stored = data.get(STORED);
    reset();
    const { state } = await loadIndex(ownRpc({ head: HEAD - 100 }));
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.equal(data.get(STORED), stored);
});

/**
 * Two tabs start from the index stored at `HEAD - 200`. Before this tab gets the
 * answer to a log read, `during(other, read)` runs, where `other` is the loader of
 * the second tab and `read` counts this tab's log reads.
 */
async function race(t, { logs, head, during }) {
    const data = withStorage(t);
    await loadIndex(ownRpc({ head: HEAD - 200 }));
    reset();
    const other = await openTab();
    const provider = ownRpc({ logs, head });
    const { getLogs } = provider;
    let reads = 0;
    provider.getLogs = async (filter) => {
        const answer = await getLogs(filter);
        reads += 1;
        await during(other, reads);
        return answer;
    };
    const { state } = await loadIndex(provider);
    provider.getLogs = getLogs;
    return { data, provider, state, reads };
}

/**
 * The table in docs/marketplace-discovery.md. Three indexes that differ in a
 * listing 1,000 blocks ago tell which one a load started from: this tab's own
 * (81), another tab's (82) and one too far past the head (83).
 */
const withListing = (id, head = HEAD) =>
    ownRpc({ logs: [...ALL_LOGS, listedAt(HEAD - 1000, id)], head });
const MARK = JSON.stringify({ id: `0x${"1".repeat(32)}` });
const OTHER_MARK = JSON.stringify({ id: `0x${"2".repeat(32)}` });

async function textOf(t, provider) {
    const data = withStorage(t);
    await loadIndex(provider);
    return data.get(STORED);
}
const sourceOf = (state) =>
    [81, 82, 83].find((id) => `text:1:${id}` in state.listings) ?? "chain";

const LOADS = [
    ["nothing", true, 81, "a new mark"],
    ["nothing", false, "chain", "a new mark"],
    ["mark", true, 81, "the same"],
    ["mark", false, "chain", "the same"],
    ["same", true, 81, "the same"],
    ["same", false, 81, "the same"],
    ["another", true, 82, "the same"],
    ["another", false, 82, "the same"],
    ["too far", true, 81, "a new mark"],
    ["too far", false, "chain", "a new mark"],
    ["broken", true, 81, "a new mark"],
    ["broken", false, "chain", "a new mark"],
];

/** This tab's index is (81), and the store holds what `holds` names. */
async function stage(t, holds, own) {
    const another = await textOf(t, withListing(82));
    const tooFar = await textOf(t, withListing(83, HEAD + 500));
    const same = await textOf(t, withListing(81));
    const { data } = globalThis.indexedDB;
    const texts = { mark: MARK, same, another, "too far": tooFar, broken: "broken" };
    data.clear();
    if (holds !== "nothing") data.set(STORED, texts[holds]);
    if (!own) reset();
    return { data, before: texts[holds] };
}

for (const [holds, own, startsFrom, leaves] of LOADS) {
    test(`a load that finds "${holds}" stored, ${own ? "with" : "without"} an index of its own`, async (t) => {
        const { data, before } = await stage(t, holds, own);
        const provider = ownRpc();
        const { getLogs } = provider;
        const left = [];
        provider.getLogs = async (filter) => {
            left.push([kindOf(data), data.get(STORED) === before]);
            return getLogs(filter);
        };
        const { state } = await loadIndex(provider);
        assert.equal(sourceOf(state), startsFrom);
        assert.deepEqual(
            left[0],
            leaves === "the same"
                ? [holds === "mark" ? "mark" : "index", true]
                : ["mark", false]
        );
        assert.equal(provider.counts.getLogs, startsFrom === "chain" ? RANGES : 1);
        // The scan has started from what is stored now, so it replaces that.
        assert.equal(kindOf(data), "index");
        assert.notEqual(data.get(STORED), before);

        // A node that is behind: shown as it is, and nothing is stored.
        const stored = data.get(STORED);
        provider.head = HEAD - 1;
        const later = await loadIndex(provider);
        assert.equal(sourceOf(later.state), startsFrom);
        assert.equal(data.get(STORED), stored);
    });

    test(`a wallet's load that finds "${holds}" stored, ${own ? "with" : "without"} an index of its own`, async (t) => {
        const { data, before } = await stage(t, holds, own);
        const wallet = fakeProvider();
        const { getLogs } = wallet;
        wallet.getLogs = async (filter) => {
            assert.equal(data.get(STORED), before);
            return getLogs(filter);
        };
        const { state } = await loadIndex(wallet);
        assert.equal(sourceOf(state), startsFrom);
        assert.equal(data.get(STORED), before);
    });
}

for (const [holds, scans, shows] of [
    ["nothing", 1, 81],
    ["another mark", 1, 81],
    ["another", 2, 82],
    ["broken", 1, 81],
]) {
    test(`a scan that ends when "${holds}" has come into the store`, async (t) => {
        const another = await textOf(t, withListing(82));
        await textOf(t, withListing(81));
        const { data } = globalThis.indexedDB;
        const texts = { "another mark": OTHER_MARK, another, broken: "broken" };
        const provider = ownRpc();
        const { getLogs } = provider;
        provider.getLogs = async (filter) => {
            const answer = await getLogs(filter);
            if (provider.counts.getLogs === 1) {
                data.clear();
                if (holds !== "nothing") data.set(STORED, texts[holds]);
            }
            return answer;
        };
        const { state } = await loadIndex(provider);
        assert.equal(provider.counts.getLogs, scans);
        assert.equal(sourceOf(state), shows);
        if (holds === "another") {
            assert.equal(kindOf(data), "index");
            assert.notEqual(data.get(STORED), another);
            return;
        }
        assert.equal(data.get(STORED), texts[holds]);
        // The tab goes on with its own index, and the next load stores one.
        const next = await loadIndex(provider);
        assert.equal(sourceOf(next.state), 81);
        assert.equal(provider.counts.getLogs, 2);
        assert.equal(kindOf(data), "index");
    });
}

test("two first visits at once: the scan that ends first is stored, and the other goes on from it", async (t) => {
    const data = withStorage(t);
    const other = await openTab();
    const [first, second] = [ownRpc(), ownRpc()];
    let ended;
    const { getLogs } = second;
    second.getLogs = async (filter) => {
        const answer = await getLogs(filter);
        await ended;
        return answer;
    };
    const late = loadIndex(second);
    let stored;
    ended = other(first).then(() => (stored = data.get(STORED)));
    await ended;
    assert.equal(kindOf(data), "index");
    await late;
    assert.equal(first.counts.getLogs, RANGES);
    assert.equal(second.counts.getLogs, RANGES + 1);
    assert.notEqual(data.get(STORED), stored);
});

test("a tab that was suspended judges a stored index by a new head", async (t) => {
    // Before its first scan, between the head and the store, or in its scan.
    for (const suspended of ["head", "scan"]) {
        const data = withStorage(t);
        await loadIndex(ownRpc());
        reset();
        const other = await openTab();
        const provider = ownRpc();
        const late = listedAt(HEAD + 129, 98);
        const logs = [...ALL_LOGS, late];
        const newer = ownRpc({ logs, head: HEAD + 129 });
        let done = false;
        const wake = async () => {
            if (done) return;
            done = true;
            await other(newer);
            provider.head = HEAD + 129;
            provider.getLogs = newer.getLogs;
        };
        const { getLogs, getBlockNumber } = provider;
        provider.getBlockNumber = async () => {
            const head = await getBlockNumber();
            if (suspended === "head") await wake();
            return head;
        };
        provider.getLogs = async (filter) => {
            const answer = await getLogs(filter);
            if (suspended === "scan") await wake();
            return answer;
        };
        const { state } = await loadIndex(provider);
        assert.ok(state.listings["text:1:98"], suspended);
        assert.equal(storedBlock(data), HEAD + 129, suspended);
    }
});

test("an index stored while one too far past the head is rejected is judged by that head too", async (t) => {
    for (const [ahead, startsFrom, scans] of [
        [128, 82, 1],
        [129, "chain", RANGES],
    ]) {
        const tooFar = await textOf(t, withListing(83, HEAD + 200));
        const newer = await textOf(t, withListing(82, HEAD + ahead));
        const data = withStorage(t);
        data.set(STORED, tooFar);
        const provider = ownRpc();
        let reads = 0;
        provider.getBlockNumber = async () => {
            reads += 1;
            if (reads === 1) {
                data.set(STORED, newer);
                return HEAD;
            }
            return HEAD + 300;
        };
        const { state } = await loadIndex(provider);
        assert.equal(sourceOf(state), startsFrom);
        assert.equal(state.lastIndexedBlock, HEAD + 300);
        assert.equal(provider.counts.getLogs, scans);
    }
});

test("an answer that arrives late does not bring back what another tab corrected", async (t) => {
    const orphan = listedAt(HEAD, 99);
    const logs = [...ALL_LOGS, orphan];
    const { data, provider, state, reads } = await race(t, {
        logs,
        head: HEAD,
        during: async (other, read) => {
            if (read > 1) return;
            // The chain drops the listing, and the other tab stores that.
            logs.pop();
            await other(ownRpc());
        },
    });
    assert.equal(reads, 2);
    assert.equal(state.listings["text:1:99"], undefined);
    const { index } = JSON.parse(data.get(STORED));
    assert.equal(deserialize(index).listings["text:1:99"], undefined);
    // Nor does it show in a load that scans nothing.
    provider.head = HEAD - 1;
    const later = await loadIndex(provider);
    assert.equal(later.state.listings["text:1:99"], undefined);
    assert.equal(provider.counts.getLogs, 2);
});

test("a tab that was overtaken keeps the blocks it has shown", async (t) => {
    const { data, provider, state } = await race(t, {
        head: HEAD,
        during: (other, read) =>
            read === 1 && other(ownRpc({ head: HEAD - 10 })),
    });
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.equal(storedBlock(data), HEAD);
    provider.head = HEAD - 15;
    const later = await loadIndex(provider);
    assert.equal(later.state.lastIndexedBlock, HEAD);
});

test("a tab that was overtaken by an index past its head shows that one as it is", async (t) => {
    const late = listedAt(HEAD + 5, 98);
    let stored;
    const { data, state, reads } = await race(t, {
        head: HEAD,
        during: async (other) => {
            await other(ownRpc({ logs: [...ALL_LOGS, late], head: HEAD + 10 }));
            stored = globalThis.indexedDB.data.get(STORED);
        },
    });
    assert.equal(reads, 1);
    assert.equal(state.lastIndexedBlock, HEAD + 10);
    assert.ok(state.listings["text:1:98"]);
    assert.equal(data.get(STORED), stored);
});

test("a tab that is overtaken again and again shows its third scan, and does not go on with it", async (t) => {
    const orphan = listedAt(HEAD, 99);
    const { data, provider, state, reads } = await race(t, {
        logs: [...ALL_LOGS, orphan],
        head: HEAD,
        during: (other) => other(ownRpc()),
    });
    assert.equal(reads, 3);
    assert.ok(state.listings["text:1:99"]);
    const { index } = JSON.parse(data.get(STORED));
    assert.equal(deserialize(index).listings["text:1:99"], undefined);
    provider.head = HEAD - 1;
    const later = await loadIndex(provider);
    assert.equal(later.state.listings["text:1:99"], undefined);
});

test("an index that was deleted during a scan is not stored by it", async (t) => {
    const { data, state, reads } = await race(t, {
        head: HEAD,
        during: () => globalThis.indexedDB.data.clear(),
    });
    assert.equal(reads, 1);
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.equal(kindOf(data), "nothing");
});

test("an index that can be neither stored nor deleted leaves this tab its own", async (t) => {
    withStorage(t);
    const orphan = listedAt(HEAD, 99);
    await loadIndex(ownRpc({ logs: [...ALL_LOGS, orphan] }));
    globalThis.indexedDB.fail = "write";
    const provider = ownRpc();
    await loadIndex(provider);
    provider.head = HEAD - 1;
    const { state } = await loadIndex(provider);
    assert.equal(state.listings["text:1:99"], undefined);
});

const moved = (from, to, id, amount, block) =>
    rawLog(
        textIface,
        TEXT,
        "TransferSingle",
        [ALICE, from, to, id, amount],
        block
    );
const ZERO = ethers.constants.AddressZero;

/** Our RPC, where `authorOf` answers for every token as `author` does. */
function rpcWithAuthors(options, author) {
    const provider = ownRpc(options);
    const { call } = provider;
    provider.call = async (tx, ...rest) => {
        const data = await tx.data;
        if (!data.startsWith(textIface.getSighash("authorOf"))) {
            return call(tx, ...rest);
        }
        const [id] = textIface.decodeFunctionData("authorOf", data);
        return textIface.encodeFunctionResult("authorOf", [author(Number(id))]);
    };
    return provider;
}

for (const reload of [false, true]) {
    const when = reload ? "after a reload" : "in the same tab";

    test(`the creator of a token goes when its last copy is burnt, ${when}`, async (t) => {
        withStorage(t);
        const logs = [...ALL_LOGS, moved(ZERO, ALICE, 12, 2, HEAD - 500)];
        const author = (id) => {
            if (id === 12 && logs.length > ALL_LOGS.length + 2) {
                throw new Error("author query for nonexistent token");
            }
            return ALICE;
        };
        const provider = rpcWithAuthors({ logs }, author);
        const creator = async (change) => {
            change();
            if (reload) reset();
            const { state } = await loadIndex(provider);
            return state.tokens["text:12"].creator;
        };
        assert.equal(await creator(() => {}), ALICE);
        const burn = (block) => moved(ALICE, ZERO, 12, 1, block);
        assert.equal(await creator(() => logs.push(burn(HEAD - 1))), ALICE);
        const warm = await creator(() => logs.push(burn(HEAD)));
        assert.equal(warm, null);
        withStorage(t);
        const cold = await loadIndex(provider);
        assert.equal(cold.state.tokens["text:12"].creator, null);
        assert.equal(cold.state.tokens["text:12"].creatorKnown, false);
    });

    test(`the creator of a token goes with its mint, although an older event is left, ${when}`, async (t) => {
        withStorage(t);
        const empty = moved(ALICE, BOB, 12, 0, HEAD - 500);
        const minted = (to) => moved(ZERO, to, 12, 1, HEAD);
        const logs = [...ALL_LOGS, empty, minted(ALICE)];
        let minter = ALICE;
        const provider = rpcWithAuthors({ logs }, () => minter);
        const first = await loadIndex(provider);
        assert.equal(first.state.tokens["text:12"].creator, ALICE);

        logs.splice(-1, 1, minted(BOB));
        minter = BOB;
        if (reload) reset();
        const { state } = await loadIndex(provider);
        assert.equal(state.tokens["text:12"].creator, BOB);
    });
}

test("a format is read again when the mint is replaced, although an older event is left", async (t) => {
    withStorage(t);
    const logs = [
        ...ALL_LOGS,
        moved(ALICE, BOB, 12, 0, HEAD - 500),
        moved(ZERO, ALICE, 12, 1, HEAD),
        rawLog(
            marketplaceIface,
            MARKETPLACE,
            "TokenListed",
            [TEXT, 12, ALICE, 91, 1, WVC, ethers.utils.parseUnits("1", 18)],
            HEAD,
            4
        ),
    ];
    const provider = ownRpc({ logs, textUri: "data:text/plain,orphan" });
    const first = await loadIndex(provider);
    assert.equal(first.formats["text:12"], "text/plain");
    provider.textUri = "data:text/markdown,canonical";
    const second = await loadIndex(provider);
    assert.equal(second.formats["text:12"], "text/markdown");
    assert.equal(second.formats["text:1"], "text/plain", "read once and kept");
});

test("the format of a listed token goes when its last copy is burnt", async (t) => {
    withStorage(t);
    const listed = rawLog(
        marketplaceIface,
        MARKETPLACE,
        "TokenListed",
        [TEXT, 12, ALICE, 91, 1, WVC, ethers.utils.parseUnits("1", 18)],
        HEAD - 400
    );
    const logs = [...ALL_LOGS, moved(ZERO, ALICE, 12, 1, HEAD - 500), listed];
    const provider = ownRpc({ logs });
    const { call } = provider;
    let burnt = false;
    provider.call = async (tx, ...rest) => {
        const data = await tx.data;
        if (burnt && data.startsWith(textIface.getSighash("textURI"))) {
            const [id] = textIface.decodeFunctionData("textURI", data);
            if (id.eq(12)) throw new Error("URI query for nonexistent token");
        }
        return call(tx, ...rest);
    };
    const first = await loadIndex(provider);
    assert.equal(first.formats["text:12"], "text/markdown");

    logs.push(moved(ALICE, ZERO, 12, 1, HEAD));
    burnt = true;
    const warm = await loadIndex(provider);
    assert.equal(warm.formats["text:12"], null);
    assert.equal(warm.formats["text:1"], "text/markdown");
    withStorage(t);
    assert.deepEqual((await loadIndex(provider)).formats, warm.formats);
});

test("the index is never kept in localStorage, which could hold a second copy", async (t) => {
    withStorage(t);
    globalThis.indexedDB.fail = "put";
    const used = [];
    const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
            getItem: () => (used.push("get"), null),
            setItem: () => used.push("set"),
            removeItem: () => used.push("remove"),
        },
    });
    t.after(() => {
        delete globalThis.localStorage;
        if (had) Object.defineProperty(globalThis, "localStorage", had);
    });
    const { state } = await loadIndex(ownRpc());
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.deepEqual(used, []);
});

test("a damaged stored index is scanned again without an error", async (t) => {
    const data = withStorage(t);
    data.set(STORED, '{"scope":"');
    const provider = ownRpc();
    const { state } = await loadIndex(provider);
    assert.equal(provider.counts.getLogs, RANGES);
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.equal(storedBlock(data), HEAD);
});

test("what a wallet's RPC answered is never stored, not even after it is gone", async (t) => {
    const fake = listedAt(HEAD - 1000, 666);
    const wallet = (options) =>
        fakeProvider({ logs: [...ALL_LOGS, fake], ...options });
    const hasFake = ({ state }) => "text:1:666" in state.listings;

    // Nothing stored yet: the wallet's cold scan must not become the index.
    const data = withStorage(t);
    assert.ok(hasFake(await loadIndex(wallet())));
    assert.equal(data.size, 0);
    const own = ownRpc();
    assert.ok(!hasFake(await loadIndex(own)));
    assert.equal(own.counts.getLogs, RANGES);
    const { index } = JSON.parse(data.get(STORED));
    assert.ok(!hasFake({ state: deserialize(index) }));

    // Continued from the stored index through a wallet, then back.
    reset();
    const late = listedAt(HEAD + 100, 667);
    const { state } = await loadIndex(
        wallet({ logs: [...ALL_LOGS, late], head: HEAD + 1000 })
    );
    assert.ok(state.listings["text:1:667"]);
    assert.equal(storedBlock(data), HEAD);
    const back = ownRpc({ head: HEAD + 1000 });
    const after = await loadIndex(back);
    assert.equal(after.state.listings["text:1:667"], undefined);
    assert.equal(back.counts.getLogs, 1);
    assert.equal(storedBlock(data), HEAD + 1000);
});

test("logs that history read through a wallet are not folded into the stored index", async (t) => {
    const data = withStorage(t);
    const fake = listedAt(HEAD - 1000, 668);
    const wallet = fakeProvider({ logs: [...ALL_LOGS, fake] });
    for (const [name, iface] of [
        ["marketplace", marketplaceIface],
        ["text", textIface],
        ["image", new ethers.utils.Interface(abi("ImageNFT"))],
    ]) {
        const { address, firstBlock } = fixture.contracts[name];
        const contract = new ethers.Contract(address, iface, wallet);
        await queryFilterChunked(contract, {}, firstBlock, HEAD);
    }
    const { state } = await loadIndex(ownRpc());
    assert.equal(state.listings["text:1:668"], undefined);
    assert.equal(storedBlock(data), HEAD);
});

test("a wallet's RPC with a head far too low leaves the stored index alone", async (t) => {
    const data = withStorage(t);
    await loadIndex(ownRpc());
    const stored = data.get(STORED);
    reset();
    await loadIndex(fakeProvider({ head: FIRST_BLOCK + 10000 }));
    assert.equal(data.get(STORED), stored);
});

test("an empty creator is asked for again after a reload", async (t) => {
    withStorage(t);
    const early = ownRpc();
    const { call } = early;
    early.call = (transaction, blockTag) =>
        transaction.data.startsWith(textIface.getSighash("authorOf"))
            ? textIface.encodeFunctionResult("authorOf", [
                  ethers.constants.AddressZero,
              ])
            : call(transaction, blockTag);
    await loadIndex(early);
    reset();
    const { state } = await loadIndex(ownRpc());
    assert.equal(state.tokens["text:1"].creator, ALICE);
});

test("a creator or receipt that came too early is asked for again by Refresh", async (t) => {
    withStorage(t);
    const provider = ownRpc();
    const { call, receipt } = provider;
    provider.call = (transaction, blockTag) =>
        transaction.data.startsWith(textIface.getSighash("authorOf"))
            ? textIface.encodeFunctionResult("authorOf", [
                  ethers.constants.AddressZero,
              ])
            : call(transaction, blockTag);
    provider.receipt = async () => null;
    const early = await loadIndex(provider);
    assert.equal(early.state.sales[0].settlement.legsAgree, false);

    Object.assign(provider, { call, receipt });
    const { state } = await loadIndex(provider);
    assert.equal(state.tokens["text:1"].creator, ALICE);
    assert.deepEqual(
        state.sales.map(({ settlement }) => settlement.legsAgree),
        [true, true]
    );
});

test("a fee split that was checked is kept when the RPC can no longer answer for its block", async (t) => {
    withStorage(t);
    const before = await loadIndex(ownRpc());
    const pruned = () => {
        const provider = ownRpc({ head: HEAD + 1000 });
        const { call } = provider;
        provider.call = (transaction, blockTag) => {
            if (Number.isInteger(blockTag)) {
                throw new Error("missing trie node");
            }
            return call(transaction, blockTag);
        };
        return provider;
    };

    reset();
    const warm = await loadIndex(pruned());
    assert.deepEqual(warm.state.settlements, before.state.settlements);
    withStorage(t);
    const cold = await loadIndex(pruned());
    assert.deepEqual(cold.state.settlements, {});

    // It is the one thing besides creator blocks that a cold scan may lack.
    const rest = ({ state }) => {
        const { sales, settlements, ...others } = comparable(state);
        const facts = sales.map(({ settlement, ...sale }) => sale);
        return { ...others, sales: facts };
    };
    assert.deepEqual(rest(warm), rest(cold));
});

/** `provider`'s RPC gives no head before the function this returns is called with it. */
const holdHead = (provider) => {
    let answer;
    const head = new Promise((resolve) => (answer = resolve));
    provider.getBlockNumber = () => head;
    return answer;
};

test("our RPC does not share a load that runs through a wallet", async (t) => {
    const data = withStorage(t);
    const fake = listedAt(HEAD - 50, 669);
    const wallet = fakeProvider({ logs: [...ALL_LOGS, fake] });
    // The wallet is disconnected while its load waits for the head block.
    const answer = holdHead(wallet);
    const through = loadIndex(wallet);
    const own = ownRpc();
    const before = await loadIndex(own);
    assert.equal(before.state.listings["text:1:669"], undefined);
    assert.equal(own.counts.getLogs, RANGES);

    // What the wallet still answers does not replace this tab's index.
    answer(HEAD);
    assert.ok((await through).state.listings["text:1:669"]);
    const { state } = await loadIndex(own);
    assert.equal(state.listings["text:1:669"], undefined);
    assert.equal(own.counts.getLogs, RANGES + 1);
    assert.equal(storedBlock(data), HEAD);
});

test("a wallet's load that ends after ours does not replace this tab's index", async (t) => {
    const data = withStorage(t);
    const wallet = fakeProvider();
    const own = ownRpc();
    const answerHead = holdHead(wallet);
    // The wallet's scan starts while ours runs, and ends after it.
    own.failLogs = () => answerHead(HEAD);
    let walletScans;
    const walletScan = new Promise((resolve) => (walletScans = resolve));
    const { call } = own;
    own.call = async (...args) => {
        await walletScan;
        return call(...args);
    };
    let ours;
    const { getLogs } = wallet;
    wallet.getLogs = async (filter) => {
        walletScans();
        await ours;
        return getLogs(filter);
    };

    const through = loadIndex(wallet);
    ours = loadIndex(own);
    await ours;
    await through;

    // With no stored copy, only this tab's index saves reading each token's text.
    data.clear();
    const textReads = () =>
        own.calls.filter(({ fn }) => fn === "textURI").length;
    const before = textReads();
    assert.ok(before > 0);
    await loadIndex(own);
    assert.equal(textReads(), before);
});

test("a format that a replaced wallet's load reads does not get into our index", async (t) => {
    withStorage(t);
    const textUriCall = textIface.getSighash("textURI");
    const onTextUri = (provider, before) => {
        const { call } = provider;
        provider.call = async (tx, ...rest) => {
            if ((await tx.data).startsWith(textUriCall)) await before();
            return call(tx, ...rest);
        };
    };
    const own = ownRpc();
    const wallet = fakeProvider({ textUri: "data:text/html,<p>hi</p>" });
    const answerHead = holdHead(wallet);

    // Our index is kept, but its formats are still being read. Only now does the
    // wallet's node answer. It is behind, so its load starts from that index.
    let walletReads;
    const walletRead = new Promise((resolve) => (walletReads = resolve));
    onTextUri(own, () => {
        answerHead(HEAD - 1);
        return walletRead;
    });
    let ours;
    onTextUri(wallet, () => {
        walletReads();
        return ours;
    });
    const through = loadIndex(wallet);
    ours = loadIndex(own);
    await ours;
    assert.equal((await through).formats["text:1"], "text/html");

    const { formats } = await loadIndex(own);
    assert.equal(formats["text:1"], "text/markdown");
});

test("a wallet's load that ends during ours does not let a second scan start", async (t) => {
    withStorage(t);
    const own = ownRpc();
    let answerHead;
    const head = new Promise((resolve) => (answerHead = resolve));
    own.getBlockNumber = () => head;
    const through = loadIndex(fakeProvider());
    const ours = loadIndex(own);
    await through;
    const again = loadIndex(own);
    answerHead(HEAD);
    assert.equal(await again, await ours);
    assert.equal(own.counts.getLogs, RANGES);
});

test("nothing this tab knew is added to an index that another tab stored", async (t) => {
    const data = withStorage(t);
    await loadIndex(ownRpc({ head: HEAD + 1000 }));
    const later = data.get(STORED);
    data.clear();
    reset();

    const own = ownRpc();
    const before = await loadIndex(own);
    assert.equal(before.formats["text:1"], "text/markdown");
    data.set(STORED, later);
    own.head = HEAD + 1000;
    own.textUri = "data:text/html,<p>hi</p>";
    const after = await loadIndex(own);
    assert.equal(after.formats["text:1"], "text/html");
});

test("a wallet that switches chains before a receipt is read leaves the fee split unknown", async (t) => {
    withStorage(t);
    const wallet = fakeProvider();
    const { call } = wallet;
    wallet.call = async (...args) => {
        const answer = await call(...args);
        if (wallet.calls.at(-1).fn === "royaltyInfo") {
            wallet.receipt = async () => null;
            wallet.getNetwork = async () => {
                throw new Error("underlying network changed");
            };
        }
        return answer;
    };
    const { state } = await loadIndex(wallet);
    assert.equal(state.sales.length, 2);
    assert.deepEqual(state.settlements, {});
});

/** Two wallets one after the other. Only the first one's RPC has listing 670. */
const twoWallets = () => ({
    first: fakeProvider({ logs: [...ALL_LOGS, listedAt(HEAD - 1000, 670)] }),
    second: fakeProvider(),
    hasFirst: ({ state }) => "text:1:670" in state.listings,
});

test("a new wallet does not get the load that still runs through the one before", async (t) => {
    withStorage(t);
    const { first, second, hasFirst } = twoWallets();
    const answerHead = holdHead(first);
    const through = loadIndex(first);
    // Asked for by both pages at once, it is still one load.
    const next = loadIndex(second);
    assert.equal(await loadIndex(second), await next);
    assert.ok(!hasFirst(await next));
    assert.equal(second.counts.getLogs, RANGES);

    // What the first wallet still answers does not replace the second's index.
    answerHead(HEAD);
    assert.ok(hasFirst(await through));
    assert.ok(!hasFirst(await loadIndex(second)));
    assert.equal(second.counts.getLogs, RANGES + 1);
});

test("a new wallet does not get the logs of a scan that still runs through the one before", async (t) => {
    withStorage(t);
    const { first, second, hasFirst } = twoWallets();
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let started;
    const scanning = new Promise((resolve) => (started = resolve));
    const { getLogs } = first;
    first.getLogs = async (filter) => {
        started();
        await held;
        return getLogs(filter);
    };
    const through = loadIndex(first);
    await scanning;
    const next = loadIndex(second);
    release();
    assert.ok(hasFirst(await through));
    assert.ok(!hasFirst(await next));
    assert.equal(second.counts.getLogs, RANGES);
});

test("a new wallet does not continue the index read through the one before", async (t) => {
    withStorage(t);
    const { first, second, hasFirst } = twoWallets();
    assert.ok(hasFirst(await loadIndex(first)));
    // The same wallet does continue its own.
    assert.ok(hasFirst(await loadIndex(first)));
    assert.equal(first.counts.getLogs, RANGES + 1);

    assert.ok(!hasFirst(await loadIndex(second)));
    assert.equal(second.counts.getLogs, RANGES);
});

/** Item history and /activity/, for every contract. Resolves to all the logs. */
const readHistory = async (provider) => {
    const all = [];
    for (const [name, iface] of [
        ["marketplace", marketplaceIface],
        ["text", textIface],
        ["image", new ethers.utils.Interface(abi("ImageNFT"))],
    ]) {
        const { address, firstBlock } = fixture.contracts[name];
        const contract = new ethers.Contract(address, iface, provider);
        all.push(
            ...(await queryFilterChunked(contract, {}, firstBlock, provider.head))
        );
    }
    return all;
};
const lists = (logs, listingId) =>
    logs.some(({ args }) => String(args._listingId) === String(listingId));

test("item history through one wallet is not folded into another's index", async (t) => {
    withStorage(t);
    const { first, hasFirst } = twoWallets();
    // The second wallet's own extra listing, too old for a later scan to drop.
    const second = fakeProvider({
        logs: [...ALL_LOGS, listedAt(HEAD - 1000, 671, 8)],
    });
    await readHistory(first);
    const before = first.counts.getLogs;
    assert.ok(hasFirst(await loadIndex(first)));
    assert.equal(first.counts.getLogs, before + 1);

    second.head = HEAD + 10;
    const seen = await readHistory(second);
    assert.ok(lists(seen, 671));
    assert.ok(!lists(seen, 670));
    assert.ok(!hasFirst(await loadIndex(second)));
    first.head = HEAD + 20;
    const { state } = await loadIndex(first);
    assert.ok(hasFirst({ state }));
    assert.equal(state.listings["text:1:671"], undefined);
});

for (const answers of [true, false]) {
    test(`item history through our RPC neither shows nor waits for a wallet that ${answers ? "answers" : "never answers"}`, { timeout: 10000 }, async (t) => {
        withStorage(t);
        // Its extra listing is in the blocks that every scan reads again.
        const wallet = fakeProvider({
            logs: [...ALL_LOGS, listedAt(HEAD - 50, 670)],
        });
        const answerHead = holdHead(wallet);
        const { getLogs } = wallet;
        let asked;
        const scanning = new Promise((resolve) => (asked = resolve));
        wallet.getLogs = (filter) => {
            asked();
            return answers ? getLogs(filter) : new Promise(() => {});
        };
        // The marketplace waits for the wallet, and the visitor opens /activity/.
        const through = loadIndex(wallet);
        const own = ownRpc();
        await readHistory(own);
        const read = own.counts.getLogs;
        // The wallet's scan goes on from ours, and leaves ours as it was.
        answerHead(HEAD);
        await scanning;
        if (answers) {
            const { state } = await through;
            assert.ok(state.listings["text:1:670"]);
        }
        assert.ok(!lists(await readHistory(own), 670));
        assert.equal(own.counts.getLogs, read);
        if (answers) assert.equal(wallet.counts.getLogs, 1);
    });
}

test("logs read up to a head that was far too high are not used again", async (t) => {
    const tooFar = await textOf(t, withListing(83, HEAD + 500));
    const data = withStorage(t);
    data.set(STORED, tooFar);
    const logs = [...ALL_LOGS, listedAt(HEAD - 1000, 670)];
    const provider = ownRpc({ logs, head: HEAD + 500 });
    assert.ok(lists(await readHistory(provider), 670));

    // The RPC is back on the real chain, which never had that listing.
    logs.pop();
    provider.head = HEAD;
    const before = provider.counts.getLogs;
    const { state } = await loadIndex(provider);
    assert.equal(provider.counts.getLogs, before + RANGES);
    assert.equal(sourceOf(state), "chain");
    assert.equal(state.listings["text:1:670"], undefined);
    const { index } = JSON.parse(data.get(STORED));
    assert.equal(deserialize(index).listings["text:1:670"], undefined);
});

test("item history does not use logs read up to a head that was far too high", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS, listedAt(HEAD - 1000, 670)];
    const provider = ownRpc({ logs, head: HEAD + 129 });
    assert.ok(lists(await readHistory(provider), 670));
    const read = provider.counts.getLogs;
    logs.pop();
    // Up to 128 blocks, the node that answers now is the one that is behind.
    provider.head = HEAD + 1;
    await readHistory(provider);
    assert.equal(provider.counts.getLogs, read);
    provider.head = HEAD;
    assert.ok(!lists(await readHistory(provider), 670));
});

/** Our RPC through ethers' own provider class: only what the node answers is fake. */
function ethersRpc(options) {
    const node = fakeProvider(options);
    const provider = new ethers.providers.StaticJsonRpcProvider(
        "http://127.0.0.1:1",
        { chainId: 207, name: "vinu" }
    );
    provider.send = async (method, params) => {
        if (method === "eth_call") {
            const [tx, tag] = params;
            return node.call(tx, tag === "latest" ? tag : Number(tag));
        }
        if (method === "eth_getLogs") {
            const [{ address, fromBlock, toBlock }] = params;
            return node.getLogs({
                address,
                fromBlock: Number(fromBlock),
                toBlock: Number(toBlock),
            });
        }
        return node.send(method, params);
    };
    return { node, provider: paceProvider(provider, (send) => send()) };
}

test("a head that falls back is seen, though ethers remembers the higher one", async (t) => {
    const data = withStorage(t);
    const logs = [...ALL_LOGS, listedAt(HEAD - 1000, 83)];
    const { node, provider } = ethersRpc({ logs, head: HEAD + 200 });
    assert.equal(sourceOf((await loadIndex(provider)).state), 83);
    // Now ethers' own answer stays at HEAD + 200 or above.
    assert.equal(await provider.getBlockNumber(), HEAD + 200);

    logs.pop();
    node.head = HEAD;
    assert.equal(await provider.getBlockNumber(), HEAD + 200);
    const { state, headBlock } = await loadIndex(provider);
    assert.equal(headBlock, HEAD);
    assert.equal(sourceOf(state), "chain");
    assert.equal(storedBlock(data), HEAD);

    // Item history and /activity/ go to the same head.
    const contract = new ethers.Contract(
        MARKETPLACE,
        marketplaceIface,
        provider
    );
    const { firstBlock } = fixture.contracts.marketplace;
    assert.equal(
        await scanToHead([{ contract, fromBlock: firstBlock }]),
        HEAD
    );
});

/**
 * Give `heads`, one for each read of the head, then the last one for good. A scan of
 * the whole chain reads it before and after it gets its turn, then before its last
 * range.
 */
const headsOf = (provider, heads) => {
    const left = [...heads];
    provider.getBlockNumber = async () => {
        provider.head = left.length > 1 ? left.shift() : left[0];
        return provider.head;
    };
};

test("a scan up to a head that was far too high is not kept, and runs again", async (t) => {
    const data = withStorage(t);
    // Not on the chain yet when the RPC first claims to be past it.
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs });
    headsOf(provider, [HEAD + 1000, HEAD + 1000, HEAD]);
    const { state, headBlock } = await loadIndex(provider);
    assert.equal(headBlock, HEAD);
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.equal(storedBlock(data), HEAD);
    // The last range is not asked for without the chain being there.
    assert.equal(provider.counts.getLogs, 2 * RANGES - 1);

    logs.push(listedAt(HEAD + 500, 81));
    headsOf(provider, [HEAD + 900]);
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

test("nodes up to 128 blocks apart do not reject a scan, and nothing is missed", async (t) => {
    for (const [behind, kept] of [
        [3, true],
        [128, true],
        [129, false],
    ]) {
        const data = withStorage(t);
        reset();
        const logs = [...ALL_LOGS];
        const provider = ownRpc({ logs });
        headsOf(provider, [HEAD, HEAD, HEAD - behind]);
        const { state } = await loadIndex(provider);
        const reached = kept ? HEAD : HEAD - behind;
        assert.equal(state.lastIndexedBlock, reached, `${behind} behind`);
        assert.equal(storedBlock(data), reached, `${behind} behind`);
        assert.equal(provider.counts.getLogs, kept ? RANGES : 2 * RANGES - 1);

        // What the node that is behind did not have yet comes with the next load.
        logs.push(listedAt(HEAD - behind + 1, 81));
        headsOf(provider, [HEAD + 1]);
        assert.equal(sourceOf((await loadIndex(provider)).state), 81);
    }
});

test("a chain that grows during the scan does not reject it", async (t) => {
    withStorage(t);
    const provider = ownRpc();
    headsOf(provider, [HEAD, HEAD, HEAD + 1000]);
    const { headBlock } = await loadIndex(provider);
    assert.equal(headBlock, HEAD);
    assert.equal(provider.counts.getLogs, RANGES);
});

test("a head that is too high before every scan ends in an error, and leaves the index as it was", async (t) => {
    const data = withStorage(t);
    const provider = ownRpc();
    await loadIndex(provider);
    const stored = data.get(STORED);
    const before = provider.counts.getLogs;

    // Within reach of the stored index each time, and too high for the scan.
    const up = HEAD + 129;
    let reads = 0;
    provider.getBlockNumber = async () => (reads++ % 2 === 0 ? up : HEAD);
    await assert.rejects(loadIndex(provider), {
        message:
            "The RPC's block height went back, so the events could not be read. Try again in a minute.",
    });
    assert.equal(reads, 6, "three scans at most");
    assert.equal(provider.counts.getLogs, before);
    assert.equal(data.get(STORED), stored);

    headsOf(provider, [HEAD]);
    assert.equal((await loadIndex(provider)).state.lastIndexedBlock, HEAD);
    assert.equal(provider.counts.getLogs, before + 1);
});

test("a scan whose head cannot be checked fails, and stores nothing, but need not start again", async (t) => {
    t.mock.method(console, "error", () => {});
    const data = withStorage(t);
    // In the last range.
    const logs = [...ALL_LOGS, listedAt(HEAD - 50000, 81)];
    const provider = fakeProvider({ logs });
    let checks = 0;
    provider.getBlockNumber = async () => {
        if (provider.counts.getLogs < RANGES - 1) return HEAD;
        checks += 1;
        throw maskedThrottle();
    };
    // As the real one does, it sends each call up to three times.
    paceProvider(provider, (send) => send());
    await assert.rejects(loadIndex(provider), { message: INDEX_BUSY });
    assert.equal(checks, 3);
    assert.equal(provider.counts.getLogs, RANGES - 1);
    assert.equal(JSON.parse(data.get(STORED)).index, undefined);

    // The next load asks for the end alone, and shows the same as a whole scan.
    provider.getBlockNumber = async () => HEAD;
    const { state } = await loadIndex(provider);
    assert.ok(provider.counts.getLogs <= RANGES + 1);
    assert.equal(storedBlock(data), HEAD);
    reset();
    data.clear();
    const whole = await loadIndex(ownRpc({ logs }));
    assert.equal(sourceOf(state), 81);
    assert.deepEqual(comparable(state), comparable(whole.state));
});

test("what was read up to a false head is not used once the chain has grown, if that head was not checked", async (t) => {
    t.mock.method(console, "error", () => {});
    const falseHead = HEAD + 100301;
    // The heads that later reads are given: a load's, or first another page's.
    for (const [loadedAt, readAt] of [
        [HEAD + 400, null],
        [falseHead + 10, HEAD + 400],
    ]) {
        withStorage(t);
        const logs = [...ALL_LOGS];
        // Its last range starts past the end of the chain.
        const provider = ownRpc({ logs, head: falseHead });
        const { getBlockNumber } = provider;
        provider.getBlockNumber = async () => {
            if (provider.counts.getLogs > RANGES - 1) throw maskedThrottle();
            return provider.head;
        };
        await assert.rejects(loadIndex(provider), { message: INDEX_BUSY });
        assert.ok(provider.counts.getLogs >= RANGES);

        provider.getBlockNumber = getBlockNumber;
        logs.push(listedAt(HEAD + 10, 81));
        if (readAt) {
            provider.head = readAt;
            await readHead(provider);
        }
        provider.head = loadedAt;
        assert.equal(sourceOf((await loadIndex(provider)).state), 81);
        provider.head = loadedAt + 5000;
        assert.equal(sourceOf((await loadIndex(provider)).state), 81);
    }
});

test("what was read is kept also when another page waits for the same scan", async (t) => {
    t.mock.method(console, "error", () => {});
    withStorage(t);
    const provider = ownRpc();
    const { getLogs } = provider;
    let history;
    provider.getLogs = (filter) => {
        history ??= assert.rejects(scanToHead([marketplaceTo(provider)]));
        return getLogs(filter);
    };
    provider.failLogs = (from) =>
        from >= HEAD - 100000 ? maskedThrottle() : null;
    await assert.rejects(loadIndex(provider), { message: INDEX_BUSY });
    await history;

    provider.failLogs = () => null;
    const before = provider.counts.getLogs;
    const { state } = await loadIndex(provider);
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.ok(provider.counts.getLogs - before <= 2);
});

test("a lower head seen after the last range rejects the index, until it is shown", async (t) => {
    for (const when of [
        "creators are read",
        "it is stored",
        "the store is slow to open",
        "formats are read",
    ]) {
        withStorage(t);
        const falseHead = HEAD + 1000;
        const logs = [...ALL_LOGS];
        const provider = ownRpc({ logs, head: falseHead });
        let fellBack = false;
        // Another page reads a lower head. Then the chain reaches the false one.
        const fallBack = async () => {
            fellBack = true;
            provider.head = HEAD;
            await readHead(provider);
            logs.push(listedAt(HEAD + 10, 81));
            provider.head = falseHead;
        };
        const { call } = provider;
        const { indexedDB } = globalThis;
        const { open } = indexedDB;
        const read = { "creators are read": "authorOf", "formats are read": "textURI" }[when];
        if (read) {
            const selector = textIface.getSighash(read);
            provider.call = async (...args) => {
                if (!fellBack && args[0].data.startsWith(selector)) await fallBack();
                return call(...args);
            };
        } else {
            indexedDB.open = () => {
                if (!fellBack && provider.counts.getLogs >= RANGES) {
                    // Before the copy is there, or only after the store was looked at.
                    const isSlow = when === "the store is slow to open";
                    const release = indexedDB.hold(isSlow ? "open" : "commit");
                    fallBack()
                        .then(() => isSlow && pause())
                        .then(release);
                }
                return open();
            };
        }
        const { state } = await loadIndex(provider);
        assert.ok(fellBack, when);
        assert.equal(sourceOf(state), 81, when);

        // So does a reload.
        reset();
        assert.equal(sourceOf((await loadIndex(provider)).state), 81, when);
    }
});

test("a lower head from a wallet's node leaves the index that ours builds alone", async (t) => {
    const data = withStorage(t);
    const provider = ownRpc();
    const { call } = provider;
    let read;
    provider.call = async (...args) => {
        read ??= readHead(fakeProvider({ head: HEAD - 1000 }));
        await read;
        return call(...args);
    };
    await loadIndex(provider);
    assert.equal(await read, HEAD - 1000);
    assert.equal(storedBlock(data), HEAD);
    assert.equal(provider.counts.getLogs, RANGES);
});

test("a tab whose node is behind does not take back an index that a lower head rejected", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS];
    // The receipts are asked for again by each load.
    const provider = ownRpc({ logs, failReceipts: true });
    await loadIndex(provider);
    provider.head = HEAD - 100;
    const { receipt } = provider;
    let fellBack = false;
    provider.receipt = async (hash) => {
        if (!fellBack) {
            fellBack = true;
            provider.head = HEAD - 200;
            await readHead(provider);
            logs.push(listedAt(HEAD - 150, 81));
            provider.head = HEAD + 1;
        }
        return receipt(hash);
    };
    const { state } = await loadIndex(provider);
    assert.ok(fellBack);
    assert.equal(sourceOf(state), 81);
});

const FALSE_HEAD = HEAD + 1000;
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

/** `/activity/`'s scan of all three contracts. */
const allTo = (provider) =>
    ["marketplace", "text", "image"].map((name) => ({
        contract: new ethers.Contract(
            fixture.contracts[name].address,
            { marketplace: marketplaceIface, text: textIface }[name] ??
                new ethers.utils.Interface(abi("ImageNFT")),
            provider
        ),
        fromBlock: fixture.contracts[name].firstBlock,
    }));

/** The chain reaches the false head, with a listing that no scan up to it saw. */
function catchUp(logs, ...providers) {
    logs.push(listedAt(HEAD + 500, 81));
    providers.forEach((provider) => (provider.head = FALSE_HEAD + 5));
}

test("a tab follows what another one rejected, once", async (t) => {
    const data = withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    await loadIndex(provider);
    // The other tab: this one never sees the lower head.
    await rejectStored(HEAD);
    assert.equal(kindOf(data), "mark");

    catchUp(logs, provider);
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
    assert.equal(provider.counts.getLogs, 2 * RANGES);
    await loadIndex(provider);
    assert.equal(provider.counts.getLogs, 2 * RANGES + 1);
    await scanToHead([marketplaceTo(provider)]);
    assert.ok(provider.counts.getLogs <= 2 * RANGES + 2);
});

test("a tab does not follow its own rejection later", async (t) => {
    withStorage(t);
    const provider = ownRpc({ head: FALSE_HEAD });
    await loadIndex(provider);
    provider.head = HEAD;
    await readHead(provider);
    await pause();
    provider.head = FALSE_HEAD + 5;
    await scanContracts(allTo(provider), FALSE_HEAD + 5);
    const before = provider.counts.getLogs;
    await loadIndex(provider);
    assert.ok(provider.counts.getLogs <= before + 1);
});

test("a tab with logs alone rejects what is stored too", async (t) => {
    const another = await textOf(t, withListing(82, FALSE_HEAD));
    const data = withStorage(t);
    data.set(STORED, another);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    await scanContracts(allTo(provider), FALSE_HEAD);
    provider.head = HEAD;
    await readHead(provider);
    catchUp(logs, provider);
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

test("a stored index that a new tab starts from is rejected by the check of its scan", async (t) => {
    t.mock.method(console, "error", () => {});
    // Then the RPC refuses the next read of the head, or is back at the false one.
    for (const isRefused of [true, false]) {
        const data = withStorage(t);
        const logs = [...ALL_LOGS];
        const provider = ownRpc({ logs, head: FALSE_HEAD });
        await loadIndex(provider);
        reset();
        let reads = 0;
        provider.getBlockNumber = async () => {
            reads += 1;
            if (reads === 1) return FALSE_HEAD + 5;
            if (reads === 2) return HEAD + 20;
            if (isRefused) throw maskedThrottle();
            if (reads === 3) catchUp(logs, provider);
            return provider.head;
        };
        if (isRefused) {
            await assert.rejects(loadIndex(provider), { message: INDEX_BUSY });
            assert.equal(kindOf(data), "mark");
            provider.getBlockNumber = async () => provider.head;
            catchUp(logs, provider);
        }
        assert.equal(sourceOf((await loadIndex(provider)).state), 81);
        reset();
        assert.equal(sourceOf((await loadIndex(provider)).state), 81);
    }
});

test("a load waits until what was rejected is gone from the store", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    await loadIndex(provider);
    const release = globalThis.indexedDB.hold("open");
    provider.head = HEAD;
    await readHead(provider);
    catchUp(logs, provider);
    pause().then(release);
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

test("a rejection that cannot be read is ignored", async (t) => {
    const data = withStorage(t);
    const id = `0x${"1".repeat(32)}`;
    for (const text of [
        "broken",
        JSON.stringify({ id, head: "1" }),
        JSON.stringify({ id: "1", head: 1 }),
    ]) {
        data.set("rejected", text);
        assert.equal((await readStoredIndex(true)).rejection, undefined);
    }
});

test("a tab that rejects follows a rejection it had not seen", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    await loadIndex(provider);
    await rejectStored(HEAD);
    catchUp(logs, provider);
    // It finds another false head, further up, before it loads the index again.
    provider.head = FALSE_HEAD + 5000;
    await scanContracts(allTo(provider), FALSE_HEAD + 5000);
    provider.head = FALSE_HEAD + 5;
    await readHead(provider);
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

test("of two rejections the lower one counts", async (t) => {
    withStorage(t);
    await rejectStored(HEAD);
    await rejectStored(HEAD + 5000);
    assert.equal((await readStoredIndex(true)).rejection.head, HEAD);
    await rejectStored(HEAD - 7);
    assert.equal((await readStoredIndex(true)).rejection.head, HEAD - 7);
});

test("a lower head rejects also what another tab has stored since", async (t) => {
    const another = await textOf(t, withListing(82, FALSE_HEAD + 5));
    const data = withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    await loadIndex(provider);
    data.set(STORED, another);
    provider.head = HEAD;
    await scanToHead([marketplaceTo(provider)]);
    catchUp(logs, provider);
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

test("an index that could not be deleted is not used again", async (t) => {
    const data = withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    await loadIndex(provider);
    globalThis.indexedDB.fail = "write";
    provider.head = HEAD;
    await scanToHead([marketplaceTo(provider)]);
    catchUp(logs, provider);
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
    assert.equal(storedBlock(data), FALSE_HEAD);
});

test("without room for a rejection the index is deleted all the same", async (t) => {
    const data = withStorage(t);
    const provider = ownRpc({ head: FALSE_HEAD });
    await loadIndex(provider);
    globalThis.indexedDB.fail = "put";
    await rejectStored(HEAD);
    assert.equal(kindOf(data), "nothing");
});

test("a wallet's logs that were built on ours are rejected with them", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    const wallet = fakeProvider({ logs, head: FALSE_HEAD });
    await scanContracts(allTo(provider), FALSE_HEAD);
    await loadIndex(wallet);
    assert.equal(wallet.counts.getLogs, 1);

    provider.head = HEAD;
    await readHead(provider);
    catchUp(logs, provider, wallet);
    assert.equal(sourceOf((await loadIndex(wallet)).state), 81);
});

test("a wallet's load does not go on from an index rejected while it waited for its head", async (t) => {
    const data = withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: FALSE_HEAD });
    await loadIndex(provider);
    reset();
    const wallet = fakeProvider({ logs, head: FALSE_HEAD });
    const { getBlockNumber } = wallet;
    let fellBack = false;
    wallet.getBlockNumber = async () => {
        if (!fellBack) {
            fellBack = true;
            provider.head = HEAD;
            await readHead(provider);
            catchUp(logs, provider, wallet);
        }
        return getBlockNumber();
    };
    assert.equal(sourceOf((await loadIndex(wallet)).state), 81);
    assert.equal(kindOf(data), "mark");
});

test("a wallet's scan goes on from what ours had read when it failed", async (t) => {
    withStorage(t);
    const provider = ownRpc();
    provider.failLogs = (from) =>
        from >= HEAD - 100000 ? maskedThrottle() : null;
    const wallet = fakeProvider();
    const ours = assert.rejects(scanContracts(allTo(provider), HEAD));
    const { state } = await loadIndex(wallet);
    await ours;
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.ok(wallet.counts.getLogs <= 2);
});

test("a wallet's scan prefers its own logs to fewer of ours", async () => {
    reset();
    const provider = ownRpc();
    provider.failLogs = (from) =>
        from >= HEAD - 100000 ? maskedThrottle() : null;
    const wallet = fakeProvider();
    await scanContracts(allTo(wallet), HEAD - 10);
    const ours = assert.rejects(scanContracts(allTo(provider), HEAD));
    await scanContracts(allTo(wallet), HEAD);
    await ours;
    assert.equal(wallet.counts.getLogs, RANGES + 1);
});

test("a wallet's scan does not wait for a second scan of ours after one failed", async () => {
    reset();
    const provider = ownRpc();
    provider.failLogs = () => maskedThrottle();
    const wallet = fakeProvider();
    const first = assert.rejects(scanContracts(allTo(provider), HEAD));
    const scan = scanContracts(allTo(wallet), HEAD);
    const second = assert.rejects(scanContracts(allTo(provider), HEAD + 1));
    await scan;
    await Promise.all([first, second]);
    assert.equal(wallet.counts.getLogs, RANGES);
});

test("a head from before the contracts is no answer", async (t) => {
    t.mock.method(console, "error", () => {});
    const data = withStorage(t);
    const provider = ownRpc();
    await loadIndex(provider);
    const stored = data.get(STORED);
    assert.equal(
        await readHead(fakeProvider({ head: FIRST_BLOCK })),
        FIRST_BLOCK
    );
    provider.head = FIRST_BLOCK - 1;
    await assert.rejects(loadIndex(provider), { message: INDEX_BUSY });
    assert.equal(data.get(STORED), stored);
    provider.head = HEAD;
    await loadIndex(provider);
    assert.equal(provider.counts.getLogs, RANGES + 1);
});

test("a scan whose last range fails need not start again either, one that fails earlier does", async (t) => {
    t.mock.method(console, "error", () => {});
    for (const [fails, more] of [
        [(from) => from > HEAD - 100001, 2],
        [(from) => from === FIRST_BLOCK, RANGES],
    ]) {
        withStorage(t);
        const logs = [...ALL_LOGS, listedAt(HEAD - 50000, 81)];
        const provider = ownRpc({ logs });
        provider.failLogs = (from) => (fails(from) ? maskedThrottle() : null);
        await assert.rejects(loadIndex(provider), { message: INDEX_BUSY });
        provider.failLogs = () => null;
        const before = provider.counts.getLogs;
        assert.equal(sourceOf((await loadIndex(provider)).state), 81);
        assert.ok(provider.counts.getLogs - before <= more);
        assert.ok(provider.counts.getLogs - before > more - 2);
    }
});

test("the chain is known to be there before the last range is asked for", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs });
    const falseHead = HEAD + 140;
    let reads = 0;
    provider.getBlockNumber = async () =>
        ++reads <= 2 ? falseHead : provider.head;
    // The chain comes near the false head just after the last range was answered.
    const { getLogs } = provider;
    provider.getLogs = async (filter) => {
        const answer = await getLogs(filter);
        if (filter.toBlock === falseHead) {
            logs.push(listedAt(HEAD + 10, 81));
            provider.head = HEAD + 12;
        }
        return answer;
    };
    await loadIndex(provider);
    if (logs.length === ALL_LOGS.length) logs.push(listedAt(HEAD + 10, 81));
    provider.head = HEAD + 145;
    await loadIndex(provider);
    provider.head = HEAD + 5000;
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

test("a false head just past the end of a range hides nothing, though the chain grows during the scan", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs });
    // Counted from the first block, a range would end 6 blocks below this head.
    const edge = FIRST_BLOCK + RANGES * 100001;
    const falseHead = edge + 5;
    let head = edge - 150;
    let reads = 0;
    provider.getBlockNumber = async () => (++reads <= 2 ? falseHead : head);
    // The chain grows by 27 blocks, one of them with a listing, once every range
    // before the last one has been answered.
    const { getLogs } = provider;
    provider.getLogs = async (filter) => {
        const answer = await getLogs(filter);
        if (provider.counts.getLogs === RANGES) {
            logs.push(listedAt(edge - 135, 81));
            head = falseHead - 128;
        }
        return answer;
    };
    await loadIndex(provider);
    assert.equal(logs.length, ALL_LOGS.length + 1);
    head = edge + 5000;
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

/** The scan of item history and `/activity/`, for the marketplace alone. */
const marketplaceTo = (provider) => ({
    contract: new ethers.Contract(MARKETPLACE, marketplaceIface, provider),
    fromBlock: fixture.contracts.marketplace.firstBlock,
});

test("item history repeats a scan up to a false head, and shows each event once", async () => {
    reset();
    const provider = ownRpc();
    headsOf(provider, [HEAD + 1000, HEAD]);
    const target = marketplaceTo(provider);
    assert.equal(await scanToHead([target]), HEAD);
    const events = await queryFilterChunked(
        target.contract,
        {},
        target.fromBlock,
        HEAD
    );
    const own = ALL_LOGS.filter(
        ({ address }) => address === MARKETPLACE.toLowerCase()
    );
    assert.deepEqual(
        events.map((e) => `${e.transactionHash}:${e.logIndex}`).sort(),
        own.map((e) => `${e.transactionHash}:${e.logIndex}`).sort()
    );
});

test("item history gives up after three false heads", async () => {
    reset();
    const provider = ownRpc();
    let reads = 0;
    provider.getBlockNumber = async () =>
        reads++ % 2 === 0 ? HEAD + 1000 : HEAD;
    await assert.rejects(scanToHead([marketplaceTo(provider)]), {
        headFellBack: true,
    });
    assert.equal(reads, 6);
});

test("a false head is not repeated when the RPC refuses the scan", async () => {
    reset();
    const provider = ownRpc();
    let reads = 0;
    provider.getBlockNumber = async () => {
        reads += 1;
        return HEAD;
    };
    provider.failLogs = () => new Error("refused");
    await assert.rejects(scanToHead([marketplaceTo(provider)]), {
        message: "refused",
    });
    assert.equal(reads, 1);
});

test("a lower head that only item history sees rejects the index, here and in the store", async (t) => {
    const data = withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs, head: HEAD + 1000 });
    await loadIndex(provider);
    assert.equal(storedBlock(data), HEAD + 1000);

    provider.head = HEAD + 1;
    await scanToHead([marketplaceTo(provider)]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(JSON.parse(data.get(STORED)).index, undefined);

    logs.push(listedAt(HEAD + 500, 81));
    provider.head = HEAD + 1001;
    assert.equal(sourceOf((await loadIndex(provider)).state), 81);
});

test("a lower head that another read is given during the last range counts too", async (t) => {
    const data = withStorage(t);
    const provider = ownRpc();
    const falseHead = HEAD + 1000;
    provider.head = falseHead;
    const { getLogs } = provider;
    provider.getLogs = async (filter) => {
        const answer = await getLogs(filter);
        if (filter.toBlock === falseHead) {
            provider.head = HEAD;
            await readHead(provider);
        }
        return answer;
    };
    assert.equal((await loadIndex(provider)).state.lastIndexedBlock, HEAD);
    assert.equal(storedBlock(data), HEAD);
});

test("a scan that must start again after a false head takes a turn", async (t) => {
    withStorage(t);
    const turns = withTurns(t);
    const provider = ownRpc({ head: HEAD + 1000 });
    await loadIndex(provider);
    assert.equal(turns.granted, 1);
    headsOf(provider, [HEAD + 1000, HEAD]);
    const { state } = await loadIndex(provider);
    assert.equal(state.lastIndexedBlock, HEAD);
    assert.equal(turns.granted, 2);
});

test("a head from a wallet that has switched chains is not used", async () => {
    const wallet = fakeProvider();
    assert.equal(await readHead(wallet), HEAD);
    wallet.getNetwork = async () => {
        throw new Error("underlying network changed");
    };
    await assert.rejects(readHead(wallet), /network changed/);
});

test("filters through one wallet share one scan while ours runs", async () => {
    reset();
    const own = ownRpc();
    const { getLogs } = own;
    let release;
    const held = new Promise((resolve) => (release = resolve));
    own.getLogs = async (filter) => {
        await held;
        return getLogs(filter);
    };
    const ours = scanToHead([marketplaceTo(own)]);
    await new Promise((resolve) => setImmediate(resolve));
    const wallet = fakeProvider();
    const { contract, fromBlock } = marketplaceTo(wallet);
    const filters = Array.from({ length: 9 }, () =>
        queryFilterChunked(contract, {}, fromBlock, HEAD)
    );
    release();
    await ours;
    await Promise.all(filters);
    assert.equal(wallet.counts.getLogs, 1);
});

test("an index rejected as too far past the head stays rejected once the chain has caught up", async (t) => {
    const data = withStorage(t);
    const logs = [...ALL_LOGS, listedAt(HEAD - 1000, 83)];
    const provider = ownRpc({ logs, head: HEAD + 130 });
    assert.equal(sourceOf((await loadIndex(provider)).state), 83);

    // The RPC is back on the real chain, but refuses the scan.
    logs.pop();
    provider.head = HEAD;
    provider.failLogs = () => new Error("refused");
    await assert.rejects(loadIndex(provider));
    provider.failLogs = () => null;
    for (const head of [HEAD + 2, HEAD + 131]) {
        provider.head = head;
        const { state } = await loadIndex(provider);
        assert.equal(sourceOf(state), "chain", `at ${head - HEAD}`);
        const { index } = JSON.parse(data.get(STORED));
        assert.equal(sourceOf(deserialize(index)), "chain");
    }
});

test("an index read through a wallet that was too far past its head is not used again", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS, listedAt(HEAD - 1000, 83)];
    const wallet = fakeProvider({ logs, head: HEAD + 130 });
    assert.equal(sourceOf((await loadIndex(wallet)).state), 83);
    logs.pop();
    wallet.head = HEAD;
    wallet.failLogs = () => new Error("refused");
    await assert.rejects(loadIndex(wallet));
    wallet.failLogs = () => null;
    wallet.head = HEAD + 2;
    assert.equal(sourceOf((await loadIndex(wallet)).state), "chain");
});

test("item history does not use logs from a false head that the index has seen through", async (t) => {
    withStorage(t);
    const logs = [...ALL_LOGS];
    const provider = ownRpc({ logs });
    await loadIndex(provider);
    logs.push(listedAt(HEAD - 50, 670));
    provider.head = HEAD + 500;
    assert.ok(lists(await readHistory(provider), 670));
    provider.head = HEAD + 501;
    provider.failLogs = () => new Error("refused");
    await assert.rejects(readHistory(provider));
    provider.failLogs = () => null;

    logs.pop();
    provider.head = HEAD + 1;
    await loadIndex(provider);
    provider.head = HEAD + 5;
    await loadIndex(provider);
    // The chain has caught up, so by its head alone the false one looks right.
    provider.head = HEAD + 400;
    await loadIndex(provider);
    assert.ok(!lists(await readHistory(provider), 670));
});

test("a wallet's load goes on by itself when the scan of ours it waits for fails", async (t) => {
    const index = async (wallet) =>
        assert.equal((await loadIndex(wallet)).state.lastIndexedBlock, HEAD);
    const history = async (wallet) =>
        assert.equal((await readHistory(wallet)).length, ALL_LOGS.length);
    // From the start, or from what the wallet has read itself. History reads each
    // of the three contracts by itself.
    for (const [read, readBefore, ranges, refuses] of [
        [index, false, RANGES],
        [index, true, 1],
        [index, true, 1, "its own RPC refuses at first"],
        [history, true, 3],
    ]) {
        withStorage(t);
        reset();
        const wallet = fakeProvider({ head: HEAD - 10 });
        if (readBefore) await readHistory(wallet);
        wallet.head = HEAD;
        const before = wallet.counts.getLogs;

        const own = ownRpc();
        const { getLogs } = own;
        let fail;
        const failed = new Promise((resolve) => (fail = resolve));
        own.getLogs = async (filter) => {
            await failed;
            await getLogs(filter);
            throw new Error("refused");
        };
        const contracts = Object.values(fixture.contracts).map(
            ({ address, firstBlock }) => ({
                contract: new ethers.Contract(address, textIface, own),
                fromBlock: firstBlock,
            })
        );
        const ours = assert.rejects(scanContracts(contracts, HEAD), {
            message: "refused",
        });
        const through = read(wallet);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(wallet.counts.getLogs, before, "it waits for ours");
        if (refuses) wallet.failLogs = () => new Error("refused too");
        fail();
        await ours;
        if (refuses) {
            // What it read before is still used after that.
            await assert.rejects(through, { message: "refused too" });
            wallet.failLogs = () => null;
            wallet.counts.getLogs = before;
            await read(wallet);
        }
        if (!refuses) await through;
        assert.equal(wallet.counts.getLogs - before, ranges);
    }
});

test("a wallet with all the logs it needs does not wait for a scan of ours", { timeout: 10000 }, async (t) => {
    withStorage(t);
    const wallet = fakeProvider();
    await readHistory(wallet);
    const read = wallet.counts.getLogs;
    const own = ownRpc();
    own.getLogs = () => new Promise(() => {});
    readHistory(own);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await readHistory(wallet)).length, ALL_LOGS.length);
    assert.equal(wallet.counts.getLogs, read);
});

test("a wallet whose node is far behind leaves the logs of our RPC alone", async () => {
    // No storage, so only the logs save our next load a full scan.
    reset();
    const own = ownRpc();
    await loadIndex(own);
    const wallet = fakeProvider({ head: HEAD - 1000 });
    const { state } = await loadIndex(wallet);
    assert.equal(state.lastIndexedBlock, HEAD - 1000);
    assert.equal((await loadIndex(own)).state.lastIndexedBlock, HEAD);
    assert.equal(own.counts.getLogs, RANGES + 1);
});

test("a wallet whose node is far behind does not drop our index", async () => {
    reset();
    const own = ownRpc();
    await loadIndex(own);
    const calls = own.counts.call;
    const wallet = fakeProvider({
        head: HEAD - 1000,
        failLogs: () => new Error("refused"),
    });
    await assert.rejects(loadIndex(wallet), { message: "refused" });
    // Without it, our next load would read each creator and text again.
    await loadIndex(own);
    assert.equal(own.counts.call, calls);
});

test("an account switch costs one range once our RPC has read the logs", async (t) => {
    withStorage(t);
    await readHistory(ownRpc());
    // Each account change makes a new provider for the same wallet.
    for (const wallet of [fakeProvider(), fakeProvider()]) {
        await loadIndex(wallet);
        assert.equal(wallet.counts.getLogs, 1);
        // Once its own logs go further than ours, it reads nothing twice.
        wallet.head = HEAD + 10;
        await readHistory(wallet);
        const read = wallet.counts.getLogs;
        await readHistory(wallet);
        assert.equal(wallet.counts.getLogs, read);
    }
});

test("connecting a wallet during a load shares that load", async (t) => {
    withStorage(t);
    const own = loadIndex(ownRpc());
    const wallet = fakeProvider();
    assert.equal(await loadIndex(wallet), await own);
    assert.equal(wallet.counts.getLogs, 0);
});

test("item history read through a wallet does not make the next load scan from the start", async (t) => {
    withStorage(t);
    const own = ownRpc();
    await loadIndex(own);
    const { address, firstBlock } = fixture.contracts.text;
    const wallet = fakeProvider({ head: HEAD + 10 });
    const text = new ethers.Contract(address, textIface, wallet);
    await queryFilterChunked(text, {}, firstBlock, HEAD + 10);
    own.head = HEAD + 20;
    await loadIndex(own);
    assert.equal(own.counts.getLogs, RANGES + 1);
});

/** Web Locks for one tab whose lock a test can take away. */
function withTurns(t) {
    const turns = { granted: 0, rob: null, heardAt: [] };
    const define = (name, value) => setGlobal(t, name, value);
    define("navigator", {
        locks: {
            request: (name, options, run) =>
                new Promise((resolve, reject) => {
                    if (options.ifAvailable) {
                        // The tab that robbed this one has it.
                        resolve(run(null));
                        return;
                    }
                    turns.granted += 1;
                    turns.rob = () =>
                        reject(new DOMException("stolen", "AbortError"));
                    run({ name }).then(resolve, reject);
                }),
        },
    });
    define(
        "BroadcastChannel",
        class {
            postMessage() {
                turns.heardAt.push(Date.now());
            }
            close() {}
        }
    );
    define("document", {
        visibilityState: "visible",
        addEventListener() {},
        removeEventListener() {},
    });
    return turns;
}

test("only a long scan through our own RPC waits for a turn", async (t) => {
    withStorage(t);
    const turns = withTurns(t);
    await loadIndex(ownRpc());
    assert.equal(turns.granted, 1);
    reset();
    await loadIndex(ownRpc({ head: HEAD + 300000 }));
    assert.equal(turns.granted, 1, "four ranges");
    reset();
    await loadIndex(ownRpc({ head: HEAD + 700000 }));
    assert.equal(turns.granted, 2, "five ranges");

    withStorage(t);
    const walletTurns = withTurns(t);
    await loadIndex(fakeProvider());
    assert.equal(walletTurns.granted, 0, "a wallet has a limit of its own");
});

for (const thiefStored of [true, false]) {
    const next = thiefStored ? "uses the stored index" : "scans again";
    // If the next turn did wait, nothing would release the calls that hang.
    test(`a tab whose scan was taken over keeps nothing of it, and ${next} on its next turn`, { timeout: 20000 }, async (t) => {
        const data = withStorage(t);
        await loadIndex(ownRpc());
        const stored = data.get(STORED);
        data.clear();
        reset();

        const turns = withTurns(t);
        const provider = ownRpc();
        const { send } = provider;
        let sent = 0;
        let release;
        const released = new Promise((resolve) => (release = resolve));
        // Every call that runs when the tab is robbed hangs until the end of the
        // test, so none of them can tell the scan.
        const sentWhenRobbed = 10 + SCAN_CONCURRENCY;
        provider.send = async (...args) => {
            sent += 1;
            if (sent === sentWhenRobbed) {
                setImmediate(() => {
                    if (thiefStored) data.set(STORED, stored);
                    turns.rob();
                });
            }
            if (sent > 10 && sent <= sentWhenRobbed) await released;
            return send(...args);
        };

        // It ends although those calls are still out.
        const { state } = await loadIndex(provider);
        assert.equal(turns.granted, 2);
        assert.equal(state.lastIndexedBlock, HEAD);
        assert.equal(Object.keys(state.events).length, 15);
        const again = sent - sentWhenRobbed;
        const needed = thiefStored ? 1 : RANGES;
        assert.ok(again >= needed && again < needed + 10, `${again} calls`);

        const kept = data.get(STORED);
        release();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(data.get(STORED), kept);
    });
}

for (const thiefStored of [true, false]) {
    const what = thiefStored ? "stored the index" : "stored nothing";
    test(`history keeps the logs it waits for when a tab that ${what} takes over`, async (t) => {
        const data = withStorage(t);
        await loadIndex(ownRpc());
        const stored = data.get(STORED);
        data.clear();
        reset();

        const turns = withTurns(t);
        const provider = ownRpc();
        let history;
        const targets = [
            ["marketplace", "Marketplace"],
            ["text", "TextNFT"],
            ["image", "ImageNFT"],
        ].map(([name, file]) => ({
            contract: new ethers.Contract(
                fixture.contracts[name].address,
                abi(file),
                provider
            ),
            fromBlock: fixture.contracts[name].firstBlock,
        }));
        provider.failLogs = () => {
            if (provider.counts.getLogs === 20) {
                history = scanContracts(targets, HEAD);
            }
            if (provider.counts.getLogs === 60) {
                if (thiefStored) data.set(STORED, stored);
                turns.rob();
            }
            return null;
        };
        const { state } = await loadIndex(provider);
        assert.equal(turns.granted, 2);
        assert.equal(Object.keys(state.events).length, 15);
        assert.equal((await history).flat().length, ALL_LOGS.length);
        // Every range once, then the last blocks for history and for the index.
        assert.equal(provider.counts.getLogs, RANGES + 2);
        for (const { contract, fromBlock } of targets) {
            await queryFilterChunked(contract, {}, fromBlock, HEAD);
        }
        assert.equal(provider.counts.getLogs, RANGES + 2);
    });
}

test("a scanning tab is never silent for longer than one call takes to fail", async (t) => {
    withStorage(t);
    const turns = withTurns(t);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    t.mock.method(performance, "now", Date.now);
    // Every read takes 45 s, just under what it takes to fail, except the ranges
    // after the first four. Silence for 60 s would let two visible tabs take over
    // in turns.
    const provider = ownRpc();
    for (const read of ["getBlockNumber", "getLogs", "call", "receipt"]) {
        const answer = provider[read];
        provider[read] = async (...args) => {
            if (read !== "getLogs" || provider.counts.getLogs < 4) {
                await new Promise((resolve) => setTimeout(resolve, 45000));
            }
            return answer(...args);
        };
    }
    // The store takes 1.5 s, just under what it is given.
    const { open } = globalThis.indexedDB;
    globalThis.indexedDB.open = () => {
        const release = globalThis.indexedDB.hold("open");
        setTimeout(release, 1500);
        return open();
    };
    let ended = null;
    loadIndex(provider).then((value) => (ended = value));
    for (let i = 0; i < 2000 && !ended; i++) {
        await new Promise((resolve) => setImmediate(resolve));
        t.mock.timers.tick(500);
    }
    assert.equal(ended.state.lastIndexedBlock, HEAD);
    const gaps = turns.heardAt.slice(1).map((at, i) => at - turns.heardAt[i]);
    // The head, the first ranges, the head again, 3 creators, then 3 reads for each
    // of 2 sales.
    assert.equal(gaps.filter((gap) => gap > 40000).length, 12);
    assert.ok(Math.max(...gaps) <= 45500, `silent for ${Math.max(...gaps)} ms`);
});
