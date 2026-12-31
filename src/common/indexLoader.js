import { ethers } from "ethers";
import config from "../config";
import { v1 } from "./abi";
import { formatError, isTransportFailure } from "./error";
import {
    checkRunningScans,
    headFellBack,
    MAX_LOG_BLOCK_RANGE,
    readHead,
    rejectLogsPast,
    REORG_RESCAN_DEPTH,
    repeatScan,
    scanContracts,
    watchHeads,
} from "./eventScan";
import {
    readStoredIndex,
    rejectStored,
    scanInTurn,
    storeIndex,
} from "./indexCache";
import { exactNumber } from "./amounts";
import {
    annotateSale,
    emptyState,
    ingest,
    nftTypeOf,
    resolveCreators,
    rewind,
    tokenKey,
    withoutEarlyReads,
} from "./indexer";
import { deriveTokenType } from "./nftInfo";
import { retriesItself } from "./rpcPacer";
import { tokenAddressToId } from "./user";
import { formatTokenAmount } from "./utils";

/**
 * The seam between the chain and the pure fold in `indexer.js`.
 *
 * `indexer.js` owns no network and `eventScan.js` owns no state; this module is
 * the only place the two meet. It scans all three deployed contracts from their
 * verified first blocks, folds the result, and hands consumers derived state
 * plus the block it is current to — so a page can say how fresh its view is
 * instead of implying it is live.
 *
 * The index is kept in this browser (indexCache.js), so a later visit reads only
 * the blocks since, and the last 128 before them again. There is no shared
 * server-side store and no ingestion independent of a page load, and nothing here
 * should be read as claiming them.
 */
const SCANNED = ["marketplace", "text", "image"];

/** What the pages show when the RPC would not answer the scan. */
export const INDEX_BUSY =
    "VinuChain's public RPC is busy, so the index could not load. Nothing is " +
    "lost on chain. Try Refresh in a minute.";

/** Collections this app can render. The marketplace accepts any `_nftAddress`. */
const RENDERABLE = ["text", "image"];

const ERC20_TRANSFER = new ethers.utils.Interface([
    "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** The first block of the contract that was deployed first. */
const FIRST_BLOCK = Math.min(
    ...SCANNED.map((name) => config.firstBlocks.v1[name])
);

/** A scan of more ranges than this waits for its turn among the open tabs. */
const RANGES_WITHOUT_A_TURN = 4;

// The index this tab holds: { state, storedId, wallet, formats }.
//
// `storedId` is the id under which it is stored. If it is not, it is the id of the
// copy that was stored when its scan started, or null.
//
// `wallet` is the wallet's provider that any part of it was read through, or null.
// Those answers are unchecked, so they are never stored, and only a load through
// that same provider adds to them.
//
// `formats` is the content type per token. Not folded state: it comes from
// `textURI`, a read, and only the listing card consumes it.
let index = null;
// The load under way: { provider, result }.
let load = null;
// The scans of `refresh` under way: { provider, stored, lowestHead }. `stored` is the
// index the scan found in the store, and `lowestHead` the lowest one read since.
const underWay = new Set();
// The id of a stored copy that was rejected, of the last rejection this tab knows, and
// a promise for the ones it is storing.
let rejectedId = null;
let knownRejection = null;
let rejecting = null;

export function _resetIndex() {
    index = null;
    load = null;
    rejectedId = null;
    knownRejection = null;
    rejecting = null;
    underWay.clear();
}

/** Whether `state` goes further past `head` than a reorg reaches. */
const isTooFar = (state, head) =>
    state?.lastIndexedBlock > head + REORG_RESCAN_DEPTH;

// Item history and `/activity/` read the head too. What goes too far past it is
// rejected for good: once the chain has caught up, it would look right. That is this
// tab's index and logs, any stored index, and what a scan under way ends in. A
// wallet's node may be behind, so it decides only about what was read through it,
// which is not stored.
watchHeads((provider, head, hasRejectedLogs) => {
    const ownRpc = retriesItself(provider);
    underWay.forEach((scan) => {
        if (ownRpc || scan.provider === provider) {
            scan.lowestHead = Math.min(scan.lowestHead, head);
        }
    });
    const isStoredTooFar =
        (!index?.wallet && isTooFar(index?.state, head)) ||
        [...underWay].some(({ stored }) => isTooFar(stored, head));
    if (isTooFar(index?.state, head) && (ownRpc || index.wallet === provider)) {
        index = null;
    }
    if (ownRpc && (hasRejectedLogs || isStoredTooFar)) {
        // Now, because this tab may be closed before it loads the index again.
        reject(head);
    }
});

/** Reject any stored index too far past `head`, and tell the other tabs. */
function reject(head) {
    const done = rejectStored(head).then(({ id, last, copyId }) => {
        learn(last);
        knownRejection = id;
        rejectedId = copyId ?? rejectedId;
    });
    rejecting = Promise.all([rejecting, done]);
    return done;
}

/** Follow a rejection by another tab, once. */
function learn(rejection) {
    if (!rejection || rejection.id === knownRejection) {
        return;
    }
    knownRejection = rejection.id;
    rejectLogsPast(rejection.head);
    if (isTooFar(index?.state, rejection.head)) {
        index = null;
    }
}

/**
 * The index, current to the head block it reports.
 *
 * Concurrent callers share one pass — the marketplace and profile routes both
 * want the same index, and two simultaneous cold scans would double the ~135
 * range requests for identical data. A later call re-reads only the delta: it
 * scans from the last indexed block, less the depth of a reorg. `ingest` is
 * set-assignment on the canonical event id, so folding what is already indexed
 * again cannot double-count.
 *
 * A load through a wallet's RPC is shared only with callers that use the same
 * provider: the wallet may have been disconnected, or replaced, because of what it
 * answers. A load through our own RPC is shared with everyone.
 *
 * Rejects with a message fit to show: the pages render it as it is.
 */
export async function loadIndex(readProvider) {
    if (
        !load ||
        (load.provider !== readProvider && !retriesItself(load.provider))
    ) {
        const started = { provider: readProvider };
        load = started;
        started.result = refresh(readProvider, (next) => {
            // A load that another one replaced leaves this tab's index alone.
            if (load === started) {
                index = next;
            }
        })
            .catch((error) => {
                throw new Error(loadFailure(error));
            })
            .finally(() => {
                if (load === started) {
                    load = null;
                }
            });
    }
    return load.result;
}

function loadFailure(error) {
    if (!isTransportFailure(error)) {
        return formatError(error);
    }
    console.error(error);
    return INDEX_BUSY;
}

/**
 * Again from the stored index if another tab has stored one meanwhile. Each stored
 * copy is then made by a scan that began after the copy before it was stored, so an
 * answer that arrives late cannot undo what another tab corrected. After the last
 * scan its result is shown even so, and the next load starts from what the other tab
 * stored.
 *
 * Each scan decides for itself whether it needs a turn: what it starts from may be
 * gone since the one before.
 */
const refresh = (readProvider, keep) =>
    repeatScan(async () => {
        const scan = {
            provider: readProvider,
            stored: null,
            lowestHead: Infinity,
        };
        underWay.add(scan);
        try {
            const result = await currentIndex(scan, keep);
            const formats = await resolveFormats(
                result.state,
                result.formats,
                readProvider
            );
            if (isTooFar(result.state, scan.lowestHead)) {
                throw headFellBack();
            }
            return { ...result, formats };
        } finally {
            underWay.delete(scan);
        }
    });

async function currentIndex(scan, keep) {
    const start = await startingPoint(scan);
    // Turns keep tabs off one RPC limit and end in a stored index. A wallet's
    // RPC has neither: its limit is its own, and its answers are not stored.
    const ranges = Math.ceil(
        (start.headBlock + 1 - Math.max(FIRST_BLOCK, resumeFrom(start.state))) /
            (MAX_LOG_BLOCK_RANGE + 1)
    );
    if (!retriesItself(scan.provider) || ranges <= RANGES_WITHOUT_A_TURN) {
        return extend(start, scan, keep, () => {});
    }

    let turns = 0;
    return scanInTurn(async (progress) => {
        turns += 1;
        if (turns > 1) {
            // Another tab took over this tab's last scan. Without this, a new
            // one would wait until every call of the old one has given up. It
            // still builds on the old one if item history or `/activity/` in
            // this tab needs that.
            checkRunningScans();
        }
        // Both can have moved on while this tab waited.
        const latest = await startingPoint(scan, progress);
        return extend(latest, scan, keep, progress);
    });
}

/** The block a scan that continues `state` starts from. */
const resumeFrom = (state) =>
    state.lastIndexedBlock === null
        ? 0
        : state.lastIndexedBlock + 1 - REORG_RESCAN_DEPTH;

/**
 * What a scan starts from, and the head it goes to: { state, storedId, formats,
 * headBlock }.
 *
 * That is this tab's own index while the stored one is the same copy, or the one
 * it was made from, or there is none. Any other stored copy was made by another
 * tab later, maybe after a reorg this tab did not see, so nothing this tab knew
 * is carried over.
 *
 * An index a little past the head is good: the node that answered is behind the
 * one that was scanned. Further past it than a reorg reaches, it is another
 * chain's, or bad data. The head is read after the index, because in a tab that
 * was suspended between the two an older head would make a good index look so.
 */
async function startingPoint(scan, progress = () => {}) {
    const { provider } = scan;
    const ownRpc = retriesItself(provider);
    let stored;
    let headBlock;
    do {
        // What a head before this rejected is gone from the store.
        await rejecting;
        scan.lowestHead = Infinity;
        stored = await readStoredIndex(ownRpc, rejectedId);
        scan.stored = stored.state;
        learn(stored.rejection);
        progress();
        headBlock = await readHead(provider);
        progress();
        if (!ownRpc && isTooFar(stored.state, headBlock)) {
            stored = { state: null, id: null };
        }
        // `watchHeads` has rejected it. Another tab may have stored one by now.
    } while (isTooFar(stored.state, scan.lowestHead));

    let own = index;
    if (
        own &&
        (isTooFar(own.state, scan.lowestHead) ||
            (own.wallet && own.wallet !== provider))
    ) {
        own = null;
    }
    const start =
        own && (!stored.state || own.storedId === stored.id)
            ? own
            : { state: stored.state ?? emptyState(), formats: {} };
    return { ...start, storedId: stored.id, headBlock };
}

/**
 * Bring `start` up to its `headBlock` and keep it. Only what was scanned here is
 * stored: a tab whose node is behind cannot tell whether what it holds is still
 * on the chain. `progress` is called as answers arrive, and throws once another
 * tab has taken over the scan. `isOutdated` says whether another tab has stored an
 * index since `start` was read. Fails, for `repeatScan`, if the head turns out to be
 * false meanwhile.
 */
async function extend(start, scan, keep, progress) {
    const { headBlock } = start;
    const { provider: readProvider } = scan;
    let { state: next } = start;
    // A copy, because `resolveFormats` adds to it: `start` can be the index of a
    // load through our own RPC, and this one may use a wallet's.
    let formats = { ...start.formats };
    // A node behind the one that was scanned has nothing to add, and folding to
    // its head would take away what is already known.
    const behind = next.lastIndexedBlock > headBlock;
    if (!behind) {
        next = await foldTo(headBlock, next, readProvider, progress);
        // A format is a `textURI` READ, cached per token by this tab.
        // Like a creator, it holds while the token exists: before the blocks
        // that were scanned again, where the canonical chain can put different
        // content behind the id, and after them.
        const before = rewind(start.state, resumeFrom(start.state)).tokens;
        formats = Object.fromEntries(
            Object.entries(formats).filter(
                ([key]) => before[key]?.exists && next.tokens[key]?.exists
            )
        );
    }

    // Creator is `authorOf`, a contract read: neither NFT ABI declares an event
    // that carries one, so no fold can produce it.
    //
    // ponytail: one call per token ever sighted, kept on the state once its mint
    // is out of reach of a reorg, so a revisit costs nothing. Three tokens exist
    // on chain 207; past a few thousand this wants a multicall rather than a call
    // each.
    next = await resolveCreators(next, {
        authorOf: (nftAddress, tokenId) => {
            progress();
            return nftContract(nftAddress, readProvider).authorOf(tokenId);
        },
    });

    // The fee split of each sale, and (in `refresh`) the content type of each
    // listed token. Both are reads, both are resolved once and kept, and both
    // degrade to unknown rather than failing the load: a marketplace with no fee
    // figures is still a marketplace, and a listing with no stated format is
    // still for sale. Only the event scans are allowed to fail the whole index.
    next = await resolveSettlements(next, readProvider, progress);

    progress();
    if (isTooFar(next, scan.lowestHead)) {
        throw headFellBack();
    }
    // Nothing else continues a wallet's index: see `startingPoint`.
    const wallet = retriesItself(readProvider) ? null : readProvider;
    // Shown now, but asked for again by the next load, here or after a reload.
    const state = withoutEarlyReads(next);
    const own = { state, storedId: start.storedId, wallet, formats };
    keep(own);
    let isOutdated = false;
    if (!wallet && !behind) {
        const result = await storeIndex(state, start.storedId);
        own.storedId = result.storedId;
        isOutdated = result.overtaken;
        if (isTooFar(next, scan.lowestHead)) {
            // `watchHeads` may have looked at the store before this copy was there.
            await reject(scan.lowestHead);
            throw headFellBack();
        }
    }
    return { state: next, formats, headBlock, isOutdated };
}

/** `state` with every contract's events up to `headBlock`. */
async function foldTo(headBlock, state, readProvider, progress) {
    // All three contracts are read by one scan, which resolves whole or not at
    // all. Ingesting whichever ranges happened to succeed would be a subset the
    // UI cannot tell from the whole marketplace.
    const targets = SCANNED.map((name) => ({
        contract: new ethers.Contract(
            config.contractAddresses.v1[name],
            v1[name],
            readProvider
        ),
        fromBlock: config.firstBlocks.v1[name],
    }));
    const scans = await scanContracts(
        targets.map(({ contract, fromBlock }) => ({
            contract,
            fromBlock: Math.max(fromBlock, resumeFrom(state)),
        })),
        headBlock,
        progress
    );

    let next = state;
    // The tail eventScan just re-read is the only part of the chain that can
    // have changed shape. `ingest` adds and overwrites but never removes, so a
    // log the chain has since orphaned would outlive its block; dropping the
    // rescanned range first makes the fold a function of the canonical logs
    // that came back. Rewind AFTER the scans resolve: a rejected scan must
    // leave the previous index whole rather than truncated.
    if (next.lastIndexedBlock !== null) {
        next = rewind(next, resumeFrom(next));
    }
    targets.forEach(({ contract, fromBlock }, i) => {
        next = ingest(next, scans[i], {
            address: contract.address,
            fromBlock,
            toBlock: headBlock,
        });
    });
    return next;
}

/**
 * Attach each sale's fee split, derived at that sale's own block.
 *
 * `TokenPurchased` carries no legs and the deployed marketplace emits no
 * fee-change event, while `decreasePlatformFeePercentage` can move the rate at
 * any time. Multiplying volume by today's rate would therefore misreport every
 * sale executed under a different one — an estimate dressed as history. So
 * the rate and the royalty are read AT THE SALE'S BLOCK instead, and fed to the
 * same `settlementBreakdown` the buy flow uses.
 *
 * The public RPC keeps state up to block 14,700,096 and for about the last 15
 * blocks; blocks sampled between answered `missing trie node` (2026-12-26). A
 * sale outside that window shows no fee split for now.
 * https://github.com/VinuChain/VinuNFT-Frontend/issues/55 will take the split
 * from the sale's receipt, which the RPC answers at any block.
 *
 * The reads are sequential by necessity: `royaltyInfo` is quoted on the
 * remainder AFTER the platform fee (Marketplace.sol:166), so the fee has to be
 * known first. The receipt is fetched as the independent check — the derivation
 * and the ERC-20 legs the buyer actually paid must agree, and `legsAgree`
 * records whether they did.
 *
 * ponytail: three round trips per sale, resolved once and stored. Two sales
 * exist on chain 207. Past a few hundred this wants the settlement legs indexed
 * from receipts in the scan itself rather than resolved on demand.
 */
async function resolveSettlements(state, readProvider, progress) {
    const marketplace = new ethers.Contract(
        config.contractAddresses.v1.marketplace,
        v1.marketplace,
        readProvider
    );

    let next = state;
    for (const sale of state.sales) {
        if (next.settlements[sale.id]) {
            continue;
        }
        progress();
        try {
            const blockTag = sale.blockNumber;
            // One read can take 46 s to fail, so each is reported. If another
            // tab has taken over, this throws and so does the next sale's call.
            const platformFeeBps = await marketplace.platformFeePercentage({
                blockTag,
            });
            progress();
            const total = ethers.BigNumber.from(sale.price).mul(
                String(sale.amount)
            );
            const remainder = total.sub(total.mul(platformFeeBps).div(10000));
            const [royaltyReceiver, royaltyAmount] = await nftContract(
                sale.nftAddress,
                readProvider
            ).royaltyInfo(sale.tokenId, remainder, { blockTag });
            progress();

            next = annotateSale(next, sale.id, {
                platformFeeBps,
                royaltyAmount,
                royaltyReceiver,
                receiptLegs: await receiptLegs(readProvider, sale),
            });
        } catch (e) {
            // A pruned node, a throttled read, a missing receipt: the split for
            // this sale is unknown. It stays unknown, and the sale still counts
            // toward volume.
        }
    }
    return next;
}

/** The ERC-20 legs the buyer paid for one sale, from that sale's own receipt. */
async function receiptLegs(readProvider, sale) {
    // ethers' getTransactionReceipt would also read the head block, for a count
    // of confirmations: a second call that `progress` could not report. The
    // network check is the one it makes, in case a wallet has switched chains.
    await readProvider.getNetwork();
    const receipt = await readProvider.send("eth_getTransactionReceipt", [
        sale.transactionHash,
    ]);
    const paymentToken = String(sale.paymentToken).toLowerCase();
    const buyer = String(sale.buyer).toLowerCase();

    return (receipt?.logs ?? []).flatMap((log) => {
        if (String(log.address).toLowerCase() !== paymentToken) {
            return [];
        }
        try {
            const { args } = ERC20_TRANSFER.parseLog(log);
            // From the buyer only: `_handleFunds` pulls every leg off the
            // buyer, and any other transfer in the same transaction is
            // somebody else's business.
            return String(args.from).toLowerCase() === buyer
                ? [{ value: args.value.toString() }]
                : [];
        } catch (e) {
            return [];
        }
    });
}

/**
 * The rendered content type of each token that has an active listing.
 *
 * `nftType` is the collection, not the format: every text NFT is "text", but
 * one may be markdown and the next HTML. `textURI` carries the declared MIME,
 * and `deriveTokenType` is the app's single parser for it — the same one the
 * token page renders through, so a card cannot disagree with the page it links
 * to. Image tokens need no read: the collection mints one media kind.
 *
 * ponytail: one read per distinct listed token, cached for the session. Fine
 * at three tokens; a multicall if a real catalogue ever lists thousands.
 */
async function resolveFormats(state, formats, readProvider) {
    for (const listing of Object.values(state.listings)) {
        if (listing.amount <= 0 || !RENDERABLE.includes(listing.nftType)) {
            continue;
        }
        const key = tokenKey(listing.nftAddress, listing.tokenId);
        if (key in formats) {
            continue;
        }
        if (listing.nftType === "image") {
            formats[key] = "image";
            continue;
        }
        try {
            formats[key] = deriveTokenType(
                await nftContract(listing.nftAddress, readProvider).textURI(
                    listing.tokenId
                )
            );
        } catch (e) {
            // An unreadable URI is an unknown format, never a guessed one.
            formats[key] = null;
        }
    }
    return { ...formats };
}

function nftContract(nftAddress, readProvider) {
    const nftType = nftTypeOf(nftAddress);
    if (!RENDERABLE.includes(nftType)) {
        throw new Error(`Unknown NFT collection: ${nftAddress}`);
    }
    return new ethers.Contract(nftAddress, v1[nftType], readProvider);
}

// `tokenAddressToId` is registered under both the checksummed and the lower-case
// form, so no re-checksumming is needed here.
const paymentTokenId = (address) =>
    address
        ? tokenAddressToId[address] ??
          tokenAddressToId[String(address).toLowerCase()] ??
          null
        : null;

/**
 * Every active listing in the index, in the shape the marketplace page renders.
 *
 * Not a window: the fold covers each contract's whole life, so a listing on the
 * oldest token is as reachable as one on the newest.
 *
 * `sellerBalance` comes from the folded balance map rather than a `balanceOf`
 * call — the scan that produced the listing produced the transfers too, so the
 * answer is already indexed. test/indexer.test.mjs pins that fold against the
 * live `balanceOf` reads for chain 207.
 *
 * The two skip counts are returned rather than swallowed: a row this app cannot
 * render honestly still exists on chain, and a page that drops it silently
 * reports a smaller marketplace than there is.
 */
export function listingRowsFromIndex(state, formats = {}) {
    const rows = [];
    let unrecognisedPaymentToken = 0;
    let unknownCollection = 0;

    for (const listing of Object.values(state.listings)) {
        if (listing.amount <= 0) {
            continue;
        }

        if (!RENDERABLE.includes(listing.nftType)) {
            // No route links it and no ABI reads it, so there is nothing to
            // render. Counted and disclosed, never quietly forgotten.
            unknownCollection += 1;
            continue;
        }

        const paymentToken = paymentTokenId(listing.paymentToken);
        if (!paymentToken) {
            // `listToken` puts no allowlist on the payment token, so the price
            // has no unit this app can state. The LISTING is still real and
            // linkable, so it is rendered without a price rather than dropped;
            // stating it in the wrong unit is the only unacceptable option.
            unrecognisedPaymentToken += 1;
        }

        const key = tokenKey(listing.nftAddress, listing.tokenId);
        const owners = state.balances[key];

        rows.push({
            nftType: listing.nftType,
            tokenId: Number(listing.tokenId),
            listingId: Number(listing.listingId),
            seller: listing.seller,
            amount: listing.amount,
            // Per unit, as the contract stores it: `buyToken` charges
            // price x amount (Marketplace.sol:211). Both forms are carried so
            // the card can state the unit price and the lot total, and the
            // comparator never re-parses a formatted string.
            price: paymentToken
                ? formatTokenAmount(listing.price, paymentToken)
                : null,
            priceRaw: paymentToken ? String(listing.price) : null,
            paymentToken: paymentToken ?? null,
            paymentTokenAddress: listing.paymentToken,
            // A token whose transfers were folded but which has no entry for
            // the seller holds zero, which is known. Only a token the scan
            // never saw is genuinely unknown.
            sellerBalance: owners ? owners[listing.seller] ?? 0 : null,
            // Every unit in existence, folded from the transfers: mints minus
            // burns. Not the listed amount, and not a `totalSupply` read — the
            // scan that found the listing already carries the answer.
            supply: owners
                ? exactNumber(
                      Object.values(owners).reduce(
                          (sum, held) => sum + BigInt(held),
                          BigInt(0)
                      )
                  )
                : null,
            creator: state.tokens[key]?.creator ?? null,
            // Whether that null is an answer or a failed read. The content
            // policy withholds a row whose creator is unknown, so the two must
            // not arrive here as the same value.
            creatorKnown: state.tokens[key]?.creatorKnown ?? false,
            format: formats[key] ?? null,
        });
    }

    return { rows, unrecognisedPaymentToken, unknownCollection };
}

/**
 * One address's whole relationship to both collections, from the index.
 *
 * Owned comes from the folded balances, created from the stored `authorOf`
 * reads, and listed/bought/sold from the marketplace fold — none of them capped
 * at a recent-token window, so an address whose only NFT is token 1 of ten
 * thousand still shows it.
 */
export function profileFromIndex(state, address) {
    const wanted = String(address).toLowerCase();
    const is = (candidate) =>
        Boolean(candidate) && String(candidate).toLowerCase() === wanted;
    // The same renderable filter `listingRowsFromIndex` applies. The
    // marketplace accepts any NFT address, so an indexed token's type can be a
    // raw contract address; AddressPage hands every reference to NFTCard, which
    // looks its config and ABI up BY TYPE and throws building the contract.
    const refOf = (key) => {
        const token = state.tokens[key];
        return token && RENDERABLE.includes(token.nftType)
            ? { type: token.nftType, id: Number(token.tokenId) }
            : null;
    };

    const owned = [];
    for (const [key, owners] of Object.entries(state.balances)) {
        for (const [holder, balance] of Object.entries(owners)) {
            if (is(holder) && balance > 0) {
                const ref = refOf(key);
                if (ref) {
                    owned.push({ ...ref, balance });
                }
            }
        }
    }

    const created = Object.values(state.tokens)
        .filter(
            (token) => is(token.creator) && RENDERABLE.includes(token.nftType)
        )
        .map((token) => ({ type: token.nftType, id: Number(token.tokenId) }));

    const listed = Object.values(state.listings)
        .filter(
            (listing) =>
                listing.amount > 0 &&
                is(listing.seller) &&
                RENDERABLE.includes(listing.nftType)
        )
        .map((listing) => ({
            type: listing.nftType,
            id: Number(listing.tokenId),
        }));

    // A token can be bought or sold repeatedly; these are the tokens involved,
    // not the sale count, so the same token appears once.
    const tokensFromSales = (side) =>
        dedupe(
            state.sales
                .filter((sale) => is(sale[side]))
                .map((sale) => refOf(tokenKey(sale.nftAddress, sale.tokenId)))
                .filter(Boolean)
        );

    return {
        owned: dedupe(owned),
        created: dedupe(created),
        listed: dedupe(listed),
        bought: tokensFromSales("buyer"),
        sold: tokensFromSales("seller"),
    };
}

function dedupe(refs) {
    const seen = new Map();
    for (const ref of refs) {
        const key = `${ref.type}:${ref.id}`;
        if (!seen.has(key)) {
            seen.set(key, ref);
        }
    }
    return [...seen.values()];
}
