import { ethers } from "ethers";
import config from "../config";
import { REORG_RESCAN_DEPTH } from "./eventScan";
import {
    deserialize,
    eventId,
    INDEX_SCHEMA_VERSION,
    serialize,
} from "./indexer";

/**
 * Keeps the index between visits, and lets tabs opened together share one scan.
 *
 * What is stored here decides which listings and owners a later visit shows, so
 * anything doubtful is deleted and scanned again rather than repaired.
 *
 * IndexedDB is the only store. A second one could hold another copy of the same
 * blocks, and localStorage cannot compare and write in one step.
 *
 * Nothing here throws because of storage: without it the index lives in the
 * tab's memory, and the next visit scans again.
 */
const NAME = "vinunft-index";

/** Where the last head that was found to be too low is kept. See `rejectStored`. */
const REJECTED = "rejected";

/** Where `canStore` tries out whether there is room. */
const PROBE = "probe";

/**
 * Some browsers never answer an IndexedDB request. The page waits this long
 * once, and then does without the store.
 */
const STORAGE_TIMEOUT_MS = 2000;

/** What a stored index must have been built from to be used by this build. */
const scope = () =>
    JSON.stringify({
        schema: INDEX_SCHEMA_VERSION,
        chainId: config.networks.main.chainId,
        addresses: config.contractAddresses.v1,
        firstBlocks: config.firstBlocks.v1,
    });

const newId = () => ethers.utils.hexlify(ethers.utils.randomBytes(16));
const isId = (value) => ethers.utils.isHexString(value, 16);

/**
 * What is stored while there is no index. It has an id of its own each time, so
 * a scan that began before an index was stored and deleted again can tell.
 */
const markOf = (id) => JSON.stringify({ id });

const digestOf = (builtFrom, id, index) =>
    ethers.utils.id(JSON.stringify([builtFrom, id, index]));

function encode({ state, id }) {
    const builtFrom = scope();
    const index = serialize(state);
    return JSON.stringify({
        scope: builtFrom,
        id,
        index,
        digest: digestOf(builtFrom, id, index),
    });
}

const isRecord = (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
/** A uint256, written as `BigNumber.toString` does. */
const isAmount = (value) =>
    typeof value === "string" &&
    /^(0|[1-9]\d*)$/.test(value) &&
    ethers.constants.MaxUint256.gte(value);
// As `getAddress` writes it: the fold tells owners apart by this text. It throws
// for anything else, and `decode` then refuses the index.
const isAddress = (value) => ethers.utils.getAddress(value) === value;

const TRANSFER = {
    operator: isAddress,
    from: isAddress,
    to: isAddress,
    value: isAmount,
};
const LISTING = { listingId: isAmount, seller: isAddress };
const PRICE = { amount: isAmount, paymentToken: isAddress, price: isAmount };

/** What each event holds, besides what all of them do. */
const EVENTS = new Map([
    ["TransferSingle", TRANSFER],
    ["TransferBatch", TRANSFER],
    ["TokenListed", { ...LISTING, ...PRICE }],
    ["TokenDelisted", LISTING],
    ["TokenPurchased", { ...LISTING, ...PRICE, buyer: isAddress }],
]);

const EVERY_EVENT = {
    blockNumber: isCount,
    transactionIndex: isCount,
    logIndex: isCount,
    subIndex: isCount,
    transactionHash: (value) => ethers.utils.isHexString(value, 32),
    nftAddress: isAddress,
    tokenId: isAmount,
};

const SETTLEMENT = {
    total: isAmount,
    platformFee: isAmount,
    creatorFee: isAmount,
    sellerProceeds: isAmount,
    platformFeeBps: isCount,
    paymentToken: isAddress,
    observedLegs: (value) => Array.isArray(value) && value.every(isAmount),
    legsAgree: (value) => typeof value === "boolean",
};

const CREATOR = {
    creator: (value) =>
        isAddress(value) && value !== ethers.constants.AddressZero,
    blockNumber: isCount,
};

const fits = (value, shape) =>
    isRecord(value) &&
    Object.entries(shape).every(([field, isValid]) => isValid(value[field]));

/**
 * Whether `index` has every part `serialize` writes, each with valid values. It
 * may also throw, for instance for an event of an unknown kind.
 */
function hasEveryPart(index) {
    const { events, settlements, creators, coverage, lastIndexedBlock } = index;
    return (
        [events, settlements, creators, coverage].every(isRecord) &&
        Object.entries(events).every(
            ([id, record]) =>
                fits(record, EVERY_EVENT) &&
                fits(record, EVENTS.get(record.event)) &&
                record.id === id &&
                eventId(record) === id &&
                record.blockNumber <= lastIndexedBlock
        ) &&
        Object.entries(settlements).every(
            ([id, settlement]) =>
                events[id]?.event === "TokenPurchased" &&
                fits(settlement, SETTLEMENT)
        ) &&
        Object.values(creators).every((entry) => fits(entry, CREATOR))
    );
}

/** Whether every contract was scanned from its first block to the same head. */
function isWhole({ coverage, lastIndexedBlock }) {
    return Object.entries(config.contractAddresses.v1).every(
        ([name, address]) => {
            const range = coverage[address.toLowerCase()];
            const firstBlock = config.firstBlocks.v1[name];
            return (
                Number.isInteger(lastIndexedBlock) &&
                lastIndexedBlock >= firstBlock &&
                range?.fromBlock === firstBlock &&
                range.toBlock === lastIndexedBlock
            );
        }
    );
}

/** The stored copy, or null if any part of it is not exactly as expected. */
function decode(text) {
    try {
        const { scope: builtFrom, id, index, digest } = JSON.parse(text);
        if (
            builtFrom !== scope() ||
            digest !== digestOf(builtFrom, id, index) ||
            !isId(id) ||
            !hasEveryPart(JSON.parse(index))
        ) {
            return null;
        }
        const state = deserialize(index);
        return isWhole(state) ? { state, id } : null;
    } catch (e) {
        return null;
    }
}

/** The index or the mark in `text` as { state, id }, or null if it is neither. */
function usable(text) {
    const index = decode(text);
    if (index) {
        return index;
    }
    try {
        const { id } = JSON.parse(text);
        return isId(id) && text === markOf(id) ? { state: null, id } : null;
    } catch (e) {
        return null;
    }
}

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(NAME);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

let silent = false;

export function _resetStore() {
    silent = false;
}

/**
 * Run `use(store)` in one transaction, so no other tab can store something
 * between what it reads and what it writes. Returns whether it was carried out.
 * After a timeout a late answer does nothing, because it would act on an old
 * head. Only a write that the browser is already committing can still land.
 */
async function inStore(use) {
    if (silent) {
        return false;
    }
    let transaction = null;
    let expired = false;
    const work = async () => {
        const db = await openDatabase();
        try {
            if (expired) {
                return;
            }
            await new Promise((resolve, reject) => {
                transaction = db.transaction(NAME, "readwrite");
                transaction.oncomplete = resolve;
                transaction.onabort = () => reject(transaction.error);
                use(transaction.objectStore(NAME));
            });
        } finally {
            db.close();
        }
    };
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            silent = true;
            expired = true;
            reject();
            try {
                transaction?.abort();
            } catch (e) {
                // It has just ended.
            }
        }, STORAGE_TIMEOUT_MS);
    });
    try {
        await Promise.race([work(), timeout]);
        return true;
    } catch (e) {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * What is stored, as { state, id }. Without a usable index, `state` is null and
 * `id` is that of the mark in its place.
 *
 * An index that is not exactly as expected, or has the id `rejectedId`, is not
 * used. If `ownRpc`, a mark takes its place, and also that of nothing at all. A
 * wallet's RPC may be on another chain or far behind, so it changes nothing.
 *
 * `rejection` is what `rejectStored` left, if it is there.
 */
export async function readStoredIndex(ownRpc, rejectedId = null) {
    const nothing = { state: null, id: null };
    let found;
    /** Read the store, and `discard` what cannot be used, which leaves `id`. */
    const look = (discard, id) => {
        found = nothing;
        let rejection = {};
        return inStore((store) => {
            readRejection(store, (last) => {
                rejection = last ? { rejection: last } : {};
            });
            const read = store.get(NAME);
            read.onsuccess = () => {
                const stored = usable(read.result);
                if (stored && stored.id !== rejectedId) {
                    found = stored;
                } else if (ownRpc) {
                    discard(store);
                    found = { state: null, id };
                }
                found = { ...found, ...rejection };
            };
        });
    };
    const id = newId();
    if (!(await look((store) => store.put(markOf(id), NAME), id))) {
        // There may be no room even for a mark. Then this load has no id to
        // store its result by.
        await look((store) => store.delete(NAME), null);
    }
    return found;
}

/** Give `use` the last rejection as { id, head }, or null. */
function readRejection(store, use) {
    const read = store.get(REJECTED);
    read.onsuccess = () => {
        let last = null;
        try {
            const { id, head } = JSON.parse(read.result);
            last = isId(id) && isCount(head) ? { id, head } : null;
        } catch (e) {
            // There is none.
        }
        use(last);
    };
}

/**
 * Our RPC gave `head`, far below what this tab has read. Whatever is stored that goes
 * too far past it gives way to a mark, whoever stored it. `head` is left for the tabs
 * that still hold such an index or logs: once the chain has caught up, theirs would
 * look right. If a tab has not seen the one before yet, the lower of the two counts.
 *
 * Returns { id, last, copyId }: the id of this rejection, the one before it, and the
 * id of the copy, which must not be used again even if it could not be deleted.
 */
export async function rejectStored(head) {
    const id = newId();
    let last = null;
    let copyId = null;
    const reject = (write) =>
        inStore((store) => {
            readRejection(store, (found) => (last = found));
            const read = store.get(NAME);
            read.onsuccess = () => {
                const stored = usable(read.result);
                copyId =
                    stored?.state?.lastIndexedBlock > head + REORG_RESCAN_DEPTH
                        ? stored.id
                        : null;
                write(store);
            };
        });
    const isLeft = await reject((store) => {
        if (copyId) {
            store.put(markOf(newId()), NAME);
        }
        const lowest = Math.min(head, last?.head ?? head);
        store.put(JSON.stringify({ id, head: lowest }), REJECTED);
    });
    if (!isLeft) {
        await reject((store) => copyId && store.delete(NAME));
    }
    return { id, last, copyId };
}

/**
 * Store `state` under a new id, in place of the index or mark its scan started
 * from, which has the id `basedOn`. If that is gone, nothing is stored: `state`
 * may hold what another tab found to be gone.
 *
 * If `state` does not fit, a mark takes the place of the older index, or it is
 * deleted, as far as the browser allows: a reorg may have dropped something that
 * is still in it. That may also make the room.
 *
 * Returns { storedId, overtaken }: the id under which `state` is stored, or else
 * `basedOn`, and whether another tab has stored an index since.
 */
export async function storeIndex(state, basedOn) {
    const id = newId();
    const text = encode({ state, id });
    let overtaken = false;
    /** Whether `write` was carried out on what has the id `expected`. */
    const replace = async (expected, write) => {
        let written = false;
        const done = await inStore((store) => {
            const read = store.get(NAME);
            read.onsuccess = () => {
                const current = usable(read.result);
                written = current !== null && current.id === expected;
                overtaken = !written && Boolean(current?.state);
                if (written) {
                    write(store);
                }
            };
        });
        return done && written;
    };
    const put = (value) => (store) => store.put(value, NAME);

    let stored = await replace(basedOn, put(text));
    if (!stored && !overtaken) {
        const markId = newId();
        if (await replace(basedOn, put(markOf(markId)))) {
            stored = await replace(markId, put(text));
        } else {
            await replace(basedOn, (store) => store.delete(NAME));
        }
    }
    return { storedId: stored ? id : basedOn, overtaken };
}

/**
 * Whether a scan's result can be stored, found by storing as much again next to
 * the present index: a full store can still be read, and still takes the same
 * text once more.
 */
async function canStore() {
    const stored = await inStore((store) => {
        const read = store.get(NAME);
        read.onsuccess = () => {
            const size = Math.max(20000, read.result?.length ?? 0);
            store.put(" ".repeat(size), PROBE);
        };
    });
    // In a transaction of its own: the browser checks the room as one ends.
    await inStore((store) => store.delete(PROBE));
    return stored;
}

/** How long the scanning tab may show no progress before a visible one takes over. */
export const SILENCE_LIMIT_MS = 10000;

/**
 * The same, for a tab that has lost its turn once. A call the RPC never answers
 * takes 46 s to fail with its retries. Two visible tabs that took over from each
 * other sooner than that would never get to show the error. The limit doubles
 * with each further turn lost, so a longer silence cannot repeat it either.
 */
export const SECOND_SILENCE_LIMIT_MS = 60000;

const PROGRESS_EVERY_MS = 1000;

// Times are measured with `performance.now()`: the computer's clock can be put
// back, and a tab would then wait that much longer.

/**
 * Call `onSilence` once, when this tab is visible and `isSilent()`. A hidden tab
 * leaves the scan alone, because browsers slow its timers. Returns a stop.
 */
function watchForSilence(isSilent, onSilence) {
    const stop = () => {
        clearInterval(timer);
        document.removeEventListener("visibilitychange", check);
    };
    const check = () => {
        if (document.visibilityState !== "hidden" && isSilent()) {
            stop();
            onSilence();
        }
    };
    const timer = setInterval(check, 1000);
    document.addEventListener("visibilitychange", check);
    return stop;
}

/**
 * Run `scan` while no other tab is scanning, and settle as it does.
 *
 * Tabs take turns under a Web Lock, which the browser releases when a tab
 * closes. `scan` runs when the turn comes, so it should read the stored index
 * first: the tab before has probably just filled it. It must call the
 * `progress` it is given whenever something arrives, and before it keeps or
 * stores a result: `progress` throws once another tab has taken over. This tab
 * then queues again, and `scan` runs again from the start.
 *
 * Without Web Locks, BroadcastChannel or storage, tabs cannot share anything,
 * so `scan` runs at once.
 */
export async function scanInTurn(scan) {
    const alone = () => scan(() => {});
    if (
        typeof navigator === "undefined" ||
        !navigator.locks ||
        typeof BroadcastChannel === "undefined" ||
        !(await canStore())
    ) {
        return alone();
    }

    const channel = new BroadcastChannel(NAME);
    let heardAt = performance.now();
    channel.onmessage = () => {
        heardAt = performance.now();
    };

    /** Start `scan` as this tab's `turn`. */
    const begin = async (turn) => {
        let toldAt = -Infinity;
        const progress = () => {
            if (turn.lost) {
                throw new Error(
                    "Another VinuNFT tab took over loading the index. Try again in a moment."
                );
            }
            if (performance.now() - toldAt >= PROGRESS_EVERY_MS) {
                toldAt = performance.now();
                channel.postMessage(null);
            }
        };
        try {
            progress();
            return await scan(progress);
        } finally {
            turn.ended = true;
        }
    };

    let turn = { scan: null, lost: false, ended: false };
    let silenceLimit = SILENCE_LIMIT_MS;
    let steal = false;
    // How often the browser dropped this tab, counted afresh for each turn.
    let dropped = 0;

    try {
        for (;;) {
            const waiting = new AbortController();
            const stopWatching =
                steal || turn.scan
                    ? () => {}
                    : watchForSilence(
                          () => performance.now() - heardAt >= silenceLimit,
                          () => waiting.abort()
                      );
            let options = { signal: waiting.signal };
            if (turn.scan) {
                options = { ifAvailable: true };
            } else if (steal) {
                options = { steal: true };
            }

            try {
                await navigator.locks.request(NAME, options, (lock) => {
                    stopWatching();
                    if (lock === null) {
                        turn.lost = !turn.ended;
                        return undefined;
                    }
                    if (!turn.scan) {
                        dropped = 0;
                        turn.scan = begin(turn);
                    }
                    return turn.scan;
                });
                if (!turn.lost) {
                    return await turn.scan;
                }
                // Another tab has the lock. Wait for it like the rest.
                turn = { scan: null, lost: false, ended: false };
                silenceLimit = Math.max(
                    SECOND_SILENCE_LIMIT_MS,
                    2 * silenceLimit
                );
                heardAt = performance.now();
                steal = false;
            } catch (error) {
                if (turn.ended) {
                    // Its own result or error, whatever became of the lock.
                    return await turn.scan;
                }
                if (!turn.scan && !steal && waiting.signal.aborted) {
                    steal = true;
                    continue;
                }
                dropped += 1;
                if (error?.name !== "AbortError" || dropped > 3) {
                    // The browser refuses locks to this page. Finish without.
                    return await (turn.scan ?? alone());
                }
                // Safari drops the locks and requests of a page it suspends.
                // Rejoin the queue, or go on with the scan if the lock is free.
                // If it is not, another tab took it.
            } finally {
                stopWatching();
            }
        }
    } finally {
        channel.close();
    }
}
