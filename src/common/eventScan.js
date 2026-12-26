import config from "../config";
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
 * Cached per contract address and start block, however many contracts the pass
 * covered; a later call covering more blocks fetches only the delta.
 */
const logCache = new Map();

export function _resetLogCache() {
    logCache.clear();
}

/** Waits for a pass on behalf of a read that no one can stop. */
const needsAll = () => {};

/** `targets` is [{ contract, fromBlock }]; resolves to one list per target. */
function allContractEvents(targets, toBlock, maxSpan, rescanTail, onRange) {
    const keys = targets.map(
        ({ contract, fromBlock }) =>
            `${contract.address.toLowerCase()}:${fromBlock}`
    );
    // Only this app's own provider paces itself. What a wallet's RPC answered is
    // unchecked, and `rescanTail`'s caller stores what it folds, so its scans
    // through our RPC never build on it.
    const ownRpc = retriesItself(targets[0].contract.provider);
    const pending = keys.map((key) => {
        const entry = logCache.get(key);
        return rescanTail && ownRpc && entry?.fromWallet ? undefined : entry;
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
    if (!rescanTail && pending.every((entry) => entry?.toBlock >= toBlock)) {
        pending.forEach((entry) => entry.waiting.add(needsAll));
        return Promise.all(pending.map((entry) => entry.promise));
    }

    // Whoever waits for this pass hears of each of its answers, as its own
    // progress. If `onRange` throws, this pass goes on for as long as one of them
    // still needs its logs, and only the caller of this one gets the error.
    const waiting = new Set();
    let stopped = null;
    const answered = () => {
        let needed = false;
        waiting.forEach((tell) => {
            try {
                tell();
                needed = true;
            } catch (e) {
                // Its own caller has stopped it, and nothing waits for it.
            }
        });
        try {
            if (!stopped) {
                onRange?.();
            }
        } catch (error) {
            stopped = { error };
        }
        if (stopped && !needed) {
            throw stopped.error;
        }
    };
    pending.forEach((entry) => entry?.waiting.add(answered));

    const pass = fetchContractEvents(
        targets,
        toBlock,
        maxSpan,
        pending,
        answered
    );
    return Promise.all(
        keys.map((key, i) => {
            const entry = {
                toBlock,
                previous: pending[i],
                waiting,
                fromWallet: !ownRpc || Boolean(pending[i]?.fromWallet),
            };
            entry.promise = pass
                .then((events) => {
                    entry.previous = null;
                    return events[i];
                })
                .catch((error) => {
                    // Never leave a rejected promise cached. One throttled
                    // sub-range out of ~135 would otherwise be served to every
                    // later caller, bricking history until reload instead of
                    // failing a single attempt. The last pass that did not
                    // fail is still good.
                    entry.failed = true;
                    let good = entry.previous;
                    while (good?.failed) {
                        good = good.previous;
                    }
                    if (logCache.get(key) === entry) {
                        if (good) {
                            logCache.set(key, good);
                        } else {
                            logCache.delete(key);
                        }
                    }
                    throw error;
                });
            logCache.set(key, entry);
            return entry.promise;
        })
    ).then((events) => {
        if (stopped) {
            throw stopped.error;
        }
        return events;
    });
}

async function fetchContractEvents(
    targets,
    toBlock,
    maxSpan,
    pending,
    onRange
) {
    const previous = await Promise.all(
        pending.map((entry) => entry?.promise ?? [])
    );
    // One scan covers every target, so it starts where the one with the most
    // left to read does.
    const scanFrom = Math.min(
        ...targets.map(({ fromBlock }, i) =>
            pending[i]
                ? Math.max(
                      fromBlock,
                      pending[i].toBlock + 1 - REORG_RESCAN_DEPTH
                  )
                : fromBlock
        )
    );
    const { provider } = targets[0].contract;
    const addresses = targets.map(({ contract }) => contract.address);
    const logs = await readRanges(
        provider,
        blockRanges(scanFrom, toBlock, maxSpan),
        (range) => readRange(provider, addresses, range),
        onRange
    );

    return targets.map(({ contract }, i) => {
        // Everything at or above scanFrom was just fetched again; keeping the
        // cached copies too would both resurrect orphaned logs and double-count
        // the rescanned ones.
        const kept = previous[i].filter((e) => e.blockNumber < scanFrom);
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
        toBlock === "latest"
            ? await readWithRetry(contract.provider, () =>
                  contract.provider.getBlockNumber()
              )
            : toBlock;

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
 * `onRange`, if given, is called after each range that is answered. If it throws,
 * the scan stops and rejects with its error.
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
