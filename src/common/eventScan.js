import { ethers } from "ethers";
import config from "../config";
import { isTransportFailure } from "./error";
import { MAX_IN_FLIGHT, retriesItself, withRetry } from "./rpcPacer";

/**
 * The VinuChain public RPC rejects `eth_getLogs` when
 * `toBlock - fromBlock` exceeds `config.maxLogBlockRange`
 * ("too wide blocks range, the limit is 100000"). Every historical scan in
 * this app spans millions of blocks, so each one must be split into ranges
 * the node will actually answer.
 *
 * The 100000 is conditional on the request carrying a filter. A request with
 * no `address` and no `topics` is capped at 100 instead — the same on chain
 * 207 and chain 206, so this is not a per-network value. `readRange`
 * below always passes `address`, and must keep doing so: without it the node
 * would answer only 100 blocks at a time, making a backfill 1000x more
 * requests. test/eventScan.test.mjs enforces that with a fake that applies
 * both limits exactly as the node does.
 */
export const MAX_LOG_BLOCK_RANGE = config.maxLogBlockRange;

/** The cap for a request that filters on neither address nor topics. */
export const MAX_UNFILTERED_LOG_BLOCK_RANGE = config.maxUnfilteredLogBlockRange;

/**
 * Range requests in flight at once, per pass. More than the pacer lets out would
 * only queue there, ahead of the reads the page needs to paint.
 */
export const SCAN_CONCURRENCY = MAX_IN_FLIGHT;

/**
 * How far back a delta scan re-reads blocks it has already cached.
 *
 * A later call reuses the cached events and resumes after them, so a log from
 * a block the chain later orphaned would be served to history, discovery and
 * profiles for the rest of the session with nothing to displace it. Re-reading
 * the tail lets the canonical chain's logs replace it. The stored index
 * (indexCache.js) resumes the same way.
 *
 * ponytail: a reorg deeper than this window is not detected, and the stored
 * index carries what it orphaned over to later visits. The cheap
 * alternative — scanning only up to the `finalized`/`safe` block tag — is
 * unavailable because this RPC rejects both tags.
 */
export const REORG_RESCAN_DEPTH = 128;

/**
 * One read, retried whichever provider it goes to. A cold scan is ~135 ranges
 * against a public RPC, so without retries one throttled range would discard
 * 134 completed ones. A read that still fails rejects the whole pass: a partial
 * history is never presented as complete.
 */
export const readWithRetry = (provider, read, abandoned) =>
    retriesItself(provider) ? read() : withRetry(read, abandoned);

export const getLogsWithRetry = (provider, params) =>
    readWithRetry(provider, () => provider.getLogs(params));

/**
 * Split [fromBlock, toBlock] into inclusive sub-ranges of at most `maxSpan`
 * blocks apart. `maxSpan` is a *difference*, not a count: a span of 100000
 * covers 100001 blocks, which is exactly what the node accepts.
 */
export function blockRanges(fromBlock, toBlock, maxSpan = MAX_LOG_BLOCK_RANGE) {
    if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock)) {
        throw new TypeError(
            "blockRanges: fromBlock and toBlock must be integers"
        );
    }
    if (!Number.isInteger(maxSpan) || maxSpan < 1) {
        throw new RangeError("blockRanges: maxSpan must be a positive integer");
    }
    if (toBlock < fromBlock) {
        return [];
    }

    const ranges = [];
    for (let start = fromBlock; start <= toBlock; start += maxSpan + 1) {
        ranges.push([start, Math.min(start + maxSpan, toBlock)]);
    }
    return ranges;
}

/**
 * Does `log` satisfy an ethers topic filter? Each filter position is either
 * absent/null (wildcard), a single topic, or an array of alternatives.
 */
export function topicsMatch(logTopics, filterTopics) {
    if (!filterTopics || filterTopics.length === 0) return true;

    return filterTopics.every((want, i) => {
        if (want === null || want === undefined) return true;
        const got = logTopics[i];
        if (got === undefined) return false;
        const candidates = Array.isArray(want) ? want : [want];
        return candidates.some((c) => c.toLowerCase() === got.toLowerCase());
    });
}

const hexBlock = (block) => `0x${block.toString(16)}`;

/** One range of logs, from one contract or from several in one request. */
async function readRange(provider, addresses, [fromBlock, toBlock]) {
    if (addresses.length === 1) {
        return provider.getLogs({ address: addresses[0], fromBlock, toBlock });
    }
    // ethers 5's getLogs takes only one address, so this sends the request it
    // would have sent. getNetwork is its check that a wallet has not switched
    // chains, which would answer with another chain's logs.
    await provider.getNetwork();
    const logs = await provider.send("eth_getLogs", [
        {
            address: addresses.map((address) => address.toLowerCase()),
            fromBlock: hexBlock(fromBlock),
            toBlock: hexBlock(toBlock),
        },
    ]);
    return logs.map((log) => provider.formatter.filterLog(log));
}

/**
 * Every range's logs, in range order. Rejects if any range fails, and only once
 * nothing is left in flight, so a failed pass sends nothing after it rejects.
 * `onRange` is called after each answer; throwing from it fails the pass.
 */
async function readRanges(provider, ranges, read, onRange) {
    const results = new Array(ranges.length);
    let next = 0;
    let failure = null;

    const worker = async () => {
        while (failure === null && next < ranges.length) {
            const i = next++;
            try {
                results[i] = await readWithRetry(
                    provider,
                    () => read(ranges[i]),
                    () => failure !== null
                );
                onRange?.();
            } catch (error) {
                failure ??= { error };
            }
        }
    };

    await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
    if (failure !== null) {
        throw failure.error;
    }
    return results.flat();
}

/**
 * One decoded, cached pass over every log the given contracts have emitted.
 *
 * History is built by repeatedly filtering the same events: a token page
 * discovers involved addresses, then re-scans for each of them. Issuing a
 * separate topic-filtered scan per filter multiplied the range requests by the
 * number of filters — measured at 1500 `eth_getLogs` calls and ~20s to render
 * one token's 13 events. Fetching the contract's logs once and filtering in
 * memory makes every additional filter free.
 *
 * Cached per provider, contract address and start block, however many contracts the
 * pass covered; a later call covering more blocks fetches only the delta.
 */
const ownLogs = new Map();

/**
 * The same for each wallet's provider. What a wallet's RPC answers is unchecked and
 * may never come, so only reads through that provider use it.
 */
let walletLogs = new WeakMap();

function logsOf(provider) {
    // Only this app's own provider paces itself.
    if (retriesItself(provider)) {
        return ownLogs;
    }
    if (!walletLogs.has(provider)) {
        walletLogs.set(provider, new Map());
    }
    return walletLogs.get(provider);
}

/** A lower head than this is no answer: the contracts were there already. */
const LOWEST_HEAD = Math.min(...Object.values(config.firstBlocks.v1));

/**
 * The chain's head as the RPC gives it now. ethers' `getBlockNumber` never returns
 * less than it did before, so a head that falls back would go unseen. `getNetwork`
 * is its check that a wallet has not switched chains.
 *
 * Logs that this RPC gave up to a head further past this one than a reorg reaches are
 * not built on again, also once the chain has caught up with them. `watchHeads` lets
 * the index follow the same rule.
 */
export async function readHead(provider) {
    const head = await readWithRetry(provider, async () => {
        await provider.getNetwork();
        const answer = ethers.BigNumber.from(
            await provider.send("eth_blockNumber", [])
        ).toNumber();
        if (answer < LOWEST_HEAD) {
            throw Object.assign(
                new Error(`The RPC gave ${answer} as its last block.`),
                { code: "SERVER_ERROR" }
            );
        }
        return answer;
    });
    const isRejected = rejectLogs(logsOf(provider), head);
    headWatcher?.(provider, head, isRejected);
    return head;
}

/** Mark what goes too far past `head`. Returns whether that is new for any of it. */
function rejectLogs(cache, head) {
    let isRejected = false;
    cache.forEach((last) => {
        for (let entry = last; entry; entry = entry.previous) {
            if (
                !entry.pass.isTooFar &&
                entry.scannedTo > head + REORG_RESCAN_DEPTH
            ) {
                entry.pass.isTooFar = true;
                isRejected = true;
            }
        }
    });
    if (isRejected && cache === ownLogs) {
        // A wallet's scans may have been built on these.
        walletLogs = new WeakMap();
    }
    return isRejected;
}

/** Reject our logs that go too far past `head`, which our RPC gave another tab. */
export const rejectLogsPast = (head) => rejectLogs(ownLogs, head);

let headWatcher = null;

/**
 * Call `watcher(provider, head, isRejected)` for each head that `readHead` reads.
 * `isRejected` says whether it rejected any logs.
 */
export function watchHeads(watcher) {
    headWatcher = watcher;
}

/** What a scan up to a false head fails with, for `repeatScan`. */
export const headFellBack = () =>
    Object.assign(
        new Error(
            "The RPC's block height went back, so the events could not be read. Try again in a minute."
        ),
        { headFellBack: true }
    );

/** Scans in one load before the last one's result, or error, is final. */
const MAX_SCANS = 3;

/**
 * Run `scan`, and again, up to MAX_SCANS times in all, while the head it scanned to
 * turns out to have been far too high, or its result has `isOutdated` set. `scan`
 * reads a new head each time. What a scan up to a false head read is not used again.
 */
export async function repeatScan(scan) {
    for (let scans = 1; ; scans += 1) {
        try {
            const { isOutdated, ...result } = await scan();
            if (!isOutdated || scans === MAX_SCANS) {
                return result;
            }
        } catch (error) {
            if (!error.headFellBack || scans === MAX_SCANS) {
                throw error;
            }
        }
    }
}

export function _resetLogCache() {
    ownLogs.clear();
    walletLogs = new WeakMap();
}

// A pass is { onRange, waiting, stopped, ended, failed, isTooFar, read }. `waiting`
// holds the passes that wait for this one, and `stopped` what `onRange` threw.
// `isTooFar` is set once the RPC gives a head far below the one it scans to. `read` is
// what it has if its last range, or the read of the head before that, got no answer.

/** Waits for a pass on behalf of a read that takes its logs as they are. */
const PLAIN_READ = { waiting: new Set() };

/**
 * Whether its caller has stopped a pass, and nothing that waits needs it. Passes
 * wait for several others each, so `seen` keeps every one to a single visit.
 */
function isAbandoned(pass, seen = new Set()) {
    if (pass.ended || seen.has(pass)) {
        return true;
    }
    seen.add(pass);
    return (
        Boolean(pass.stopped) &&
        [...pass.waiting].every((waiting) => isAbandoned(waiting, seen))
    );
}

/**
 * Tell the caller of a pass that an answer came, and everyone who waits for it,
 * once each. If `onRange` throws, the pass goes on for as long as one of them
 * needs it.
 */
function tell(pass, told) {
    if (told.has(pass)) {
        return;
    }
    told.add(pass);
    pass.waiting.forEach((waiting) => tell(waiting, told));
    if (!pass.stopped) {
        try {
            pass.onRange?.();
        } catch (error) {
            pass.stopped = { error };
        }
    }
}

/**
 * Ask every running scan through our RPC now whether it still wants its logs, by
 * its `onRange`. A scan whose calls all hang would otherwise not find out until one
 * is answered. Scans through a wallet take no turns, so nothing stops them.
 */
export function checkRunningScans() {
    const told = new Set();
    ownLogs.forEach(({ pass }) => tell(pass, told));
}

/**
 * Forget finished scans of `address` in `cache` that nothing will build on. Each
 * refresh scans from a later block than the one before, so its key is never used
 * again. The entry that starts first is kept: item history builds on a whole scan.
 */
function dropOldTails(cache, address) {
    const ended = [...cache].filter(
        ([, entry]) => entry.address === address && entry.pass.ended
    );
    const first = Math.min(...ended.map(([, entry]) => entry.fromBlock));
    for (const [key, { isScan, fromBlock }] of ended) {
        if (isScan && fromBlock > first) {
            cache.delete(key);
        }
    }
}

/**
 * The last pass for `key` in `cache` that a read up to `toBlock` can build on. One
 * that failed cannot: one throttled range out of ~135 would otherwise fail every
 * later caller until a reload. Neither can one that was stopped and that nothing
 * needs: it ends without its logs. One with a failed range is still used until it
 * ends, and whoever waits for it gets its error.
 *
 * Neither can one that went further past `toBlock` than a reorg reaches: that head
 * was another chain's, or bad data, and so may the logs below it be.
 */
function lastGoodEntry(cache, key, toBlock) {
    let entry = cache.get(key);
    while (
        entry &&
        (entry.pass.isTooFar ||
            entry.scannedTo > toBlock + REORG_RESCAN_DEPTH ||
            (entry.pass.ended ? entry.pass.failed : isAbandoned(entry.pass)))
    ) {
        entry = entry.previous;
    }
    return entry;
}

/** `targets` is [{ contract, fromBlock }]; resolves to one list per target. */
function allContractEvents(targets, toBlock, maxSpan, rescanTail, onRange) {
    const addresses = targets.map(({ contract }) =>
        contract.address.toLowerCase()
    );
    const keys = targets.map(
        ({ fromBlock }, i) => `${addresses[i]}:${fromBlock}`
    );
    const cache = logsOf(targets[0].contract.provider);
    const entries = keys.map((key) => lastGoodEntry(cache, key, toBlock));
    // A wallet's reads can build on our logs, unless its own do as well or better.
    const pending = entries.map((entry, i) => {
        const ours = lastGoodEntry(ownLogs, keys[i], toBlock);
        const isEnough = entry?.toBlock >= toBlock;
        return !ours || isEnough || entry?.toBlock > ours.toBlock
            ? entry
            : ours;
    });
    const waitAs = (waiting) =>
        pending.forEach((entry) => {
            if (entry && !entry.pass.ended) {
                entry.pass.waiting.add(waiting);
            }
        });

    // The cache holds the in-flight promise, not just the settled result.
    // History fires many filters concurrently; without this every one of them
    // misses simultaneously and starts its own full pass.
    //
    // `rescanTail` opts out of the shortcut, not out of the cache: a reorg can
    // replace block N with a different block N, leaving the head height
    // unchanged, and a caller whose fold must be canonical cannot tell that
    // from "nothing happened". It still reuses everything below the rescan
    // window, so the cost is the same one tail pass a head advance would buy.
    if (
        !rescanTail &&
        pending.every(
            (entry, i) =>
                entry?.toBlock >= toBlock &&
                // A wallet's read must not fail with a scan of ours.
                (entry === entries[i] || entry.pass.ended)
        )
    ) {
        waitAs(PLAIN_READ);
        return Promise.all(pending.map((entry) => entry.promise));
    }

    const pass = { onRange, waiting: new Set() };
    waitAs(pass);
    if (rescanTail) {
        addresses.forEach((address) => dropOldTails(cache, address));
    }

    let started = [];
    // Only the end of the scan got no answer, so the next one need not start again.
    // `scannedTo` stays: if that head was false, so may the end of these logs be.
    const keepWhatWasRead = ({ toBlock, lists }) =>
        started.forEach((entry, i) =>
            Object.assign(entry, {
                toBlock,
                previous: null,
                promise: Promise.resolve(lists[i]),
                pass: {
                    waiting: new Set(),
                    ended: true,
                    isTooFar: pass.isTooFar,
                },
            })
        );
    const events = fetchContractEvents(
        targets,
        toBlock,
        maxSpan,
        pending,
        // If a scan of ours that a wallet's waits for fails, the wallet's goes on from
        // what that one had read, from its own, or from the start.
        (i, error) => {
            const own = entries[i];
            if (pending[i] === own) {
                throw error;
            }
            const ours = lastGoodEntry(ownLogs, keys[i], toBlock);
            return ours?.pass.ended && !(own?.toBlock > ours.toBlock)
                ? ours
                : own;
        },
        pass
    )
        .catch((error) => {
            pass.failed = true;
            if (pass.read) {
                keepWhatWasRead(pass.read);
            }
            throw error;
        })
        .finally(() => {
            pass.ended = true;
            // The cache keeps the pass, so let go of its caller.
            pass.onRange = null;
            pass.waiting.clear();
        });
    started = keys.map((key, i) => {
        const entry = {
            address: addresses[i],
            fromBlock: targets[i].fromBlock,
            isScan: rescanTail,
            toBlock,
            // What it is built on may have been read up to a higher head.
            scannedTo: Math.max(
                toBlock,
                ...pending.map((built) => built?.scannedTo ?? 0)
            ),
            previous: entries[i],
            pass,
        };
        entry.promise = events.then((lists) => {
            entry.previous = null;
            return lists[i];
        });
        cache.set(key, entry);
        return entry;
    });
    return Promise.all(started.map((entry) => entry.promise)).then((lists) => {
        if (pass.stopped) {
            throw pass.stopped.error;
        }
        return lists;
    });
}

/** What a scan that builds on `entry` has already, if there is one. */
const logsOfEntry = async (entry) => ({
    toBlock: entry?.toBlock ?? null,
    events: entry ? await entry.promise : [],
});

/**
 * Builds on `pending`. If one of those fails, `instead(i, error)` gives the entry to
 * build on in its place, or throws.
 */
async function fetchContractEvents(
    targets,
    toBlock,
    maxSpan,
    pending,
    instead,
    pass
) {
    const endIfAbandoned = () => {
        if (isAbandoned(pass)) {
            throw pass.stopped.error;
        }
    };
    const { provider } = targets[0].contract;
    const previous = await Promise.all(
        pending.map((entry, i) =>
            logsOfEntry(entry).catch((error) => logsOfEntry(instead(i, error)))
        )
    );
    endIfAbandoned();
    // One scan covers every target, so it starts where the one with the most
    // left to read does.
    const scanFrom = Math.min(
        ...targets.map(({ fromBlock }, i) =>
            previous[i].toBlock === null
                ? fromBlock
                : Math.max(
                      fromBlock,
                      previous[i].toBlock + 1 - REORG_RESCAN_DEPTH
                  )
        )
    );
    const addresses = targets.map(({ contract }) => contract.address);
    const onAnswer = () => {
        tell(pass, new Set());
        endIfAbandoned();
    };
    const endIfTooFar = () => {
        if (pass.isTooFar) {
            throw headFellBack();
        }
    };
    const read = (ranges) =>
        readRanges(
            provider,
            ranges,
            (range) => readRange(provider, addresses, range),
            onAnswer
        );
    const listsOf = (logs) =>
        targets.map(({ contract }, i) => {
            // Everything at or above scanFrom was just fetched again; keeping the
            // cached copies too would both resurrect orphaned logs and
            // double-count the rescanned ones.
            const kept = previous[i].events.filter(
                (e) => e.blockNumber < scanFrom
            );
            const own =
                targets.length === 1
                    ? logs
                    : logs.filter(
                          (log) =>
                              log.address.toLowerCase() ===
                              contract.address.toLowerCase()
                      );
            return kept.concat(decodeLogs(contract, own));
        });

    if (scanFrom > toBlock) {
        return listsOf([]);
    }
    // The last range is always as long as it can be. Before the head is read below,
    // the chain can then only have been short of the ranges before it if it has grown
    // by nearly that much since.
    const last = [Math.max(scanFrom, toBlock - maxSpan), toBlock];
    const ranges = blockRanges(scanFrom, last[0] - 1, maxSpan);
    const logs = await read(ranges);
    try {
        // The RPC answers for blocks it does not have with no logs and no error.
        // After a head that was too high, what those blocks hold later would never be
        // read. So the last range is asked for only once the chain is known to be
        // there. Asking for the head after it would not show what it was before.
        const head = await readHead(provider);
        pass.isTooFar ||= toBlock > head + REORG_RESCAN_DEPTH;
        endIfTooFar();
        onAnswer();
        const all = logs.concat(await read([last]));
        // Another read can have been given a lower head meanwhile.
        endIfTooFar();
        return listsOf(all);
    } catch (error) {
        if (ranges.length > 0 && isTransportFailure(error)) {
            pass.read = { toBlock: last[0] - 1, lists: listsOf(logs) };
        }
        throw error;
    }
}

function decodeLogs(contract, logs) {
    const decoded = [];
    for (const log of logs) {
        // Defensive: eth_getLogs on canonical blocks never sets this — a
        // reverted log is simply absent from the result. It is set by
        // eth_getFilterChanges, which this app does not use today.
        if (log.removed) {
            continue;
        }

        let parsed;
        try {
            parsed = contract.interface.parseLog(log);
        } catch {
            // An event this ABI does not describe. Skipping keeps an ABI that
            // trails the deployed contract from breaking the whole history.
            continue;
        }
        decoded.push({ ...log, event: parsed.name, args: parsed.args });
    }
    return decoded;
}

const byChainOrder = (a, b) =>
    a.blockNumber - b.blockNumber ||
    a.transactionIndex - b.transactionIndex ||
    a.logIndex - b.logIndex;

/**
 * `contract.queryFilter` that survives the node's block-range limit.
 *
 * Returns events in ascending block order, matching a single unbounded
 * `queryFilter` call. Rejects if any sub-range fails, so a partial history is
 * never silently presented as complete.
 */
export async function queryFilterChunked(
    contract,
    filter,
    fromBlock,
    toBlock = "latest",
    maxSpan = MAX_LOG_BLOCK_RANGE
) {
    const resolvedTo =
        toBlock === "latest" ? await readHead(contract.provider) : toBlock;

    const [events] = await allContractEvents(
        [{ contract, fromBlock }],
        resolvedTo,
        maxSpan,
        false
    );

    return events
        .filter(
            (e) =>
                e.blockNumber >= fromBlock &&
                e.blockNumber <= resolvedTo &&
                topicsMatch(e.topics, filter?.topics)
        )
        .sort(byChainOrder);
}

/**
 * Every event of several contracts up to `toBlock`, for one request per range
 * instead of one per contract per range. `targets` is [{ contract, fromBlock }],
 * all on one provider, and the result is one list per target in the same order.
 *
 * Always re-reads the last REORG_RESCAN_DEPTH blocks, because its caller folds
 * the events into state that must follow a reorg.
 *
 * `onRange`, if given, is called after each range that is answered, also by a
 * scan this one waits for. If it throws, this scan is stopped: it rejects once no
 * call is in flight, or, if another read needs its logs, once it has them all.
 */
export async function scanContracts(targets, toBlock, onRange) {
    const passes = await allContractEvents(
        targets,
        toBlock,
        MAX_LOG_BLOCK_RANGE,
        true,
        onRange
    );
    return passes.map((events) =>
        events.filter((e) => e.blockNumber <= toBlock).sort(byChainOrder)
    );
}
