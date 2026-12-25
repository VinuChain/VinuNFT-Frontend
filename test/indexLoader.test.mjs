import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ethers } from "ethers";

const {
    INDEX_BUSY,
    loadIndex,
    listingRowsFromIndex,
    profileFromIndex,
    _resetIndex,
} = await import("../src/common/indexLoader.js");
const { _resetLogCache, queryFilterChunked, scanContracts } = await import(
    "../src/common/eventScan.js"
);
const { emptyState, ingest, serialize } = await import(
    "../src/common/indexer.js"
);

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
        async send(method, [{ address, fromBlock, toBlock }]) {
            assert.equal(method, "eth_getLogs");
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
        async getTransactionReceipt(hash) {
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
    assert.equal(reads, 3);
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
