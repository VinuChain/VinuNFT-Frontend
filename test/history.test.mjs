import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { ethers } from "ethers";

const {
    computeBalances,
    parseHistory,
    expandTransfers,
    getEvents,
    getAllEvents,
    scanToHead,
} = await import("../src/common/history.js");
const { _resetLogCache } = await import("../src/common/eventScan.js");
const { default: config } = await import("../src/config.js");

const ZERO = ethers.constants.AddressZero;
const ALICE = "0x12BD0b15D5010De455DCe7944265Fe1D35a84023";
const BOB = "0x90e839B02e0285bf3dC52FaeB96a967352e4f2f4";
const BN = (n) => ethers.BigNumber.from(n);

const TEXT_NFT = new ethers.utils.Interface(
    JSON.parse(
        fs.readFileSync(new URL("../src/abis/TextNFT.json", import.meta.url))
    ).abi
);

/** The topics and data of a TransferBatch, as the chain has them. */
const rawBatch = ({
    operator = ALICE,
    from = ZERO,
    to = BOB,
    ids = [1, 2],
    amounts = [3, 4],
} = {}) =>
    TEXT_NFT.encodeEventLog("TransferBatch", [operator, from, to, ids, amounts]);

// A batch log as eventScan.js passes it on: encoded, then decoded by ethers. An
// object with the same field names would not have the shape of a real one.
const batchLog = (fields) => ({
    event: "TransferBatch",
    blockNumber: 3700000,
    transactionIndex: 0,
    logIndex: 3,
    transactionHash: "0xbatch",
    args: TEXT_NFT.parseLog(rawBatch(fields)).args,
});

const singleLog = (overrides = {}) => ({
    event: "TransferSingle",
    blockNumber: 3694261,
    transactionIndex: 0,
    logIndex: 0,
    transactionHash: "0xsingle",
    args: {
        operator: ALICE,
        from: ZERO,
        to: ALICE,
        id: BN(1),
        value: BN(100),
        ...overrides,
    },
});

// --- expandTransfers --------------------------------------------------------

test("expandTransfers: a TransferSingle expands to itself, one record", () => {
    const [only, ...rest] = expandTransfers(singleLog());
    assert.equal(rest.length, 0);
    assert.equal(only.id.toString(), "1");
    assert.equal(only.value.toString(), "100");
    assert.equal(only.from, ZERO);
    assert.equal(only.to, ALICE);
    assert.equal(only.subIndex, 0);
});

test("expandTransfers: a TransferBatch expands to one record per (id, value)", () => {
    const records = expandTransfers(batchLog());
    assert.equal(records.length, 2);
    assert.deepEqual(
        records.map((r) => r.id.toString()),
        ["1", "2"]
    );
    assert.deepEqual(
        records.map((r) => r.value.toString()),
        ["3", "4"]
    );
    // Distinct sub-indices: a collision here silently drops half a batch when
    // the records are keyed for dedup.
    assert.deepEqual(
        records.map((r) => r.subIndex),
        [0, 1]
    );
});

test("expandTransfers: a non-transfer event expands to nothing", () => {
    assert.deepEqual(expandTransfers({ event: "TokenListed", args: {} }), []);
});

// --- parse layer ------------------------------------------------------------

test("parseHistory: a batch mint produces one row per id, not an unknown event", () => {
    const rows = parseHistory([batchLog()]);
    assert.equal(rows.length, 2, "both batch entries must appear in history");
    assert.deepEqual(
        rows.map((r) => r.type),
        ["mint", "mint"]
    );
    assert.deepEqual(
        rows.map((r) => r.id),
        [1, 2]
    );
    assert.deepEqual(
        rows.map((r) => r.amount),
        [3, 4]
    );
});

test("parseHistory: a batch to the zero address is a burn", () => {
    const rows = parseHistory([batchLog({ from: ALICE, to: ZERO })]);
    assert.deepEqual(
        rows.map((r) => r.type),
        ["burn", "burn"]
    );
});

test("parseHistory: TransferSingle rows are unchanged", () => {
    const rows = parseHistory([singleLog()]);
    assert.deepEqual(rows, [
        {
            id: 1,
            type: "mint",
            from: ZERO,
            to: ALICE,
            amount: 100,
            operator: ALICE,
            transactionHash: "0xsingle",
            blockNumber: 3694261,
            nftType: undefined,
        },
    ]);
});

// --- balance layer ----------------------------------------------------------

test("computeBalances: a batch credits the recipient every id it carries", () => {
    const balances = computeBalances([batchLog()]);
    assert.deepEqual(balances, { [BOB]: 7 });
});

test("computeBalances: a batch debits the sender", () => {
    const balances = computeBalances([
        singleLog({ from: ZERO, to: ALICE, id: BN(1), value: BN(10) }),
        batchLog({ from: ALICE, to: BOB, ids: [1], amounts: [4] }),
    ]);
    assert.deepEqual(balances, { [ALICE]: 6, [BOB]: 4 });
});

// --- fetch layer ------------------------------------------------------------

const BATCH_TOPIC = ethers.utils.id(
    "TransferBatch(address,address,address,uint256[],uint256[])"
);
const SINGLE_TOPIC = ethers.utils.id(
    "TransferSingle(address,address,address,uint256,uint256)"
);

/** Answers log requests from `logs`, and keeps every request it was sent. */
function fakeLogProvider(logs, head) {
    const asked = [];
    const getLogs = async (filter) => {
        asked.push(filter);
        const wanted = [filter.address].flat().map((a) => a.toLowerCase());
        return logs.filter(
            (log) =>
                wanted.includes(log.address.toLowerCase()) &&
                log.blockNumber >= Number(filter.fromBlock) &&
                log.blockNumber <= Number(filter.toBlock)
        );
    };
    return {
        _isProvider: true,
        asked,
        getNetwork: async () => ({ chainId: 207 }),
        resolveName: async (name) => name,
        formatter: { filterLog: (log) => log },
        getLogs,
        send: async (method, [filter]) => {
            if (method === "eth_blockNumber") return ethers.utils.hexValue(head++);
            if (method === "eth_getBlockByNumber") return { number: filter };
            assert.equal(method, "eth_getLogs");
            return getLogs(filter);
        },
    };
}

/**
 * Minimal stand-in for an ethers Contract whose only log is a TransferBatch.
 * `filters.*` return the topic shape queryFilterChunked matches on, so a
 * missing TransferBatch filter means the log is never requested at all.
 */
function fakeNftContract(batch) {
    const mint = {
        ...rawBatch(batch),
        blockNumber: 3700000,
        transactionIndex: 0,
        logIndex: 3,
        transactionHash: "0xbatch",
        address: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
    };
    return {
        address: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
        filters: {
            TransferSingle: (...topics) => ({
                topics: [SINGLE_TOPIC, ...normalise(topics)],
            }),
            TransferBatch: (...topics) => ({
                topics: [BATCH_TOPIC, ...normalise(topics)],
            }),
        },
        interface: TEXT_NFT,
        provider: fakeLogProvider([mint], 3700000),
    };
}

const normalise = (topics) =>
    topics.map((t) =>
        t === null || t === undefined ? null : ethers.utils.hexZeroPad(t, 32)
    );

function fakeMarketplace(provider) {
    return {
        provider,
        address: "0xcA396A95E0EB8B6804e25F9db131780a60564047",
        filters: {
            TokenListed: () => ({ topics: ["0x" + "1".repeat(64)] }),
            TokenDelisted: () => ({ topics: ["0x" + "2".repeat(64)] }),
            TokenPurchased: () => ({ topics: ["0x" + "3".repeat(64)] }),
        },
        interface: { parseLog: () => { throw new Error("unknown"); } },
    };
}

test("getEvents: a batch transfer is fetched at all", async () => {
    _resetLogCache();
    const nftContract = fakeNftContract();
    const events = await getEvents(
        null,
        nftContract,
        fakeMarketplace(nftContract.provider),
        null,
        3699900,
        3699900
    );
    assert.equal(
        events.length,
        1,
        "a TransferBatch log must be requested and kept, not filtered away"
    );
    assert.equal(events[0].event, "TransferBatch");
    assert.deepEqual(
        parseHistory(events).map(({ id, amount }) => [id, amount]),
        [
            [1, 3],
            [2, 4],
        ]
    );
});

test("getEvents: of a batch, one token's history has that token only", async () => {
    // Token 1 is in it twice, and token 3 not at all.
    const batch = { ids: [1, 2, 1], amounts: [3, 4, 5] };
    for (const [id, balances, rows] of [
        // As the item page asks: socialPreview.js makes the id a number.
        [1, { [BOB]: 8 }, [[1, 3], [1, 5]]],
        [2, { [BOB]: 4 }, [[2, 4]]],
        [3, {}, []],
        ["1", { [BOB]: 8 }, [[1, 3], [1, 5]]],
        // As /activity/ asks.
        [null, { [BOB]: 12 }, [[1, 3], [2, 4], [1, 5]]],
    ]) {
        _resetLogCache();
        const nftContract = fakeNftContract(batch);
        const events = await getEvents(
            id,
            nftContract,
            fakeMarketplace(nftContract.provider),
            null,
            3699900,
            3699900
        );
        assert.deepEqual(computeBalances(events), balances, `token ${id}`);
        assert.deepEqual(
            parseHistory(events).map((row) => [row.id, row.amount]),
            rows
        );
    }
});

// The rows the scan per contract gave before it was replaced, on the same logs:
// [type, token, block, amount, price].
const ROWS = {
    "text 1": [
        ["mint", 1, 3694261, 100, null],
        ["list", 1, 3694276, 1, "50.0"],
        ["list", 1, 3694923, 5, "50.0"],
        ["delist", 1, 3695146, null, null],
        ["list", 1, 3695147, 5, "50.0"],
        ["list", 1, 3695898, 5, "1.0"],
        ["purchase", 1, 3696011, 1, "1.0"],
        ["list", 1, 3697530, 4, "50.0"],
        ["list", 1, 3697717, 4, "0.1"],
        ["list", 1, 3698007, 4, "50.0"],
        ["purchase", 1, 3698029, 1, "50.0"],
    ],
    "image 1": [["mint", 1, 2406212, 10, null]],
    "image 2": [["mint", 2, 7010813, 1, null]],
    activity: [
        ["mint", 1, 2406212, 10, null],
        ["mint", 1, 3694261, 100, null],
        ["list", 1, 3694276, 1, "50.0"],
        ["list", 1, 3694923, 5, "50.0"],
        ["delist", 1, 3695146, null, null],
        ["list", 1, 3695147, 5, "50.0"],
        ["list", 1, 3695898, 5, "1.0"],
        ["purchase", 1, 3696011, 1, "1.0"],
        ["list", 1, 3697530, 4, "50.0"],
        ["list", 1, 3697717, 4, "0.1"],
        ["list", 1, 3698007, 4, "50.0"],
        ["purchase", 1, 3698029, 1, "50.0"],
        ["mint", 2, 7010813, 1, null],
    ],
};

const fixture = JSON.parse(
    fs.readFileSync(new URL("./fixtures-chain207-logs.json", import.meta.url))
);

function deployed() {
    const provider = fakeLogProvider(
        Object.values(fixture.logs).flat(),
        fixture.capturedAtBlock
    );
    const contract = (name, abi) => {
        const { address } = fixture.contracts[name];
        const file = new URL(`../src/abis/${abi}.json`, import.meta.url);
        return new ethers.Contract(
            address,
            JSON.parse(fs.readFileSync(file)).abi,
            provider
        );
    };
    return {
        provider,
        text: contract("text", "TextNFT"),
        image: contract("image", "ImageNFT"),
        marketplace: contract("marketplace", "Marketplace"),
    };
}

const FIRST = config.firstBlocks.v1;
const RANGES = Math.ceil(
    (fixture.capturedAtBlock - Math.min(...Object.values(FIRST)) + 1) / 100001
);
const rowsOf = (events) =>
    parseHistory(events).map((row) => [
        row.type,
        row.id,
        row.blockNumber,
        row.amount ?? null,
        row.price ?? null,
    ]);

/** Every field of every row, addresses and hashes included. */
const digestOf = (events) =>
    createHash("sha256")
        .update(JSON.stringify(parseHistory(events)))
        .digest("hex");
const DIGESTS = {
    "text 1":
        "63ba57882b2ee176b9d0dff20f5e6e609678fe5d229be33ec2199dc7ad1bd7ab",
    "image 1":
        "312283bf35516b9eb4bb2425c4230671294e4784be993432ea4dda2384b71a92",
    "image 2":
        "902d54b4b653d599cf65b9c89459780e0695d3749131d66fa39a3d7f99243b1a",
    activity:
        "303f619f7dadb9a6dd461b1db938679b31ca317a24a23d244f99ee8a949e3732",
};

for (const [type, id] of [
    ["text", 1],
    ["image", 1],
    ["image", 2],
]) {
    test(`getEvents: the history of ${type} ${id} costs one scan, and its rows are unchanged`, async () => {
        _resetLogCache();
        const { provider, marketplace, ...nfts } = deployed();
        const events = await getEvents(
            id,
            nfts[type],
            marketplace,
            null,
            FIRST[type],
            FIRST.marketplace
        );

        assert.deepEqual(rowsOf(events), ROWS[`${type} ${id}`]);
        assert.equal(digestOf(events), DIGESTS[`${type} ${id}`]);
        assert.equal(provider.asked.length, RANGES);
    });
}

test("getAllEvents: both collections answer from one scan, and the rows are unchanged", async () => {
    _resetLogCache();
    const { provider, text, image, marketplace } = deployed();
    const head = await scanToHead([
        { contract: marketplace, fromBlock: FIRST.marketplace },
        { contract: text, fromBlock: FIRST.text },
        { contract: image, fromBlock: FIRST.image },
    ]);
    const events = [];
    for (const [nft, first] of [
        [text, FIRST.text],
        [image, FIRST.image],
    ]) {
        events.push(
            ...(await getAllEvents(
                nft,
                marketplace,
                first,
                FIRST.marketplace,
                head
            ))
        );
    }
    events.sort((a, b) => a.blockNumber - b.blockNumber);

    assert.equal(head, fixture.capturedAtBlock);
    assert.deepEqual(rowsOf(events), ROWS.activity);
    assert.equal(digestOf(events), DIGESTS.activity);
    assert.equal(provider.asked.length, RANGES);
});

// --- uint256 amounts --------------------------------------------------------

const MAX_UINT256 = 2n ** 256n - 1n;

test("computeBalances: amounts of 2^53 and more stay exact", () => {
    const mint = (value) => singleLog({ value: BN(value.toString()) });
    const held = (...events) => computeBalances(events)[ALICE];

    assert.equal(held(mint(2n ** 53n - 1n)), 2 ** 53 - 1);
    assert.equal(held(mint(2n ** 53n)), 2n ** 53n);
    assert.equal(held(mint(MAX_UINT256)), MAX_UINT256);

    // Two exact Numbers whose sum is not one, then back below 2^53.
    const sum = [mint(2n ** 53n - 1n), mint(2n)];
    assert.equal(held(...sum), 2n ** 53n + 1n);
    const sent = singleLog({ from: ALICE, to: BOB, value: BN(10) });
    assert.deepEqual(computeBalances([...sum, sent]), {
        [ALICE]: 2 ** 53 - 9,
        [BOB]: 10,
    });
});

test("parseHistory keeps transfer, listing and purchase quantities exact", () => {
    const market = (event, args) => ({
        event,
        blockNumber: 3700001,
        transactionHash: `0x${event}`,
        args: {
            _tokenId: BN(2),
            _seller: ALICE,
            _paymentToken: ZERO,
            _price: BN(1),
            ...args,
        },
    });
    for (const expected of [
        Number.MAX_SAFE_INTEGER,
        2n ** 53n,
        2n ** 53n + 1n,
        2n ** 256n - 1n,
    ]) {
        const value = BN(String(expected));
        const rows = parseHistory([
            singleLog(),
            singleLog({ value }),
            singleLog({ from: ALICE, to: BOB, value }),
            market("TokenListed", { amount: value }),
            market("TokenPurchased", { _buyer: BOB, _amount: value }),
        ]);
        assert.deepEqual(
            rows.map((row) => [row.type, row.amount]),
            [
                ["mint", 100],
                ["mint", expected],
                ["transfer", expected],
                ["list", expected],
                ["purchase", expected],
            ]
        );
    }
});
