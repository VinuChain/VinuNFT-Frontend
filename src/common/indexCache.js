import { ethers } from "ethers";
import config from "../config";
import { REORG_RESCAN_DEPTH } from "./eventScan";
import { deserialize, INDEX_SCHEMA_VERSION, serialize } from "./indexer";

/**
 * Keeps the index between visits, and lets tabs opened together share one scan.
 *
 * What is stored here decides which listings and owners a later visit shows, so
 * anything doubtful is deleted and scanned again rather than repaired.
 *
 * Nothing here throws because of storage: without it the index lives in the
 * tab's memory, and the next visit scans again.
 */
const NAME = "vinunft-index";

/**
 * Some browsers never answer an IndexedDB request. The page waits this long
 * once, and then does without that store.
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

const digestOf = (builtFrom, index) => ethers.utils.id(builtFrom + index);

/**
 * `state` without the reads a node may have answered before it had the block. A
 * reload used to ask again. Stored, a wrong answer would stay for good, and the
 * content policy matches on the creator.
 */
function withoutEarlyReads(state) {
    const keep = (entries, isAnswer) =>
        Object.fromEntries(
            Object.entries(entries).filter(([, entry]) => isAnswer(entry))
        );
    return {
        ...state,
        creators: keep(
            state.creators,
            ({ creator }) =>
                Boolean(creator) && creator !== ethers.constants.AddressZero
        ),
        // No payment found, though one was due: the receipt was not there yet.
        settlements: keep(
            state.settlements,
            ({ legsAgree, observedLegs }) =>
                legsAgree || observedLegs.length > 0
        ),
    };
}

function encode(state) {
    const builtFrom = scope();
    const index = serialize(withoutEarlyReads(state));
    return JSON.stringify({
        scope: builtFrom,
        index,
        digest: digestOf(builtFrom, index),
    });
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

/** The stored state, or null if any part of it is not exactly as expected. */
function decode(text) {
    try {
        const { scope: builtFrom, index, digest } = JSON.parse(text);
        if (builtFrom !== scope() || digest !== digestOf(builtFrom, index)) {
            return null;
        }
        const state = deserialize(index);
        return isWhole(state) ? state : null;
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

/**
 * Both stores work the same way: `change` gets the stored text, if any, and
 * returns the text to store, null to delete it, or undefined to leave it.
 */
async function changeIndexedDb(change) {
    const db = await openDatabase();
    try {
        await new Promise((resolve, reject) => {
            // Read and write in one transaction, so no other tab can store
            // something between the two.
            const transaction = db.transaction(NAME, "readwrite");
            const store = transaction.objectStore(NAME);
            const read = store.get(NAME);
            read.onsuccess = () => {
                const next = change(read.result);
                if (next === null) {
                    store.delete(NAME);
                } else if (next !== undefined) {
                    store.put(next, NAME);
                }
            };
            transaction.oncomplete = resolve;
            transaction.onabort = () => reject(transaction.error);
        });
    } finally {
        db.close();
    }
}

async function changeLocalStorage(change) {
    const next = change(localStorage.getItem(NAME) ?? undefined);
    if (next === null) {
        localStorage.removeItem(NAME);
    } else if (next !== undefined) {
        localStorage.setItem(NAME, next);
    }
}

const STORES = [changeIndexedDb, changeLocalStorage];
const silentStores = new Set();

export function _resetStores() {
    silentStores.clear();
}

/** Whether `change` was applied to `store`. */
async function apply(store, change) {
    if (silentStores.has(store)) {
        return false;
    }
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            silentStores.add(store);
            reject();
        }, STORAGE_TIMEOUT_MS);
    });
    try {
        await Promise.race([store(change), timeout]);
        return true;
    } catch (e) {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The stored index with the most blocks, or null.
 *
 * One a little past `headBlock` is good: the node that answered is behind the
 * one that was scanned. Further past it than a reorg reaches, it does not fit.
 *
 * An index that does not fit is deleted if `ownRpc`. A wallet's RPC may be on
 * another chain or far behind, so its head is no reason to delete anything.
 */
export async function readStoredIndex(headBlock, ownRpc) {
    let best = null;
    for (const store of STORES) {
        await apply(store, (text) => {
            if (text === undefined) {
                return undefined;
            }
            const state = decode(text);
            if (
                !state ||
                state.lastIndexedBlock > headBlock + REORG_RESCAN_DEPTH
            ) {
                return ownRpc ? null : undefined;
            }
            if (!best || state.lastIndexedBlock > best.lastIndexedBlock) {
                best = state;
            }
            return undefined;
        });
    }
    return best;
}

/** Store `state`, unless another tab has already stored a later one. */
export async function storeIndex(state) {
    const text = encode(state);
    for (const store of STORES) {
        const stored = await apply(store, (current) =>
            decode(current)?.lastIndexedBlock > state.lastIndexedBlock
                ? undefined
                : text
        );
        if (stored) {
            return;
        }
    }
}

/**
 * Whether an index can be stored, found by storing something its size: a full
 * store can still be read. The filler does not decode, so it is replaced or
 * deleted like any other doubtful index.
 */
async function canStore() {
    const filler = " ".repeat(20000);
    for (const store of STORES) {
        if (await apply(store, (text) => text ?? filler)) {
            return true;
        }
    }
    return false;
}

/** How long the scanning tab may show no progress before a visible one takes over. */
export const SILENCE_LIMIT_MS = 10000;

/**
 * The same, for a tab that has lost its turn once. A call the RPC never answers
 * takes 46 s to fail with its retries. Two visible tabs that took over from each
 * other sooner than that would never get to show the error. The limit doubles
 * with each further turn lost, so that no longer silence can repeat that either.
 */
export const SECOND_SILENCE_LIMIT_MS = 60000;

const PROGRESS_EVERY_MS = 1000;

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
    let heardAt = Date.now();
    channel.onmessage = () => {
        heardAt = Date.now();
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
            if (Date.now() - toldAt >= PROGRESS_EVERY_MS) {
                toldAt = Date.now();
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
                          () => Date.now() - heardAt >= silenceLimit,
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
                heardAt = Date.now();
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
