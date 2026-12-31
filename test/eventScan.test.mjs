import { test } from "node:test";
import assert from "node:assert/strict";

// These tests scan from block 0, long before the contracts were there.
const { default: config } = await import("../src/config.js");
config.firstBlocks.v1 = { marketplace: 1 };

const {
    blockRanges,
    checkRunningScans,
    queryFilterChunked,
    readHead,
    scanContracts,
    topicsMatch,
    _resetLogCache,
    MAX_LOG_BLOCK_RANGE,
    MAX_UNFILTERED_LOG_BLOCK_RANGE,
    SCAN_CONCURRENCY,
} = await import("../src/common/eventScan.js");
const { paceProvider } = await import("../src/common/rpcPacer.js");

// Measured 2026-09-02 against BOTH VinuChain RPCs — https://rpc.vinuchain.org
// (chain 207) and https://vinufoundation-rpc.com (chain 206). They answer
// identically, so neither number is per-network. The node picks the limit from
// the SHAPE of the filter:
//
//   address and/or topics present -> toBlock - fromBlock <= 100000
//   neither present               -> toBlock - fromBlock <= 100
//
// Both boundaries were probed at limit and limit+1 on both chains, with
// non-empty results on the accepting side (393 logs testnet, 222 mainnet), so
// this is the node's rule and not an empty-result short circuit.
const NODE_LIMIT = 100000;
const UNFILTERED_NODE_LIMIT = 100;

// Real deployment truth, confirmed via each contract's creation transaction.
const MARKETPLACE_FIRST_BLOCK = 2232125;
const HEAD_AT_AUDIT = 14719796;
const HEAD_HEX = `0x${HEAD_AT_AUDIT.toString(16)}`;

test("MAX_LOG_BLOCK_RANGE matches the limit the node actually enforces", () => {
    assert.equal(MAX_LOG_BLOCK_RANGE, NODE_LIMIT);
});

test("the unfiltered limit is recorded, and is 1000x smaller", () => {
    assert.equal(MAX_UNFILTERED_LOG_BLOCK_RANGE, UNFILTERED_NODE_LIMIT);
});

test("blockRanges: no range exceeds the node limit across the real scan span", () => {
    const ranges = blockRanges(MARKETPLACE_FIRST_BLOCK, HEAD_AT_AUDIT);
    assert.ok(ranges.length > 1, "a 12.5M block span must be split");
    for (const [from, to] of ranges) {
        assert.ok(
            to - from <= NODE_LIMIT,
            `range ${from}..${to} spans ${to - from}, over the node limit`
        );
    }
});

test("blockRanges: covers every block exactly once, contiguously", () => {
    const ranges = blockRanges(1000, 350000);
    assert.equal(ranges[0][0], 1000);
    assert.equal(ranges[ranges.length - 1][1], 350000);
    for (let i = 1; i < ranges.length; i++) {
        assert.equal(
            ranges[i][0],
            ranges[i - 1][1] + 1,
            "ranges must be contiguous with no gap and no overlap"
        );
    }
});

test("blockRanges: a span of exactly the limit stays one range", () => {
    // The node accepts toBlock - fromBlock === 100000 (an inclusive 100001 blocks).
    const ranges = blockRanges(0, NODE_LIMIT);
    assert.deepEqual(ranges, [[0, NODE_LIMIT]]);
});

test("blockRanges: one block over the limit splits into two", () => {
    const ranges = blockRanges(0, NODE_LIMIT + 1);
    assert.deepEqual(ranges, [[0, NODE_LIMIT], [NODE_LIMIT + 1, NODE_LIMIT + 1]]);
});

test("blockRanges: single block, and empty when toBlock precedes fromBlock", () => {
    assert.deepEqual(blockRanges(500, 500), [[500, 500]]);
    assert.deepEqual(blockRanges(500, 499), []);
});

test("blockRanges: rejects non-integer and non-positive inputs", () => {
    assert.throws(() => blockRanges(1.5, 10), TypeError);
    assert.throws(() => blockRanges("1", 10), TypeError);
    assert.throws(() => blockRanges(0, 10, 0), RangeError);
});

// --- topic matching ---------------------------------------------------------

test("topicsMatch: absent or empty filter matches everything", () => {
    assert.equal(topicsMatch(["0xaa"], undefined), true);
    assert.equal(topicsMatch(["0xaa"], []), true);
});

test("topicsMatch: null positions are wildcards, others must match", () => {
    const log = ["0xaa", "0xbb", "0xcc"];
    assert.equal(topicsMatch(log, ["0xaa", null, "0xcc"]), true);
    assert.equal(topicsMatch(log, ["0xaa", "0xzz"]), false);
    assert.equal(topicsMatch(log, [null, null, null]), true);
});

test("topicsMatch: is case insensitive and supports alternatives", () => {
    assert.equal(topicsMatch(["0xAA"], ["0xaa"]), true);
    assert.equal(topicsMatch(["0xaa"], [["0xbb", "0xaa"]]), true);
    assert.equal(topicsMatch(["0xaa"], [["0xbb", "0xcc"]]), false);
});

test("topicsMatch: a filter deeper than the log's topics does not match", () => {
    assert.equal(topicsMatch(["0xaa"], ["0xaa", "0xbb"]), false);
});

// --- queryFilterChunked -----------------------------------------------------

const SIG_A = "0x" + "a".repeat(64);
const SIG_B = "0x" + "b".repeat(64);

/**
 * Stands in for an ethers Contract, rejecting over-wide ranges like the node.
 *
 * The fake applies BOTH measured limits, keyed on the filter shape exactly as
 * the node is: a request with no address and no topics is capped at 100. That
 * is what gives `requests` below its teeth — a scan that stopped filtering by
 * address would still be correct, just 1000x more requests, and no assertion
 * about ranges or results would notice.
 */
function fakeContract(head, logs = [], address = "0xCafe") {
    const asked = [];
    const requests = [];
    return {
        address,
        asked,
        requests,
        interface: {
            parseLog: (log) => {
                if (log.topics[0] === SIG_A) return { name: "Alpha", args: ["a"] };
                if (log.topics[0] === SIG_B) return { name: "Beta", args: ["b"] };
                throw new Error("unknown event");
            },
        },
        provider: {
            head,
            getNetwork: async () => ({ chainId: 207 }),
            async send(method) {
                assert.equal(method, "eth_blockNumber");
                return `0x${this.head.toString(16)}`;
            },
            getLogs: async (params) => {
                const { fromBlock, toBlock } = params;
                asked.push([fromBlock, toBlock]);
                requests.push(params);
                const filtered =
                    Boolean(params.address) ||
                    (params.topics && params.topics.length > 0);
                const limit = filtered ? NODE_LIMIT : UNFILTERED_NODE_LIMIT;
                if (toBlock - fromBlock > limit) {
                    throw new Error(
                        `too wide blocks range, the limit is ${limit}`
                    );
                }
                return logs.filter(
                    (l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock
                );
            },
        },
    };
}

/** `contract`, read through this app's own RPC rather than a wallet's. */
function throughOurRpc(contract) {
    paceProvider(contract.provider, (send) => send());
    return contract;
}

/** What ethers throws when a request gets no answer, as a masked 429 does. */
const unanswered = () =>
    Object.assign(new Error("missing response"), { code: "SERVER_ERROR" });

const log = (blockNumber, topic, logIndex = 0) => ({
    blockNumber,
    transactionIndex: 0,
    logIndex,
    transactionHash: `0x${blockNumber}`,
    topics: [topic],
});

test("queryFilterChunked: every request filters by contract address", async () => {
    _resetLogCache();
    const c = fakeContract(HEAD_AT_AUDIT);
    await queryFilterChunked(c, { topics: [SIG_A] }, MARKETPLACE_FIRST_BLOCK, "latest");

    assert.ok(c.requests.length > 100, "a 12.5M block span must issue many requests");
    for (const params of c.requests) {
        assert.equal(
            params.address,
            c.address,
            `a request for ${params.fromBlock}..${params.toBlock} carried no address filter, ` +
                `which drops the node's range limit from ${NODE_LIMIT} to ${UNFILTERED_NODE_LIMIT}`
        );
    }
});

test("queryFilterChunked: resolves 'latest' and covers up to the head block", async () => {
    _resetLogCache();
    const c = fakeContract(250000);
    await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    assert.equal(Math.max(...c.asked.map(([, to]) => to)), 250000);
});

test("queryFilterChunked: returns matching events in ascending block order", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(275000, SIG_A), log(10, SIG_A), log(150000, SIG_B)]);
    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    assert.deepEqual(events.map((e) => e.blockNumber), [10, 275000]);
    assert.deepEqual(events.map((e) => e.event), ["Alpha", "Alpha"]);
});

test("queryFilterChunked: a second filter reuses the cached pass, costing no requests", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A), log(20, SIG_B)]);
    await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    const afterFirst = c.asked.length;
    const beta = await queryFilterChunked(c, { topics: [SIG_B] }, 0, "latest");
    assert.equal(c.asked.length, afterFirst, "second filter must not re-scan");
    assert.deepEqual(beta.map((e) => e.event), ["Beta"]);
});

test("queryFilterChunked: concurrent filters share one pass", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A), log(20, SIG_B)]);
    // History fires its filters together; without in-flight caching each one
    // starts its own full pass, which is what cost 1500 requests per page.
    await Promise.all([
        queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest"),
        queryFilterChunked(c, { topics: [SIG_B] }, 0, "latest"),
        queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest"),
    ]);
    assert.equal(c.asked.length, blockRanges(0, 300000).length);
});

test("queryFilterChunked: an undecodable log does not break the scan", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A), log(15, "0x" + "f".repeat(64))]);
    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    assert.deepEqual(events.map((e) => e.blockNumber), [10]);
});

test("queryFilterChunked: a failing sub-range rejects rather than returning partial history", async () => {
    _resetLogCache();
    const c = fakeContract(500000, [log(10, SIG_A)]);
    const real = c.provider.getLogs;
    c.provider.getLogs = async (args) => {
        if (args.fromBlock >= 200000) throw new Error("node unavailable");
        return real(args);
    };
    await assert.rejects(
        () => queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest"),
        /node unavailable/,
        "partial history must never be presented as complete"
    );
});

test("queryFilterChunked: honours an explicit numeric toBlock", async () => {
    _resetLogCache();
    const c = fakeContract(9999999, [log(10, SIG_A), log(500000, SIG_A)]);
    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, 100000);
    assert.deepEqual(events.map((e) => e.blockNumber), [10]);
    assert.deepEqual(c.asked, [[0, 100000]]);
});

test("scan concurrency is bounded", () => {
    assert.ok(SCAN_CONCURRENCY >= 1 && SCAN_CONCURRENCY <= 16);
});

test("queryFilterChunked: a failed pass is not cached, so a retry can succeed", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A), log(250000, SIG_A)]);
    const real = c.provider.getLogs;
    let failing = true;
    c.provider.getLogs = async (args) => {
        if (failing && args.fromBlock >= 200000) {
            throw new Error("throttled");
        }
        return real(args);
    };

    await assert.rejects(
        () => queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest"),
        /throttled/
    );

    // A transient node failure must not poison the cache for the page's life.
    failing = false;
    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    assert.deepEqual(events.map((e) => e.blockNumber), [10, 250000]);
});

test("queryFilterChunked: a failed wider pass does not poison an earlier range", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A)]);
    const real = c.provider.getLogs;
    let failing = true;
    c.provider.getLogs = async (args) => {
        if (failing && args.fromBlock > 100000) throw new Error("throttled");
        return real(args);
    };
    await assert.rejects(() => queryFilterChunked(c, { topics: [SIG_A] }, 0, 300000), /throttled/);
    failing = false;
    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, 100000);
    assert.deepEqual(events.map((e) => e.blockNumber), [10]);
});

// --- reorg safety, retry and removed-log handling ---------------------------

test("queryFilterChunked: a delta scan re-reads the recent tail, so an orphaned log is dropped", async () => {
    _resetLogCache();
    // `logs` is the contract's live log set; mutating it simulates the node
    // answering differently after a reorg replaced the tip.
    const logs = [log(299999, SIG_A, 0)];
    const c = fakeContract(300000, logs);
    const first = await queryFilterChunked(c, { topics: [SIG_A] }, 0, 300000);
    assert.deepEqual(first.map((e) => e.transactionHash), ["0x299999"]);

    // Reorg: the block at 299999 is rebuilt and carries a different log.
    logs.length = 0;
    logs.push({ ...log(299999, SIG_A, 0), transactionHash: "0xreplacement" });

    // The head MUST advance past the cached toBlock, or allContractEvents
    // early-returns the cached promise and this passes for the wrong reason.
    c.provider.head = 400000;
    const second = await queryFilterChunked(c, { topics: [SIG_A] }, 0, 400000);
    assert.deepEqual(
        second.map((e) => e.transactionHash),
        ["0xreplacement"],
        "an orphaned log must not survive the delta concat"
    );
});

test("queryFilterChunked: the rescan window never re-reads below fromBlock", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(250000, SIG_A)]);
    await queryFilterChunked(c, { topics: [SIG_A] }, 250000, 300000);
    c.provider.head = 400000;
    await queryFilterChunked(c, { topics: [SIG_A] }, 250000, 400000);
    for (const [from] of c.asked) {
        assert.ok(from >= 250000, `rescan asked for ${from}, below fromBlock`);
    }
});

test("queryFilterChunked: rescanning does not duplicate an unchanged log", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(299999, SIG_A)]);
    await queryFilterChunked(c, { topics: [SIG_A] }, 0, 300000);
    c.provider.head = 400000;
    const second = await queryFilterChunked(c, { topics: [SIG_A] }, 0, 400000);
    assert.equal(second.length, 1, "the rescanned tail must replace, not append");
});

test("queryFilterChunked: a transiently failing sub-range is retried, not fatal", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A), log(250000, SIG_A)]);
    const real = c.provider.getLogs;
    let attempts = 0;
    c.provider.getLogs = async (args) => {
        if (args.fromBlock === 200000) {
            attempts++;
            if (attempts === 1) throw unanswered();
        }
        return real(args);
    };

    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    assert.deepEqual(events.map((e) => e.blockNumber), [10, 250000]);
    assert.equal(attempts, 2, "the throttled range must be asked for again");
});

test("queryFilterChunked: a permanently failing sub-range still rejects", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A)]);
    const real = c.provider.getLogs;
    c.provider.getLogs = async (args) => {
        if (args.fromBlock === 200000) throw unanswered();
        return real(args);
    };
    // Retries must not let an outage be served as a complete history.
    await assert.rejects(
        () => queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest"),
        /missing response/
    );
});

test("queryFilterChunked: an answer the node would repeat is not asked for again", async () => {
    _resetLogCache();
    const c = fakeContract(10);
    let attempts = 0;
    c.provider.getLogs = async () => {
        attempts++;
        throw new Error("too wide blocks range, the limit is 100000");
    };
    await assert.rejects(
        () => queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest"),
        /too wide blocks range/
    );
    assert.equal(attempts, 1);
});

test("queryFilterChunked: a head block that goes unanswered once is asked for again", async () => {
    _resetLogCache();
    const c = fakeContract(300000, [log(10, SIG_A)]);
    let attempts = 0;
    c.provider.send = async () => {
        attempts++;
        if (attempts === 1) throw unanswered();
        return "0x493e0";
    };
    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    assert.deepEqual(events.map((e) => e.blockNumber), [10]);
    // And once more before the last range.
    assert.equal(attempts, 3);
});

test("queryFilterChunked: once a pass has rejected it sends nothing more", async () => {
    _resetLogCache();
    const c = fakeContract(HEAD_AT_AUDIT);
    let sent = 0;
    let inFlight = 0;
    c.provider.getLogs = async ({ fromBlock }) => {
        sent++;
        inFlight++;
        // The refusal comes back first, with the others still unanswered.
        await new Promise((resolve) =>
            setTimeout(resolve, fromBlock === 0 ? 5 : 40)
        );
        inFlight--;
        if (fromBlock === 0) throw new Error("refused");
        return [];
    };
    await assert.rejects(() => queryFilterChunked(c, {}, 0, "latest"), /refused/);
    assert.equal(inFlight, 0);
    const atRejection = sent;
    assert.ok(atRejection <= 2 * SCAN_CONCURRENCY, `${atRejection} ranges were sent`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(sent, atRejection);
});

test("queryFilterChunked: once a range has failed for good, the others are not retried", async () => {
    _resetLogCache();
    const c = fakeContract(HEAD_AT_AUDIT);
    const asked = [];
    c.provider.getLogs = async ({ fromBlock }) => {
        asked.push(fromBlock);
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw fromBlock === 0 ? new Error("refused") : unanswered();
    };
    await assert.rejects(() => queryFilterChunked(c, {}, 0, "latest"), /refused/);
    assert.equal(asked.length, new Set(asked).size, `asked for ${asked}`);
});

test("queryFilterChunked: a failed refresh keeps what was already cached", async () => {
    _resetLogCache();
    const logs = [log(10, SIG_A), log(HEAD_AT_AUDIT - 5, SIG_A)];
    const c = fakeContract(HEAD_AT_AUDIT, logs);
    const answer = c.provider.getLogs;
    await queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT);

    // Two refreshes at once, the second built on the first, and both fail.
    c.provider.getLogs = async () => {
        throw new Error("refused");
    };
    const failed = await Promise.allSettled([
        queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT + 10),
        queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT + 20),
    ]);
    assert.deepEqual(failed.map((f) => f.status), ["rejected", "rejected"]);

    c.provider.getLogs = answer;
    c.asked.length = 0;
    const events = await queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT + 30);
    assert.equal(events.length, 2);
    assert.equal(c.asked.length, 1, `asked for ${JSON.stringify(c.asked)}`);
});

test("queryFilterChunked: a log flagged removed is skipped (defensive only)", async () => {
    _resetLogCache();
    // DEFENSIVE: eth_getLogs on canonical blocks reports removed:false for
    // every log (checked against all 11 live marketplace logs) — a reverted log
    // is simply absent. removed:true comes from eth_getFilterChanges, which
    // this app never calls. This is a guard, not a shipped-defect regression.
    const c = fakeContract(300000, [
        { ...log(10, SIG_A), removed: true },
        log(20, SIG_A),
    ]);
    const events = await queryFilterChunked(c, { topics: [SIG_A] }, 0, "latest");
    assert.deepEqual(events.map((e) => e.blockNumber), [20]);
});

test("scanContracts: reports the answers of a scan it waits for, which goes on if the report throws", async () => {
    for (const refuses of [false, true]) {
        _resetLogCache();
        const c = fakeContract(HEAD_AT_AUDIT, [log(10, SIG_A)]);
        const history = queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT);
        // One scan waits for history, and the next one waits for that.
        const heard = [0, 0];
        const scans = heard.map((_, i) =>
            scanContracts(
                [{ contract: c, fromBlock: 0 }],
                HEAD_AT_AUDIT + 1 + i,
                () => {
                    heard[i] += 1;
                    if (refuses) throw new Error("taken over");
                }
            )
        );
        const ends = Promise.allSettled(scans);
        assert.equal((await history).length, 1);
        // One that has thrown is not told again.
        assert.ok(
            heard.every((n) => (refuses ? n === 1 : n >= 147)),
            `heard ${heard}`
        );
        assert.deepEqual(
            (await ends).map(({ status }) => status),
            Array(2).fill(refuses ? "rejected" : "fulfilled")
        );
    }
});

test("scanContracts: a scan stopped by its caller goes on for the reads that wait for it", async () => {
    const c = fakeContract(HEAD_AT_AUDIT, [log(10, SIG_A)]);
    const targets = [{ contract: c, fromBlock: 0 }];
    // One read takes the scan's logs as they are, the other adds the next block.
    for (const more of [0, 1]) {
        _resetLogCache();
        c.asked.length = 0;
        let answered = 0;
        const scan = scanContracts(targets, HEAD_AT_AUDIT, () => {
            answered += 1;
            throw new Error("taken over");
        });
        const read = queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT + more);
        await assert.rejects(scan, { message: "taken over" });
        assert.equal(answered, 1, "its caller is not told again");
        assert.equal((await read).length, 1);
        assert.equal(c.asked.length, 148 + more);
    }

    // A read that waits, but has been stopped itself, needs nothing.
    _resetLogCache();
    c.asked.length = 0;
    const stop = () => {
        throw new Error("taken over");
    };
    const ends = await Promise.allSettled([
        scanContracts(targets, HEAD_AT_AUDIT, stop),
        scanContracts(targets, HEAD_AT_AUDIT + 1, stop),
    ]);
    assert.ok(ends.every(({ status }) => status === "rejected"));
    assert.ok(c.asked.length <= 2 * (1 + SCAN_CONCURRENCY));
});

test("scanContracts: a scan stopped while it waits for another one sends nothing", async () => {
    _resetLogCache();
    // Ten more ranges, all of which it could send at once.
    const further = HEAD_AT_AUDIT + 1000010;
    const c = fakeContract(further, [log(10, SIG_A)]);
    const history = queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT);
    const scan = scanContracts(
        [{ contract: c, fromBlock: 0 }],
        further,
        () => {
            throw new Error("taken over");
        }
    );
    await assert.rejects(scan, { message: "taken over" });
    assert.equal((await history).length, 1);
    assert.equal(c.asked.length, 148);
});

test("scanContracts: what was read for a false head stays out of a later scan, though it ends lower", async () => {
    _resetLogCache();
    const logs = [log(10, SIG_A)];
    const c = fakeContract(HEAD_AT_AUDIT, logs);
    const scanTo = (toBlock) =>
        scanContracts([{ contract: c, fromBlock: 0 }], toBlock);
    const { send } = c.provider;
    c.provider.send = async () => {
        throw unanswered();
    };
    // All but its last range, which starts 300 blocks past the end of the chain.
    await assert.rejects(scanTo(HEAD_AT_AUDIT + 100301), {
        code: "SERVER_ERROR",
    });

    c.provider.send = send;
    c.provider.head = HEAD_AT_AUDIT + 400;
    logs.push(log(HEAD_AT_AUDIT + 10, SIG_B));
    const [events] = await scanTo(HEAD_AT_AUDIT + 400);
    assert.equal(events.length, 2);
});

test("scanContracts: logs that were built on those of a false head are rejected with them", async () => {
    _resetLogCache();
    const logs = [log(10, SIG_A)];
    const c = fakeContract(HEAD_AT_AUDIT + 300, logs);
    const scanTo = async (toBlock) =>
        (await scanContracts([{ contract: c, fromBlock: 0 }], toBlock))[0];
    await scanTo(HEAD_AT_AUDIT + 300);
    c.provider.head = HEAD_AT_AUDIT + 200;
    await scanTo(HEAD_AT_AUDIT + 200);
    c.provider.head = HEAD_AT_AUDIT + 100;
    await readHead(c.provider);

    logs.push(log(HEAD_AT_AUDIT + 10, SIG_B));
    c.provider.head = HEAD_AT_AUDIT + 400;
    assert.equal((await scanTo(HEAD_AT_AUDIT + 400)).length, 2);
});

test("scanContracts: a lower head read during a last range that fails rejects what is kept", async () => {
    _resetLogCache();
    const falseHead = HEAD_AT_AUDIT + 100301;
    const logs = [log(10, SIG_A)];
    const c = fakeContract(falseHead, logs);
    const scanTo = (toBlock) =>
        scanContracts([{ contract: c, fromBlock: 0 }], toBlock);
    const { getLogs } = c.provider;
    let fails = true;
    c.provider.getLogs = async (params) => {
        if (fails && params.toBlock === falseHead) {
            c.provider.head = HEAD_AT_AUDIT;
            await readHead(c.provider);
            throw unanswered();
        }
        return getLogs(params);
    };
    await assert.rejects(scanTo(falseHead), { code: "SERVER_ERROR" });

    fails = false;
    logs.push(log(HEAD_AT_AUDIT + 10, SIG_B));
    c.provider.head = falseHead + 10;
    const [events] = await scanTo(falseHead + 10);
    assert.equal(events.length, 2);
});

test("scanContracts: a failed scan whose logs are kept lets go of its caller", async () => {
    _resetLogCache();
    const c = throughOurRpc(fakeContract(HEAD_AT_AUDIT, [log(10, SIG_A)]));
    const { getLogs } = c.provider;
    c.provider.getLogs = async (params) => {
        if (params.toBlock === HEAD_AT_AUDIT) throw unanswered();
        return getLogs(params);
    };
    let calls = 0;
    await assert.rejects(
        scanContracts(
            [{ contract: c, fromBlock: 0 }],
            HEAD_AT_AUDIT,
            () => (calls += 1)
        ),
        { code: "SERVER_ERROR" }
    );
    const before = calls;
    assert.ok(before > 0);
    checkRunningScans();
    assert.equal(calls, before);
});

test("scanContracts: a lower head read during the last range ends the scan", async () => {
    _resetLogCache();
    const falseHead = HEAD_AT_AUDIT + 1000;
    const c = fakeContract(falseHead, [log(10, SIG_A)]);
    const { getLogs } = c.provider;
    c.provider.getLogs = async (params) => {
        if (params.toBlock === falseHead) {
            c.provider.head = HEAD_AT_AUDIT;
            await readHead(c.provider);
        }
        return getLogs(params);
    };
    await assert.rejects(
        scanContracts([{ contract: c, fromBlock: 0 }], falseHead),
        { headFellBack: true }
    );
});

test("scanContracts: a scan checks its own head too, though another one took its place", async () => {
    for (const [ahead, isGood] of [
        [128, true],
        [129, false],
    ]) {
        _resetLogCache();
        const c = fakeContract(HEAD_AT_AUDIT, [log(10, SIG_A)]);
        const scan = scanContracts(
            [{ contract: c, fromBlock: 0 }],
            HEAD_AT_AUDIT + ahead
        );
        const history = queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT - 1);
        if (isGood) await scan;
        else await assert.rejects(scan, { headFellBack: true });
        assert.equal((await history).length, 1);
    }
});

test("scanContracts: a finished scan is built on, also when its caller has stopped since", async () => {
    _resetLogCache();
    const c = throughOurRpc(fakeContract(HEAD_AT_AUDIT, [log(10, SIG_A)]));
    const targets = [{ contract: c, fromBlock: 0 }];
    let lost = false;
    await scanContracts(targets, HEAD_AT_AUDIT, () => {
        if (lost) throw new Error("taken over");
    });
    lost = true;
    checkRunningScans();
    c.asked.length = 0;
    const [events] = await scanContracts(targets, HEAD_AT_AUDIT);
    assert.equal(events.length, 1);
    assert.equal(c.asked.length, 1);
});

test("scanContracts: an answer is reported once, however many ways a scan waits for it", async () => {
    _resetLogCache();
    // One answer at a time, and none before every scan has started.
    let release;
    const started = new Promise((resolve) => (release = resolve));
    const provider = {
        getNetwork: async () => ({}),
        send: async (method) =>
            method === "eth_blockNumber" ? HEAD_HEX : provider.getLogs(),
    };
    const [market, text, image] = ["0xaa", "0xbb", "0xcc"].map((address) => {
        const contract = fakeContract(HEAD_AT_AUDIT + 100, [], address);
        contract.provider = provider;
        return { contract, fromBlock: HEAD_AT_AUDIT };
    });
    let reads = 0;
    provider.getLogs = async () => {
        reads += 1;
        await started;
        return [];
    };
    let head = HEAD_AT_AUDIT;
    const scans = [scanContracts([market, text, image], head)];
    for (let i = 0; i < 16; i++) {
        head += 1;
        scans.push(scanContracts([market, i % 2 ? text : image], head));
    }
    let reported = 0;
    scans.push(
        scanContracts([market, text, image], head + 1, () => {
            reported += 1;
        })
    );
    release();
    await Promise.all(scans);
    assert.equal(reads, 18);
    // Each scan reads the head once more, before its last range.
    assert.equal(reported, 2 * 18);
});

test("scanContracts: many scans that wait for each other all stop at once", { timeout: 10000 }, async () => {
    _resetLogCache();
    const provider = {
        getNetwork: async () => ({}),
        send: async (method) => (method === "eth_blockNumber" ? HEAD_HEX : []),
    };
    const [market, text, image] = ["0xaa", "0xbb", "0xcc"].map((address) => {
        const contract = fakeContract(HEAD_AT_AUDIT + 100, [], address);
        contract.provider = provider;
        return { contract, fromBlock: HEAD_AT_AUDIT };
    });
    const stop = () => {
        throw new Error("taken over");
    };
    // Following every way from one to the next would take billions of steps.
    const ends = await Promise.allSettled(
        Array.from({ length: 48 }, (_, i) =>
            scanContracts([market, i % 2 ? text : image], HEAD_AT_AUDIT + i, stop)
        )
    );
    assert.ok(ends.every(({ reason }) => reason?.message === "taken over"));
});

test("scanContracts: a stopped scan does not go on for one that has failed", { timeout: 10000 }, async (t) => {
    _resetLogCache();
    const [a, b] = ["0xaa", "0xbb"].map((address) =>
        fakeContract(HEAD_AT_AUDIT + 1, [], address)
    );
    // Nothing is answered before the scan that waits for both has failed.
    let answer;
    const failed = new Promise((resolve) => (answer = resolve));
    t.after(() => answer());
    const { getLogs } = a.provider;
    b.provider = a.provider;
    a.provider.getLogs = async (params) => {
        if (params.address === b.address) throw new Error("refused");
        await failed;
        return getLogs(params);
    };
    const stopped = scanContracts([{ contract: a, fromBlock: 0 }], HEAD_AT_AUDIT, () => {
        throw new Error("taken over");
    });
    const other = scanContracts([{ contract: b, fromBlock: 0 }], HEAD_AT_AUDIT);
    const both = scanContracts(
        [
            { contract: a, fromBlock: 0 },
            { contract: b, fromBlock: 0 },
        ],
        HEAD_AT_AUDIT + 1
    );
    await assert.rejects(other, { message: "refused" });
    await assert.rejects(both, { message: "refused" });
    answer();
    await assert.rejects(stopped, { message: "taken over" });
    assert.ok(a.asked.length <= 2 * SCAN_CONCURRENCY, `${a.asked.length} ranges`);
});

test("scanContracts: finished scans are let go of, except the one that starts first", async () => {
    _resetLogCache();
    const c = throughOurRpc(
        fakeContract(HEAD_AT_AUDIT + 100, [log(10, SIG_A)])
    );
    let reported = 0;
    const scan = (fromBlock, toBlock) =>
        scanContracts([{ contract: c, fromBlock }], toBlock, () => {
            reported += 1;
        });
    await scan(0, HEAD_AT_AUDIT);
    for (let i = 1; i <= 50; i++) {
        await scan(HEAD_AT_AUDIT - 128 + i, HEAD_AT_AUDIT + i);
    }
    reported = 0;
    checkRunningScans();
    assert.equal(reported, 0);

    // An old tail costs a request again. The whole scan does not.
    c.asked.length = 0;
    await queryFilterChunked(c, {}, HEAD_AT_AUDIT - 100, HEAD_AT_AUDIT);
    assert.equal(c.asked.length, 1);
    await queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT);
    assert.equal(c.asked.length, 1);
});

test("scanContracts: only finished scans of the same contract are let go of", async () => {
    _resetLogCache();
    const [a, b] = ["0xaa", "0xbb"].map((address) =>
        fakeContract(HEAD_AT_AUDIT + 100, [], address)
    );
    // Through one provider, so both have their logs in one cache.
    b.provider = throughOurRpc(a).provider;
    const from = HEAD_AT_AUDIT - 1000;
    const scan = (contract, fromBlock) =>
        scanContracts([{ contract, fromBlock }], HEAD_AT_AUDIT);
    const asks = async (contract, fromBlock) => {
        a.asked.length = 0;
        await queryFilterChunked(contract, {}, fromBlock, HEAD_AT_AUDIT);
        return a.asked.length;
    };
    await scan(a, 0);
    // A scan of another contract, and a read of history in the same one.
    await scan(b, from);
    await queryFilterChunked(a, {}, from + 1, HEAD_AT_AUDIT);
    // A scan that is still running.
    const { getLogs } = a.provider;
    let answer;
    const held = new Promise((resolve) => (answer = resolve));
    a.provider.getLogs = async (params) => {
        await held;
        return getLogs(params);
    };
    const running = scan(a, from + 2);
    const last = scan(a, from + 3);
    a.provider.getLogs = getLogs;
    a.asked.length = 0;
    const joined = queryFilterChunked(a, {}, from + 2, HEAD_AT_AUDIT);
    answer();
    await Promise.all([running, last, joined]);
    assert.equal(a.asked.length, 2, "the two scans' own");
    assert.equal(await asks(b, from), 0, "the other contract's");
    assert.equal(await asks(a, from + 1), 0, "the read of history");
});

// If the read did wait, nothing would release the call that hangs.
test("a read that starts after a scan was stopped does not wait for it", { timeout: 20000 }, async () => {
    const later = {
        "a plain read": (c) => queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT),
        "a scan": (c, targets) => scanContracts(targets, HEAD_AT_AUDIT),
        "a scan of more": (c, targets) =>
            scanContracts(targets, HEAD_AT_AUDIT + 1),
    };
    for (const [what, read] of Object.entries(later)) {
        _resetLogCache();
        const c = fakeContract(HEAD_AT_AUDIT + 1, [log(10, SIG_A)]);
        const targets = [{ contract: c, fromBlock: 0 }];
        const { getLogs } = c.provider;
        // The second call hangs until the end.
        let release;
        const released = new Promise((resolve) => (release = resolve));
        c.provider.getLogs = async (params) => {
            const hangs = c.asked.length === 1;
            const answer = await getLogs(params);
            if (hangs) await released;
            return answer;
        };
        const stopped = assert.rejects(
            scanContracts(targets, HEAD_AT_AUDIT, () => {
                throw new Error("taken over");
            }),
            { message: "taken over" }
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(c.asked.length <= SCAN_CONCURRENCY, what);
        assert.equal((await read(c, targets)).flat().length, 1, what);
        release();
        await stopped;
        // What was stopped does not take the place of what came after it.
        const asked = c.asked.length;
        await queryFilterChunked(c, {}, 0, HEAD_AT_AUDIT);
        assert.equal(c.asked.length, asked, what);
    }
});

test("scanContracts: reports each answered range, and stops when the report throws", async () => {
    _resetLogCache();
    const c = fakeContract(HEAD_AT_AUDIT, [log(10, SIG_A)]);
    const targets = [{ contract: c, fromBlock: 0 }];
    let answered = 0;
    await scanContracts(targets, HEAD_AT_AUDIT, () => {
        answered += 1;
    });
    assert.equal(c.asked.length, 148);
    assert.equal(answered, 148 + 1, "the ranges and the head");

    _resetLogCache();
    c.asked.length = 0;
    answered = 0;
    const scan = scanContracts(targets, HEAD_AT_AUDIT, () => {
        answered += 1;
        if (answered === 10) throw new Error("taken over");
    });
    await assert.rejects(scan, { message: "taken over" });
    assert.ok(
        c.asked.length <= 10 + SCAN_CONCURRENCY,
        `asked for ${c.asked.length}`
    );
});
