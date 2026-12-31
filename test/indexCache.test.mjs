import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { ethers } from "ethers";
import { fakeIndexedDb } from "./helpers/fakeIndexedDb.mjs";

const { default: config } = await import("../src/config.js");
const {
    annotateSale,
    emptyState,
    ingest,
    resolveCreators,
    withoutEarlyReads,
} = await import("../src/common/indexer.js");
const {
    readStoredIndex,
    scanInTurn,
    storeIndex,
    _resetStore,
    SECOND_SILENCE_LIMIT_MS,
    SILENCE_LIMIT_MS,
} = await import("../src/common/indexCache.js");
const { _resetIndex, loadIndex } = await import("../src/common/indexLoader.js");
const { _resetLogCache } = await import("../src/common/eventScan.js");
const { paceProvider } = await import("../src/common/rpcPacer.js");

const NAME = "vinunft-index";
const fixture = JSON.parse(
    fs.readFileSync(new URL("./fixtures-chain207-logs.json", import.meta.url))
);
const CREATOR = "0x12BD0b15D5010De455DCe7944265Fe1D35a84023";
const HEAD = fixture.capturedAtBlock;

const CONTRACTS = [
    ["marketplace", "Marketplace"],
    ["text", "TextNFT"],
    ["image", "ImageNFT"],
].map(([name, file]) => {
    const { abi } = JSON.parse(
        fs.readFileSync(new URL(`../src/abis/${file}.json`, import.meta.url))
    );
    return { name, iface: new ethers.utils.Interface(abi) };
});

/** The index of the recorded chain, scanned up to `head`. */
function indexAt(head, keep = () => true) {
    return CONTRACTS.reduce((state, { name, iface }) => {
        const logs = fixture.logs[name]
            .filter((log) => log.blockNumber <= head)
            .map((log) => {
                const { name: event, args } = iface.parseLog(log);
                return { ...log, event, args };
            })
            .filter(keep);
        return ingest(state, logs, {
            address: config.contractAddresses.v1[name],
            fromBlock: config.firstBlocks.v1[name],
            toBlock: head,
        });
    }, emptyState());
}

// ---------------------------------------------------------------------------
// Browser stand-ins, only as much as indexCache.js uses
// ---------------------------------------------------------------------------

const abortError = () => new DOMException("aborted", "AbortError");

/** One lock name, with the queue, `signal` and `steal` of the Web Locks API. */
function fakeLocks() {
    let holder = null;
    const queue = [];
    const grantNext = () => {
        if (!holder && queue.length > 0) grant(queue.shift());
    };
    const grant = (request) => {
        holder = request;
        const settle = (finish) => (value) => {
            finish(value);
            if (holder === request) {
                holder = null;
                grantNext();
            }
        };
        queueMicrotask(() =>
            Promise.resolve()
                .then(() => request.run({ name: NAME }))
                .then(settle(request.resolve), settle(request.reject))
        );
    };
    return {
        /** The browser lets go of every lock and request, as Safari may. */
        dropAll() {
            const dropped = holder ? [holder, ...queue] : [...queue];
            holder = null;
            queue.length = 0;
            dropped.forEach(({ reject }) => reject(abortError()));
        },
        request: (name, options, run) =>
            new Promise((resolve, reject) => {
                const { signal, steal, ifAvailable } = options;
                const request = { run, resolve, reject };
                if (ifAvailable) {
                    if (holder) resolve(run(null));
                    else grant(request);
                    return;
                }
                if (steal) {
                    holder?.reject(abortError());
                    grant(request);
                    return;
                }
                signal.addEventListener("abort", () => {
                    const at = queue.indexOf(request);
                    if (at >= 0) {
                        queue.splice(at, 1);
                        reject(abortError());
                    }
                });
                queue.push(request);
                grantNext();
            }),
    };
}

function fakeBroadcastChannel() {
    const open = new Set();
    return class {
        static open = open;
        constructor() {
            open.add(this);
        }
        postMessage(data) {
            if (!open.has(this)) {
                throw new DOMException("closed", "InvalidStateError");
            }
            for (const channel of open) {
                if (channel !== this) {
                    queueMicrotask(() => channel.onmessage?.({ data }));
                }
            }
        }
        close() {
            open.delete(this);
        }
    };
}

const define = (name, descriptor) =>
    Object.defineProperty(globalThis, name, {
        configurable: true,
        ...descriptor,
    });

/** Runs code as one tab: each has its own `document`, and shares the rest. */
const currentTab = new AsyncLocalStorage();
function openTab({ hidden = false } = {}) {
    const listeners = new Set();
    const tab = {
        document: {
            visibilityState: hidden ? "hidden" : "visible",
            addEventListener: (_, listener) => listeners.add(listener),
            removeEventListener: (_, listener) => listeners.delete(listener),
        },
        run: (work) => currentTab.run(tab, work),
        show(visible) {
            tab.document.visibilityState = visible ? "visible" : "hidden";
            tab.run(() => [...listeners].forEach((listener) => listener()));
        },
    };
    return tab;
}

const NAMES = [
    "indexedDB",
    "navigator",
    "BroadcastChannel",
    "document",
];
const before = NAMES.map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
]);

let idb;

beforeEach(() => {
    _resetStore();
    idb = fakeIndexedDb();
    define("indexedDB", { value: idb });
    define("navigator", { value: { locks: fakeLocks() } });
    define("BroadcastChannel", { value: fakeBroadcastChannel() });
    define("document", { get: () => currentTab.getStore().document });
});

afterEach(() => {
    for (const [name, descriptor] of before) {
        delete globalThis[name];
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    }
});

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** The id of the copy that is stored, or null. */
const storedId = () => {
    try {
        return JSON.parse(idb.data.get(NAME)).id;
    } catch {
        return null;
    }
};
/** Store `state` as a load does that has just started. */
const store = async (state) =>
    storeIndex(state, (await readStoredIndex(true)).id);
const read = async () => (await readStoredIndex(true)).state;
const isMark = () =>
    /^\{"id":"0x[0-9a-f]{32}"\}$/.test(idb.data.get(NAME)) &&
    idb.data.size === 1;

test("a stored index comes back exactly as it was", async () => {
    const state = indexAt(HEAD);
    await store(state);
    assert.equal(Object.keys(state.events).length, 15);
    assert.deepEqual(await read(), state);
    assert.equal(idb.data.size, 1);
});

test("an IndexedDB that never answers is given up on after 2 s", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    idb.fail = "hang";
    let ended = false;
    const stored = store(indexAt(HEAD)).then(() => (ended = true));
    await settle();
    t.mock.timers.tick(1999);
    await settle();
    assert.equal(ended, false);
    t.mock.timers.tick(1);
    await stored;
    // The clock stands still now, so this ends only if nothing waits again.
    assert.equal(await read(), null);
});

for (const step of ["open", "transaction"]) {
    test(`an answer to ${step} that comes after the 2 s changes nothing`, async (t) => {
        await store(indexAt(HEAD));
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const before = idb.data.get(NAME);
        const release = idb.hold(step);
        // It would put a mark in place of the index.
        const reading = readStoredIndex(true, storedId());
        await settle();
        t.mock.timers.tick(2000);
        assert.deepEqual(await reading, { state: null, id: null });
        release();
        await settle();
        assert.equal(idb.data.get(NAME), before);
        _resetStore();
        assert.ok(await read());
    });
}

test("with a store that is full or blocked, nothing throws and nothing is found", async () => {
    for (const fail of ["put", "open"]) {
        idb.fail = fail;
        await store(indexAt(HEAD));
        assert.equal(await read(), null, fail);
    }
    delete globalThis.indexedDB;
    await store(indexAt(HEAD));
    assert.equal(await read(), null);
});

const isSale = ({ event }) => event === "TokenPurchased";

test("a stored index counts only if its transaction is carried out", async (t) => {
    await store(indexAt(HEAD));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // It has read the index, but does not end.
    const release = idb.hold("commit");
    const reading = read(HEAD, true);
    await settle();
    t.mock.timers.tick(2000);
    assert.equal(await reading, null);
    release();
});

test("a corrected index that cannot be stored does not leave the old one", async () => {
    await store(indexAt(HEAD));
    idb.fail = "put";
    await store(indexAt(HEAD, (log) => !isSale(log)));
    idb.fail = null;
    assert.equal(await read(), null);

    // One that another tab stored stays.
    await store(indexAt(HEAD));
    const other = storedId();
    idb.fail = "put";
    assert.deepEqual(await storeIndex(indexAt(HEAD), "0x00"), {
        storedId: "0x00",
        overtaken: true,
    });
    assert.equal(storedId(), other);
});

test("an index that fits only once the old one is gone is stored", async () => {
    await store(indexAt(HEAD - 10));
    idb.room = 1.5 * idb.data.get(NAME).length;
    const before = idb.opened;
    const { storedId: id } = await storeIndex(indexAt(HEAD), storedId());
    assert.equal(idb.opened - before, 3, "refused, a mark, then stored");
    assert.equal((await read()).lastIndexedBlock, HEAD);
    assert.equal(id, storedId());
});

test("an index that another tab stores into the room just made stays", async () => {
    await store(indexAt(HEAD));
    const other = idb.data.get(NAME);
    await store(indexAt(HEAD - 10));
    idb.room = 1.5 * other.length;
    const last = idb.opened + 3;
    const { open } = idb;
    idb.open = () => {
        const request = open();
        if (idb.opened === last) {
            idb.data.set(NAME, other);
        }
        return request;
    };
    const { overtaken } = await storeIndex(indexAt(HEAD - 5), storedId());
    assert.equal(idb.opened, last);
    assert.equal(overtaken, true);
    assert.equal(idb.data.get(NAME), other);
});

test("only a scan that started from the stored index replaces it", async () => {
    const { storedId: first, overtaken } = await store(indexAt(HEAD));
    assert.equal(overtaken, false);
    assert.equal(first, storedId());

    // Two tabs start from it. The one that stores last read the chain first.
    const corrected = indexAt(HEAD, (log) => !isSale(log));
    const { storedId: second } = await storeIndex(corrected, first);
    assert.notEqual(second, first);
    for (const basedOn of [first, null, "0x00"]) {
        for (const block of [HEAD, HEAD + 10]) {
            assert.deepEqual(await storeIndex(indexAt(block), basedOn), {
                storedId: basedOn,
                overtaken: true,
            });
        }
    }
    assert.equal(storedId(), second);
    assert.equal((await read()).sales.length, 0);

    // The next copy starts from the correction, and gets an id of its own even
    // if nothing in it is new.
    const { storedId: third } = await storeIndex(corrected, second);
    assert.notEqual(third, second);
});

test("an index that was deleted during the scan is not stored again", async () => {
    const { storedId: basedOn } = await store(indexAt(HEAD));
    idb.data.clear();
    assert.deepEqual(await storeIndex(indexAt(HEAD), basedOn), {
        storedId: basedOn,
        overtaken: false,
    });
    assert.equal(idb.data.size, 0);
});

for (const same of [true, false]) {
    test(`a damaged index with ${same ? "the same" : "another"} id at the end of a scan is not a usable copy`, async () => {
        const { id } = await readStoredIndex(true);
        const { storedId } = await storeIndex(indexAt(HEAD), id);
        const basedOn = same ? storedId : id;
        const saved = JSON.parse(idb.data.get(NAME));
        saved.index = saved.index.slice(0, -1);
        const damaged = JSON.stringify(saved);
        idb.data.set(NAME, damaged);
        assert.equal((await readStoredIndex(false)).state, null);
        assert.deepEqual(await storeIndex(indexAt(HEAD + 1), basedOn), {
            storedId: basedOn,
            overtaken: false,
        });
        assert.equal(idb.data.get(NAME), damaged);
    });
}

test("an index takes the place of one that cannot be read", async () => {
    await store(indexAt(HEAD));
    idb.data.set(NAME, idb.data.get(NAME).slice(0, -1));
    await store(indexAt(HEAD));
    assert.equal((await read()).lastIndexedBlock, HEAD);
});

/** Rewrite the stored index as a consistent one, so only `edit` is wrong. */
function tamper(edit) {
    const stored = JSON.parse(idb.data.get(NAME));
    const parts = {
        scope: JSON.parse(stored.scope),
        index: JSON.parse(stored.index),
        id: stored.id,
    };
    edit(parts);
    const scope = JSON.stringify(parts.scope);
    const index = JSON.stringify(parts.index);
    const { id } = parts;
    const digest = ethers.utils.id(JSON.stringify([scope, id, index]));
    idb.data.set(NAME, JSON.stringify({ scope, id, index, digest }));
}

const MARKETPLACE = config.contractAddresses.v1.marketplace.toLowerCase();
const eventOf = ({ events }, kind) =>
    Object.values(events).find(({ event }) => event === kind);
const DOUBTFUL = {
    ...Object.fromEntries(
        ["events", "settlements", "creators", "coverage"].flatMap((part) => [
            [`no ${part}`, () => tamper(({ index }) => delete index[part])],
            [
                `${part} that are a list`,
                () =>
                    tamper(({ index }) => {
                        index[part] = [];
                    }),
            ],
        ])
    ),
    "a listing without its amount": () =>
        tamper(({ index }) => delete eventOf(index, "TokenListed").amount),
    "a sale whose price is a number": () =>
        tamper(({ index }) => {
            eventOf(index, "TokenPurchased").price = 1;
        }),
    "a transfer without its receiver": () =>
        tamper(({ index }) => delete eventOf(index, "TransferSingle").to),
    "an event of an unknown kind": () =>
        tamper(({ index }) => {
            eventOf(index, "TokenListed").event = "TokenListedAgain";
        }),
    "an event under the id of another": () =>
        tamper(({ index }) => {
            eventOf(index, "TokenListed").logIndex += 1;
        }),
    "an event that carries another id": () =>
        tamper(({ index }) => {
            eventOf(index, "TokenListed").id = "1:0:0:0";
        }),
    "a last block before the first one": () =>
        tamper(({ index }) => {
            Object.assign(index, { events: {}, settlements: {}, creators: {} });
            index.lastIndexedBlock = 1;
            Object.values(index.coverage).forEach((range) => (range.toBlock = 1));
        }),
    "an id that is not one": () =>
        tamper((parts) => {
            parts.id = "1";
        }),
    "an event past the last block": () =>
        tamper(({ index }) => {
            const [record] = Object.values(index.events);
            const id = `${HEAD + 1}:0:0:0`;
            index.events[id] = {
                ...record,
                blockNumber: HEAD + 1,
                transactionIndex: 0,
                logIndex: 0,
                subIndex: 0,
                id,
            };
        }),
    "a fee split of no sale": () =>
        tamper(({ index }) => {
            index.settlements["1:0:0:0"] = { legsAgree: true, observedLegs: [] };
        }),
    "a fee split without its check": () =>
        tamper(({ index }) => {
            const { id } = eventOf(index, "TokenPurchased");
            index.settlements[id] = { observedLegs: [] };
        }),
    "a fee split without its payments": () =>
        tamper(({ index }) => {
            const { id } = eventOf(index, "TokenPurchased");
            index.settlements[id] = { legsAgree: true };
        }),
    "a creator that is missing": () =>
        tamper(({ index }) => {
            index.creators["text:1"] = { blockNumber: HEAD };
        }),
    "a creator read at no block": () =>
        tamper(({ index }) => {
            index.creators["text:1"] = { creator: CREATOR };
        }),
    "no id": () =>
        tamper((parts) => {
            parts.id = null;
        }),
    "another id": () => {
        const stored = JSON.parse(idb.data.get(NAME));
        stored.id = `0x${"0".repeat(32)}`;
        idb.data.set(NAME, JSON.stringify(stored));
    },
    "another schema version": () =>
        tamper(({ scope }) => {
            scope.schema += 1;
        }),
    "another schema version inside": () =>
        tamper(({ index }) => {
            index.version += 1;
        }),
    "another chain": () =>
        tamper(({ scope }) => {
            scope.chainId = 206;
        }),
    "another contract address": () =>
        tamper(({ scope }) => {
            scope.addresses.text = scope.addresses.image;
        }),
    "another first block": () =>
        tamper(({ scope }) => {
            scope.firstBlocks.text += 1;
        }),
    "a truncated payload": () =>
        idb.data.set(NAME, idb.data.get(NAME).slice(0, 500)),
    "a payload that is not JSON": () => idb.data.set(NAME, "not json"),
    "a payload that is not text": () => idb.data.set(NAME, { events: {} }),
    "one changed digit": () => {
        const text = idb.data.get(NAME);
        const changed = text.replace('\\"value\\":\\"', '\\"value\\":\\"9');
        assert.notEqual(changed, text);
        idb.data.set(NAME, changed);
    },
    "events that cannot be folded": () =>
        tamper(({ index }) => {
            index.events.broken = null;
        }),
    "a last block below the first block": () =>
        tamper(({ index }) => {
            index.lastIndexedBlock = config.firstBlocks.v1.text - 1;
            for (const range of Object.values(index.coverage)) {
                range.toBlock = index.lastIndexedBlock;
            }
        }),
    "no last block": () =>
        tamper(({ index }) => {
            index.lastIndexedBlock = null;
        }),
    "a contract that was not scanned": () =>
        tamper(({ index }) => {
            delete index.coverage[MARKETPLACE];
        }),
    "a contract scanned from too late": () =>
        tamper(({ index }) => {
            index.coverage[MARKETPLACE].fromBlock += 1;
        }),
    "a contract scanned to an earlier block": () =>
        tamper(({ index }) => {
            index.coverage[MARKETPLACE].toBlock -= 1;
        }),
};

for (const [what, damage] of Object.entries(DOUBTFUL)) {
    test(`a stored index with ${what} is deleted, not used`, async () => {
        await store(indexAt(HEAD));
        damage();
        assert.equal(await read(), null);
        assert.ok(isMark());
    });
}

test("rewriting the stored index unchanged keeps it valid", async () => {
    await store(indexAt(HEAD));
    tamper(() => {});
    assert.deepEqual(await read(), indexAt(HEAD));
});

test("a wallet's RPC changes nothing that is stored", async () => {
    const nothing = { state: null, id: null };
    assert.deepEqual(await readStoredIndex(false), nothing);
    assert.equal(idb.data.size, 0);
    await store(indexAt(HEAD));
    assert.ok((await readStoredIndex(false)).state);
    for (const text of [idb.data.get(NAME), "broken"]) {
        idb.data.set(NAME, text);
        const { state } = await readStoredIndex(false, storedId());
        assert.equal(state, null);
        assert.equal(idb.data.get(NAME), text);
    }
});

test("a rejected index gives way to a mark, but not one stored in its place", async () => {
    const { storedId: rejected } = await store(indexAt(HEAD));
    const { storedId: other } = await store(indexAt(HEAD + 200));
    const kept = await readStoredIndex(true, rejected);
    assert.equal(kept.id, other);
    assert.equal(kept.state.lastIndexedBlock, HEAD + 200);

    const { state, id } = await readStoredIndex(true, other);
    assert.equal(state, null);
    assert.equal(id, storedId());
    assert.ok(isMark());
    // The next load goes on from the same mark.
    assert.deepEqual(await readStoredIndex(true), { state: null, id });
});

test("without room even for a mark, an index that cannot be used is deleted", async () => {
    const { storedId: id } = await store(indexAt(HEAD));
    idb.fail = "put";
    const found = await readStoredIndex(true, id);
    assert.equal(found.state, null);
    assert.equal(found.id, null, "no mark was stored");
    assert.equal(idb.data.size, 0);
    idb.fail = null;
    await storeIndex(indexAt(HEAD), found.id);
    assert.equal(idb.data.size, 0, "this load stores nothing");
});

test("an index that came and went during a scan keeps that scan's from being stored", async () => {
    const { id } = await readStoredIndex(true);
    // Another tab stores its correction, and then finds no room for the next.
    await store(indexAt(HEAD, (log) => !isSale(log)));
    idb.fail = "put";
    await store(indexAt(HEAD + 1, (log) => !isSale(log)));
    idb.fail = null;
    for (const next of [() => {}, () => readStoredIndex(true)]) {
        await next();
        const { overtaken } = await storeIndex(indexAt(HEAD), id);
        assert.equal(overtaken, false);
        assert.equal(await read(), null);
    }
});

test("an empty creator is not kept", async () => {
    const authors = {
        "text:1": CREATOR,
        "image:1": ethers.constants.AddressZero,
    };
    const state = await resolveCreators(indexAt(HEAD), {
        authorOf: async (address, id) =>
            authors[
                `${
                    address === config.contractAddresses.v1.text
                        ? "text"
                        : "image"
                }:${id}`
            ] ?? null,
    });
    assert.equal(Object.keys(state.creators).length, 3);
    const found = withoutEarlyReads(state);
    assert.deepEqual(Object.keys(found.creators), ["text:1"]);
    assert.equal(found.tokens["image:1"].creatorKnown, false);
});

test("a fee split read before its receipt was there is not kept", async () => {
    const state = indexAt(HEAD);
    const [first, second] = state.sales;
    const split = {
        total: "1",
        platformFee: "0",
        creatorFee: "0",
        sellerProceeds: "1",
        platformFeeBps: 500,
        paymentToken: first.paymentToken,
    };
    const found = withoutEarlyReads({
        ...state,
        settlements: {
            [first.id]: { ...split, observedLegs: [], legsAgree: false },
            [second.id]: { ...split, observedLegs: ["2"], legsAgree: false },
        },
    });
    assert.deepEqual(Object.keys(found.settlements), [second.id]);
    assert.deepEqual(
        found.sales.map(({ settlement }) => settlement === null),
        [true, false]
    );
});

/** A log that mints two tokens. The recorded chain has none like it. */
function batchLog() {
    const { iface } = CONTRACTS.find(({ name }) => name === "text");
    const { data, topics } = iface.encodeEventLog("TransferBatch", [
        CREATOR,
        ethers.constants.AddressZero,
        CREATOR,
        [8, 9],
        [2, 3],
    ]);
    const { name: event, args } = iface.parseLog({ data, topics });
    return {
        address: config.contractAddresses.v1.text,
        blockNumber: 3697000,
        transactionIndex: 1,
        logIndex: 2,
        transactionHash: `0x${"5".repeat(64)}`,
        event,
        args,
    };
}

/** One log of each kind the index records, plus a creator and a fee split. */
async function smallIndex() {
    const kept = new Set();
    const small = await resolveCreators(
        ingest(
            indexAt(HEAD, ({ event }) => !kept.has(event) && kept.add(event)),
            [batchLog()]
        ),
        { authorOf: async () => CREATOR }
    );
    return annotateSale(small, small.sales[0].id, {
        platformFeeBps: 500,
        royaltyAmount: "0",
        royaltyReceiver: CREATOR,
        receiptLegs: [{ value: "1" }],
    });
}

const STORED_SHAPE = {
    version: 1,
    events: {
        "3694276:0:0:0": {
            event: "TokenListed",
            blockNumber: 3694276,
            transactionIndex: 0,
            logIndex: 0,
            transactionHash: "0xd1ae689c587191269aaaeab5d012e35dd14c33685a2dad41c202b7c437de14fc",
            subIndex: 0,
            nftAddress: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
            tokenId: "1",
            listingId: "0",
            seller: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            amount: "1",
            paymentToken: "0xEd8c5530a0A086a12f57275728128a60DFf04230",
            price: "50000000000000000000",
            id: "3694276:0:0:0"
        },
        "3695146:0:0:0": {
            event: "TokenDelisted",
            blockNumber: 3695146,
            transactionIndex: 0,
            logIndex: 0,
            transactionHash: "0x992c0a7956627ed4503ac5b3d281c9e53db0e4f5906e4db096b5aca01166b974",
            subIndex: 0,
            nftAddress: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
            tokenId: "1",
            listingId: "0",
            seller: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            id: "3695146:0:0:0"
        },
        "3696011:0:0:0": {
            event: "TokenPurchased",
            blockNumber: 3696011,
            transactionIndex: 0,
            logIndex: 0,
            transactionHash: "0x49d5516e8ed4ffe1c43d0737a1906163e825d102b48a23f79cc582d5471c1cfa",
            subIndex: 0,
            nftAddress: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
            tokenId: "1",
            listingId: "1",
            seller: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            buyer: "0x90e839B02e0285bf3dC52FaeB96a967352e4f2f4",
            amount: "1",
            paymentToken: "0xEd8c5530a0A086a12f57275728128a60DFf04230",
            price: "1000000000000000000",
            id: "3696011:0:0:0"
        },
        "3694261:0:0:0": {
            event: "TransferSingle",
            blockNumber: 3694261,
            transactionIndex: 0,
            logIndex: 0,
            transactionHash: "0x09c543288f9479c1c9f103efae331427b151a6080081efabf5770f258b60f0f6",
            subIndex: 0,
            nftAddress: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
            tokenId: "1",
            operator: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            from: "0x0000000000000000000000000000000000000000",
            to: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            value: "100",
            id: "3694261:0:0:0"
        },
        "3697000:1:2:0": {
            event: "TransferBatch",
            blockNumber: 3697000,
            transactionIndex: 1,
            logIndex: 2,
            transactionHash: "0x5555555555555555555555555555555555555555555555555555555555555555",
            subIndex: 0,
            nftAddress: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
            tokenId: "8",
            operator: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            from: "0x0000000000000000000000000000000000000000",
            to: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            value: "2",
            id: "3697000:1:2:0"
        },
        "3697000:1:2:1": {
            event: "TransferBatch",
            blockNumber: 3697000,
            transactionIndex: 1,
            logIndex: 2,
            transactionHash: "0x5555555555555555555555555555555555555555555555555555555555555555",
            subIndex: 1,
            nftAddress: "0x8974168eC4c942C6D34161e994A759DC3F19b5a8",
            tokenId: "9",
            operator: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            from: "0x0000000000000000000000000000000000000000",
            to: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            value: "3",
            id: "3697000:1:2:1"
        }
    },
    settlements: {
        "3696011:0:0:0": {
            total: "1000000000000000000",
            platformFee: "50000000000000000",
            creatorFee: "0",
            sellerProceeds: "950000000000000000",
            platformFeeBps: 500,
            paymentToken: "0xEd8c5530a0A086a12f57275728128a60DFf04230",
            observedLegs: [
                "1"
            ],
            legsAgree: false
        }
    },
    creators: {
        "text:1": {
            creator: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            blockNumber: 14724734
        },
        "text:8": {
            creator: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            blockNumber: 14724734
        },
        "text:9": {
            creator: "0x12BD0b15D5010De455DCe7944265Fe1D35a84023",
            blockNumber: 14724734
        }
    },
    coverage: {
        "0xca396a95e0eb8b6804e25f9db131780a60564047": {
            fromBlock: 2232125,
            toBlock: 14724734
        },
        "0x8974168ec4c942c6d34161e994a759dc3f19b5a8": {
            fromBlock: 2234593,
            toBlock: 14724734
        },
        "0xde63a95387b89679869591351f5bfd897dc87dfb": {
            fromBlock: 2232056,
            toBlock: 14724734
        }
    },
    lastIndexedBlock: 14724734
};

test("the shape of the stored index changes only with its version", async () => {
    const small = await smallIndex();
    await store(small);
    assert.deepEqual(await read(), small);
    const { index } = JSON.parse(idb.data.get(NAME));
    assert.deepEqual(
        JSON.parse(index),
        STORED_SHAPE,
        "What browsers store has changed. Raise INDEX_SCHEMA_VERSION in " +
            "src/common/indexer.js, or returning visitors keep the old " +
            "records, then update STORED_SHAPE."
    );
});

test("a stored index with any field missing or wrong is deleted, not used", async () => {
    await store(await smallIndex());
    const good = idb.data.get(NAME);
    const isRefused = async (edit, what) => {
        idb.data.set(NAME, good);
        tamper(({ index }) => edit(index));
        assert.equal(await read(), null, what);
        assert.ok(isMark(), `${what}, and it is still stored`);
    };
    let checked = 0;
    for (const part of ["events", "settlements", "creators"]) {
        for (const [key, entry] of Object.entries(STORED_SHAPE[part])) {
            for (const field of Object.keys(entry)) {
                const what = `${part} ${key} ${field}`;
                await isRefused((index) => {
                    delete index[part][key][field];
                }, `${what} missing`);
                for (const wrong of ["bad", "-1", -1, 1.5, null]) {
                    await isRefused((index) => {
                        index[part][key][field] = wrong;
                    }, `${what} is ${wrong}`);
                }
                checked += 1;
            }
        }
    }
    assert.ok(checked > 80);

    const [sale] = Object.keys(STORED_SHAPE.settlements);
    const others = Object.keys(STORED_SHAPE.events).filter((id) => id !== sale);
    await isRefused((index) => {
        index.settlements[others[0]] = index.settlements[sale];
    }, "a fee split of an event that is no sale");
    await isRefused((index) => {
        index.settlements[sale].observedLegs = ["bad"];
    }, "a payment that is no amount");
    await isRefused((index) => {
        const { from, to } = index.events["3694261:0:0:0"];
        index.events["3694261:0:0:0"].to = to.toLowerCase();
        assert.notEqual(from, to);
    }, "an address in another spelling");
    await isRefused((index) => {
        index.creators["text:1"].creator = ethers.constants.AddressZero;
    }, "a creator with the zero address");

    const { MaxUint256 } = ethers.constants;
    const setAmount = (amount) => (index) => {
        index.events["3694276:0:0:0"].amount = amount;
    };
    await isRefused(setAmount(MaxUint256.add(1).toString()), "past uint256");
    await isRefused(setAmount("9".repeat(78)), "78 digits past uint256");
    await isRefused(setAmount("01"), "a leading zero");
    await isRefused((index) => {
        index.creators["text:1"].blockNumber = 2 ** 53;
    }, "a block that is no safe integer");

    idb.data.set(NAME, good);
    tamper(({ index }) => setAmount(MaxUint256.toString())(index));
    assert.ok(await read());
});

// ---------------------------------------------------------------------------
// Tabs taking turns
// ---------------------------------------------------------------------------

/** Lets every promise that can settle do so. */
async function settle() {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/** Moves the clock on in steps, so timers set along the way also run. */
async function advance(t, ms) {
    for (let passed = 0; passed < ms; passed += 500) {
        t.mock.timers.tick(500);
        await settle();
    }
}

function mockClock(t) {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
    t.mock.method(performance, "now", Date.now);
    // A mocked timer runs in the context that moves the clock. Keep each one in
    // the tab that set it, or `document` would be nobody's.
    for (const name of ["setInterval", "setTimeout"]) {
        const set = globalThis[name];
        globalThis[name] = (callback, ms) =>
            set(AsyncLocalStorage.bind(callback), ms);
    }
}

/**
 * `tab` loading, with a scan the test drives: `answer()` is one range arriving,
 * `finish()` and `fail()` end the scan. `runs` has one entry per scan started.
 */
function load(tab) {
    const runs = [];
    const job = { runs, result: null };
    job.done = tab
        .run(() =>
            scanInTurn(
                (progress) =>
                    new Promise((resolve, reject) => {
                        runs.push({
                            answer() {
                                try {
                                    progress();
                                } catch (error) {
                                    reject(error);
                                    throw error;
                                }
                            },
                            finish: resolve,
                            fail: reject,
                        });
                    })
            )
        )
        .then(
            (value) => (job.result = { value }),
            (error) => (job.result = { error })
        );
    return job;
}

test("tabs opened together scan one after another", async (t) => {
    mockClock(t);
    const tabs = [openTab(), openTab(), openTab()].map(load);
    await settle();
    const started = () => tabs.map(({ runs }) => runs.length);
    assert.deepEqual(started(), [1, 0, 0]);

    // 30 s of scanning, with an answer every half second: nobody takes over.
    for (let i = 0; i < 60; i++) {
        tabs[0].runs[0].answer();
        await advance(t, 500);
    }
    assert.deepEqual(started(), [1, 0, 0]);

    tabs[0].runs[0].finish("a");
    await settle();
    assert.deepEqual(tabs[0].result, { value: "a" });
    assert.deepEqual(started(), [1, 1, 0]);
    tabs[1].runs[0].finish("b");
    await settle();
    tabs[2].runs[0].finish("c");
    await settle();
    assert.deepEqual(tabs[2].result, { value: "c" });
    assert.equal(BroadcastChannel.open.size, 0, "no channel is left open");
});

test("a scan that fails shows its error in that tab, and the next tab scans", async (t) => {
    mockClock(t);
    const [first, second] = [openTab(), openTab()].map(load);
    await settle();
    const refused = new Error("busy");
    first.runs[0].fail(refused);
    await settle();
    assert.equal(first.result.error, refused);
    assert.equal(first.runs.length, 1);
    second.runs[0].finish("ok");
    await settle();
    assert.deepEqual(second.result, { value: "ok" });
});

test("a visible tab takes over after 10 s also when the clock is put back", async (t) => {
    mockClock(t);
    const first = load(openTab({ hidden: true }));
    await settle();
    first.runs[0].answer();
    const second = load(openTab());
    await settle();
    const { now } = Date;
    t.mock.method(Date, "now", () => now() - 3600000);
    await advance(t, SILENCE_LIMIT_MS + 1000);
    assert.equal(second.runs.length, 1);
    // Its own progress is heard too, so nobody takes over from it.
    const third = load(openTab());
    for (let i = 0; i < 30; i++) {
        second.runs[0].answer();
        await advance(t, 500);
    }
    assert.equal(third.runs.length, 0);
    // Put back again while it scans.
    t.mock.method(Date, "now", () => now() - 7200000);
    for (let i = 0; i < 30; i++) {
        second.runs[0].answer();
        await advance(t, 500);
    }
    assert.equal(third.runs.length, 0);
    second.runs[0].finish("ok");
});

test("a visible tab takes over after 10 s without progress, and the other one stops", async (t) => {
    mockClock(t);
    assert.equal(SILENCE_LIMIT_MS, 10000);
    const slow = openTab({ hidden: true });
    const first = load(slow);
    await settle();
    first.runs[0].answer();
    const second = load(openTab());
    await advance(t, SILENCE_LIMIT_MS - 1000);
    assert.equal(second.runs.length, 0);
    await advance(t, 2000);
    assert.equal(second.runs.length, 1);

    // The answer that arrives late ends the old scan instead of adding to it.
    assert.throws(() => first.runs[0].answer(), /took over/);
    assert.equal(first.result, null, "it waits for its next turn");
    second.runs[0].finish("ok");
    await settle();
    assert.deepEqual(second.result, { value: "ok" });
    assert.equal(first.runs.length, 2);
    first.runs[1].finish("later");
    await settle();
    assert.deepEqual(first.result, { value: "later" });
});

test("a hidden tab never takes over, until it is shown", async (t) => {
    mockClock(t);
    const first = load(openTab());
    await settle();
    const waiting = openTab({ hidden: true });
    const second = load(waiting);
    await advance(t, 5 * SILENCE_LIMIT_MS);
    assert.equal(second.runs.length, 0);
    waiting.show(true);
    await settle();
    assert.equal(second.runs.length, 1);
    first.runs[0].finish();
    second.runs[0].finish();
    await settle();
});

test("two visible tabs on an RPC that never answers both end in the error", async (t) => {
    mockClock(t);
    // Three attempts of 15 s with pauses of 300 and 600 ms: a call that gets no
    // answer fails after 45.9 s.
    const SCAN_FAILS_AFTER = 45900;
    assert.ok(SECOND_SILENCE_LIMIT_MS > SCAN_FAILS_AFTER);
    const jobs = [openTab(), openTab()].map((tab) => {
        const job = { result: null, scans: 0 };
        tab.run(() =>
            scanInTurn((progress) => {
                job.scans += 1;
                progress();
                return new Promise((_, reject) =>
                    setTimeout(
                        () => reject(new Error("busy")),
                        SCAN_FAILS_AFTER
                    )
                );
            })
        ).catch((error) => (job.result = error.message));
        return job;
    });
    await settle();
    await advance(t, 120000);
    assert.deepEqual(
        jobs.map(({ result }) => result),
        ["busy", "busy"]
    );
    assert.ok(jobs[0].scans + jobs[1].scans <= 3);
});

test("two visible tabs on an RPC that takes 12 s a call both end in data", async (t) => {
    mockClock(t);
    // Five answers, 12 s apart: each gap is long enough to be taken over. A tab
    // whose turn comes after a finished scan reads what that one stored.
    let stored = false;
    const jobs = [openTab(), openTab()].map((tab) => {
        const job = { result: null };
        tab.run(() =>
            scanInTurn(async (progress) => {
                for (let left = 5; left > 0 && !stored; left--) {
                    await new Promise((resolve) => setTimeout(resolve, 12000));
                    progress();
                }
                stored = true;
                return "data";
            })
        ).then((value) => (job.result = value));
        return job;
    });
    await settle();
    await advance(t, 120000);
    assert.deepEqual(
        jobs.map(({ result }) => result),
        ["data", "data"]
    );
});

test("each turn lost doubles the silence a tab allows", async (t) => {
    mockClock(t);
    // Two answers, 100 s apart: too long for the limits of 10 s and 60 s.
    const jobs = [openTab(), openTab()].map((tab) => {
        const job = { result: null };
        tab.run(() =>
            scanInTurn(async (progress) => {
                for (let i = 0; i < 2; i++) {
                    await new Promise((resolve) => setTimeout(resolve, 100000));
                    progress();
                }
                return "data";
            })
        ).then((value) => (job.result = value));
        return job;
    });
    await settle();
    await advance(t, 1200000);
    assert.deepEqual(
        jobs.map(({ result }) => result),
        ["data", "data"]
    );
});

const NFT_ABI = CONTRACTS.find(({ name }) => name === "text").iface;
const MARKETPLACE_ABI = CONTRACTS.find(({ name }) => name === "marketplace").iface;
const TRANSFER = new ethers.utils.Interface([
    "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** What the recorded chain answers to a creator, fee, royalty or receipt read. */
function answerRead(method, [request]) {
    if (method === "eth_getTransactionReceipt") {
        const place = {
            blockNumber: "0xe0ad00",
            blockHash: `0x${"1".repeat(64)}`,
            transactionHash: request,
            transactionIndex: "0x0",
        };
        const legs = fixture.purchaseReceiptLegs[request];
        return {
            ...place,
            from: CREATOR,
            to: CREATOR,
            contractAddress: null,
            gasUsed: "0x1",
            cumulativeGasUsed: "0x1",
            logsBloom: `0x${"0".repeat(512)}`,
            status: "0x1",
            type: "0x0",
            logs: legs.map(({ token, from, to, value }, i) => ({
                ...place,
                ...TRANSFER.encodeEventLog("Transfer", [from, to, value]),
                address: token,
                logIndex: ethers.utils.hexValue(i),
            })),
        };
    }
    const selector = request.data.slice(0, 10);
    if (selector === MARKETPLACE_ABI.getSighash("platformFeePercentage")) {
        return MARKETPLACE_ABI.encodeFunctionResult("platformFeePercentage", [500]);
    }
    const { name, args } = NFT_ABI.parseTransaction(request);
    if (name === "royaltyInfo") {
        const amount = args[1].div(10);
        return NFT_ABI.encodeFunctionResult(name, [CREATOR, amount]);
    }
    assert.ok(["authorOf", "textURI"].includes(name), name);
    return NFT_ABI.encodeFunctionResult(name, [name === "authorOf" ? CREATOR : "x"]);
}

/**
 * Our own RPC over the recorded chain. Log ranges come at once, and every other
 * call takes `ms`; those other than the head then end as `read` does. It is
 * ethers' own class, so a read that makes two calls takes twice as long here too.
 */
function slowRpc(ms, read, count) {
    const provider = new ethers.providers.StaticJsonRpcProvider(
        "http://127.0.0.1:1",
        { chainId: 207, name: "vinu" }
    );
    provider.send = async (method, params) => {
        const [filter] = params;
        if (method !== "eth_getLogs") {
            await new Promise((resolve) => setTimeout(resolve, ms));
            if (method === "eth_getBlockByNumber") return { number: filter };
            return method === "eth_blockNumber" ? HEAD : read(method, params);
        }
        const from = Number(filter.fromBlock);
        if (from === config.firstBlocks.v1.image) {
            count.scans += 1;
        }
        return Object.values(fixture.logs)
            .flat()
            .filter(
                ({ blockNumber }) =>
                    blockNumber >= from && blockNumber <= Number(filter.toBlock)
            );
    };
    return paceProvider(provider, (send) => send());
}

for (const [what, ms, read] of [
    ["are slow", 31000, answerRead],
    [
        "never get an answer",
        45900,
        () => {
            throw new Error("timeout");
        },
    ],
]) {
    test(`two visible tabs whose creator and sale reads ${what} both end in data`, async (t) => {
        mockClock(t);
        _resetIndex();
        _resetLogCache();
        const count = { scans: 0 };
        const results = [];
        for (const tab of [openTab(), openTab()]) {
            tab.run(() => loadIndex(slowRpc(ms, read, count))).then(
                ({ state }) => results.push(state),
                (error) => results.push(error)
            );
            // Both share these modules, so forget the load: a new tab has none.
            _resetIndex();
        }
        // All of it takes far longer than the 60 s of silence allowed.
        await advance(t, 900000);
        assert.equal(results.length, 2, "neither tab may go on forever");
        for (const state of results) {
            assert.equal(state.lastIndexedBlock, HEAD);
            assert.equal(state.sales.length, 2);
            assert.deepEqual(
                Object.values(state.settlements).map((s) => s.legsAgree),
                read === answerRead ? [true, true] : []
            );
        }
        assert.ok(count.scans <= 2, `${count.scans} scans from the start`);
        // Nothing is held any more.
        const next = load(openTab());
        await settle();
        assert.equal(next.runs.length, 1);
        next.runs[0].finish();
        await settle();
    });
}

test("a browser that drops the locks of a suspended page costs no scan and no turn", async (t) => {
    mockClock(t);
    const [first, second] = [openTab(), openTab()].map(load);
    await settle();
    // Safari does this when a page goes into the back/forward cache.
    navigator.locks.dropAll();
    await settle();
    first.runs[0].answer();
    assert.equal(first.runs.length, 1, "the scan goes on");
    assert.equal(second.runs.length, 0, "the other tab is back in the queue");
    first.runs[0].finish("a");
    await settle();
    assert.deepEqual(first.result, { value: "a" });
    second.runs[0].finish("b");
    await settle();
    assert.deepEqual(second.result, { value: "b" });
});

test("a browser that keeps dropping a request does not loop forever", async (t) => {
    mockClock(t);
    let requests = 0;
    define("navigator", {
        value: {
            locks: {
                request: async () => {
                    requests += 1;
                    throw abortError();
                },
            },
        },
    });
    const tab = load(openTab());
    await settle();
    assert.equal(requests, 4);
    tab.runs[0].finish("ok");
    await settle();
    assert.deepEqual(tab.result, { value: "ok" });
});

/** `navigator.locks` that answers request number n as `answer(n)` says. */
function scriptedLocks(answer) {
    const locks = { requests: 0 };
    locks.request = (name, options, run) => {
        locks.requests += 1;
        // A loop that never waits would hang the test instead of failing it.
        if (locks.requests > 20) return new Promise(() => {});
        return answer(locks.requests, run, options);
    };
    define("navigator", { value: { locks } });
    return locks;
}

for (const [name, requests] of [
    ["InvalidStateError", 2],
    ["SecurityError", 2],
    ["AbortError", 4],
]) {
    test(`a scan whose lock is lost for good to ${name} is finished, not repeated`, async (t) => {
        mockClock(t);
        let drop;
        const locks = scriptedLocks((n, run) => {
            if (n > 1) return Promise.reject(new DOMException("no", name));
            run({ name: NAME });
            return new Promise((_, reject) => (drop = reject));
        });
        const tab = load(openTab());
        await settle();
        drop(abortError());
        await settle();
        assert.equal(locks.requests, requests);
        // Long enough for the next answer to be told to the other tabs.
        await advance(t, 2000);
        tab.runs[0].answer();
        tab.runs[0].finish("ok");
        await settle();
        assert.equal(tab.runs.length, 1);
        assert.deepEqual(tab.result, { value: "ok" });
    });
}

test("a tab robbed of a lock it took by force waits its turn", async (t) => {
    mockClock(t);
    let drop;
    let last;
    const locks = scriptedLocks((n, run, options) => {
        last = options;
        if (n === 3) return Promise.resolve(run(null));
        return new Promise((_, reject) => {
            drop = reject;
            options.signal?.addEventListener("abort", () =>
                reject(abortError())
            );
            if (n === 2) run({ name: NAME });
        });
    });
    const tab = load(openTab());
    await advance(t, SILENCE_LIMIT_MS + 1000);
    assert.equal(last.steal, true);
    // Its own scan lasts longer than the next silence it allows.
    await advance(t, 2 * SECOND_SILENCE_LIMIT_MS);
    drop(abortError());
    await advance(t, SECOND_SILENCE_LIMIT_MS - 2000);
    assert.equal(locks.requests, 4);
    assert.equal(last.steal, undefined);
    assert.equal(last.signal.aborted, false);
    assert.equal(tab.runs.length, 1);
});

for (const [what, end, result] of [
    ["is done", "finish", { value: "ok" }],
    ["has failed", "fail", { error: "ok" }],
]) {
    test(`a scan that ${what} while its lock is lost ends the load`, async (t) => {
        mockClock(t);
        let drop;
        const locks = scriptedLocks((n, run) => {
            if (n > 1) return Promise.resolve(run(null));
            run({ name: NAME }).catch(() => {});
            return new Promise((_, reject) => (drop = reject));
        });
        const tab = load(openTab());
        await settle();
        // The scan ends first, and the browser reports the lost lock later.
        tab.runs[0][end]("ok");
        await settle();
        drop(abortError());
        await settle();
        assert.deepEqual(tab.result, result);
        assert.equal(tab.runs.length, 1);
        assert.equal(locks.requests, 1);
    });

    test(`a scan that ${what} while it asks for its lost lock ends the load`, async (t) => {
        mockClock(t);
        let drop;
        let answer;
        scriptedLocks((n, run) => {
            if (n > 1) {
                return new Promise((resolve) => {
                    answer = () => resolve(run(null));
                });
            }
            run({ name: NAME }).catch(() => {});
            return new Promise((_, reject) => (drop = reject));
        });
        const tab = load(openTab());
        await settle();
        drop(abortError());
        await settle();
        tab.runs[0][end]("ok");
        await settle();
        answer();
        await settle();
        assert.deepEqual(tab.result, result);
        assert.equal(tab.runs.length, 1);
    });
}

test("requests dropped before a turn do not hide that another tab took it over", async (t) => {
    mockClock(t);
    let drop;
    const locks = scriptedLocks((n, run) => {
        if (n <= 3) return Promise.reject(abortError());
        if (n === 5) return Promise.resolve(run(null));
        const scan = run({ name: NAME });
        return new Promise((resolve, reject) => {
            drop = reject;
            scan.then(resolve, reject);
        });
    });
    const tab = load(openTab());
    await settle();
    drop(abortError());
    await settle();
    assert.equal(locks.requests, 6);
    assert.equal(tab.runs.length, 2);
    assert.throws(tab.runs[0].answer, /took over/);
    tab.runs[1].finish("ok");
    await settle();
    assert.deepEqual(tab.result, { value: "ok" });
});

for (const [what, remove] of Object.entries({
    "Web Locks": () => define("navigator", { value: {} }),
    BroadcastChannel: () => define("BroadcastChannel", { value: undefined }),
    storage: () => {
        delete globalThis.indexedDB;
    },
    "room in storage": () => {
        idb.fail = "put";
    },
    "room in storage for an index": async () => {
        await store(indexAt(HEAD));
        idb.room = idb.data.get(NAME).length - 1;
        idb.data.clear();
    },
    "room for the stored index to grow": async () => {
        await store(indexAt(HEAD));
        idb.room = idb.data.get(NAME).length + 100;
    },
    "a browser that allows locks here": () =>
        define("navigator", {
            value: {
                locks: {
                    request: async () => {
                        throw new DOMException("denied", "SecurityError");
                    },
                },
            },
        }),
})) {
    test(`without ${what} each tab scans on its own at once`, async (t) => {
        await remove();
        mockClock(t);
        const tabs = [openTab(), openTab()].map(load);
        await settle();
        assert.deepEqual(
            tabs.map(({ runs }) => runs.length),
            [1, 1]
        );
        tabs.forEach(({ runs }) => {
            runs[0].answer();
            runs[0].finish("ok");
        });
        await settle();
        assert.deepEqual(tabs[1].result, { value: "ok" });
    });
}

test("trying out whether there is room leaves nothing behind", async (t) => {
    await store(indexAt(HEAD));
    const stored = idb.data.get(NAME);
    const written = [];
    const { set } = idb.data;
    idb.data.set = (key, value) => {
        if (value !== stored) written.push(key);
        return set.call(idb.data, key, value);
    };
    mockClock(t);
    const tab = load(openTab());
    await settle();
    tab.runs[0].finish("ok");
    await settle();
    assert.deepEqual([...idb.data], [[NAME, stored]]);
    assert.deepEqual(written, ["probe"], "the index itself is not written");
});
