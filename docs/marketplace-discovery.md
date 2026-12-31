# Marketplace Discovery

## Strategy

`/marketplace` reads the **index**, not a bounded window. `src/common/indexLoader.js`
scans all three deployed contracts from their verified first blocks
(`config.firstBlocks.v1`) through `eventScan.js`'s cached, chunked, reorg-aware
pass, folds the logs with `src/common/indexer.js`, and hands the page derived
state plus the block that state is current to.

This replaces the earlier client-only MVP, which read `lastTokenId()` and then
only the 12 most recent token ids and the first 5 listing slots per token. Both
bounds hid real listings: `listingCount` is never decremented and `delistToken`
deletes in place, so dead slots accumulate at low indices and the 5-slot cap
preferentially hid the *newest* live listings.

## Data Source

- `eth_getLogs` over the marketplace contract: `TokenListed`, `TokenDelisted`,
  `TokenPurchased`.
- `eth_getLogs` over both NFT contracts: `TransferSingle` and `TransferBatch`.
- `authorOf(tokenId)` once per token ever sighted, and again by each load while its
  mint is within the last 128 blocks or no creator was found. Creator is a contract
  read, not an event: neither NFT ABI declares an event carrying one.
- `platformFeePercentage()` on the marketplace and `royaltyInfo(tokenId, remainder)`
  on the NFT, **read at each sale's own block**, plus that sale's receipt.
- `textURI(tokenId)` once per distinct listed text token in each tab, for its
  content type, and again while its mint is within the last 128 blocks.

The fold is not last-writer-wins over `TokenListed`. `editListing` re-emits
`TokenListed` under the same listing id, a purchase decrements the listed amount
with no `TokenListed` after it, and a delisting zeroes it. `test/indexer.test.mjs`
pins the result against live `listings()`, `listingCount()` and `balanceOf()`
reads for chain 207.

`listingRowsFromIndex(state, formats)` returns rows in the shape the page renders:

```js
{
    nftType: "text" | "image",
    tokenId: number,
    listingId: number,
    seller: string,
    amount: number,          // units listed
    price: string | null,    // PER UNIT, decimal, null if the token is unknown
    priceRaw: string | null, // PER UNIT, base units
    paymentToken: string | null,
    paymentTokenAddress: string,
    sellerBalance: number | null,
    supply: number | null,   // every unit in existence, folded from transfers
    creator: string | null,  // authorOf, a read
    format: string | null,   // MIME from textURI, or "image"
}
```

`price` is **per unit**. `buyToken` charges `price * _amount`
(`Marketplace.sol:211`), so the card states the unit price and the lot total
side by side; a bare price next to "Amount: 3" reads as the cost of the lot and
is off by a factor of three.

`supply` is folded, not read: it is the sum of the token's balances, which is
mints minus burns. It is not the listed amount and costs no extra call.

`sellerBalance` comes from the folded balance map, so it costs no extra call.
This is the right number for fulfillability because `listToken` does not escrow:
it only requires `isApprovedForAll` and writes the listing, and the sole NFT
transfer in the contract is seller to buyer at purchase (`Marketplace.sol:212`).
A scanned token with no entry for the seller holds zero, which is a known
answer, so `null` is unreachable for a rendered row: every rendered row is on a
collection this app scans, and a listable token has a mint transfer. The `null`
branch is defensive only.

## Coverage And Honesty

The page states its coverage in the eyebrow: "Every active listing, indexed
through block N (M blocks behind the head)". While the
scan runs it says it is indexing; if the scan fails it says the scan failed and
renders no listings at all. A partial index is never presented as complete:
`loadIndex` rejects unless all three contract scans succeed, because publishing
whichever ones finished would be a subset the UI cannot distinguish from the
whole marketplace.

Two classes of listing are handled differently, because `listToken` constrains
neither the payment token nor the collection:

- Priced in an ERC-20 outside `config.tokens`: **rendered without a price**, as
  "unavailable (unrecognised token)" with the ERC-20's address, and counted in
  the coverage line. The listing is real and linkable; only its unit is unknown,
  and stating it in the wrong unit is the one unacceptable option. It is
  excluded from every figure in *Metric Definitions*, including the lowest
  active price.
- On a collection outside `config.contractAddresses.v1`: **counted and
  disclosed, not rendered**. No route links it and no ABI reads it.

The view states the block it is current to and offers a Refresh button. There is
no polling: a page that silently re-renders is a page whose freshness nobody can
reason about.

## RPC Cost

Measured in `test/indexLoader.test.mjs` against the complete chain-207 log
fixture at head 14724734:

- Cold load: **125** `eth_getLogs` (one per range of 100,001 blocks, each asking
  for all three contracts), 2 `eth_blockNumber` and 2 `eth_getBlockByNumber` (one
  pair before the scan, and one when the turn of a long scan through our own RPC
  comes; a wallet's makes one pair), **8** `eth_call` and **2**
  `eth_getTransactionReceipt`. The calls are 3 `authorOf` (one per token ever
  sighted), 2 `platformFeePercentage` and 2 `royaltyInfo` (one pair per sale, at
  that sale's block), and 1 `textURI` (one per listed text token).
- Refresh in the same tab: **1** `eth_getLogs` — the reorg-rescan range — 1
  `eth_blockNumber`, 1 `eth_getBlockByNumber`, **0** `eth_call` and **0**
  receipts, because the scan starts from the last indexed block, while creators,
  settlements and formats are resolved once and kept.
- Reload, or a new tab: ceil((L + 128) / 100,001) `eth_getLogs` for L new blocks,
  which is **1** for up to 99,873 of them (10.5 to 11.5 days at the measured
  rates) and 3 at most, or the cold load's 125 or more once in 250,000 blocks,
  plus 1 `eth_blockNumber`, 1 `eth_getBlockByNumber` and 1 `textURI` per listed
  text token. Each sale whose fee split could not be read is asked about again (up
  to 2 `eth_call` and a receipt), so this grows with the sales until
  [#55](https://github.com/VinuChain/VinuNFT-Frontend/issues/55) lands. See *The
  Stored Index*.

The 100000-block range is bought by the `address` filter. Measured 2026-09-02
on chain 207 and chain 206 alike, the node caps an `eth_getLogs` carrying
neither `address` nor `topics` at 100 blocks, and one carrying either at
100000. The limit is a property of the query, not of the network — a scan that
stopped filtering by contract would still be correct and would cost 125,000
ranges instead of 125. `scripts/verify-deployed-truth.mjs` probes both
boundaries against the live node.

Every one of these is O(sales) or O(listed tokens), not O(blocks): they scale
with what the marketplace did, and the `ponytail:` comments in `indexLoader.js`
name the point at which each wants a multicall or an indexed receipt instead.

Concurrent consumers share one pass: the marketplace and profile routes both
call `loadIndex`, and two simultaneous cold scans would double the cost for
identical data.

## The Stored Index

`src/common/indexCache.js` keeps the serialized state in this browser after each
scan, in IndexedDB. If that fails, the index lives only in the tab's memory. A
store that does not answer within 2 s is not asked again until the page is
reloaded. An answer that comes later changes nothing, unless the browser was already
writing by then. The next load folds the last 128 blocks and everything since on top
of the index. There is still no shared server-side store and no ingestion
independent of a page load.

**It is deleted, and the chain scanned again, if anything about it is doubtful:**
another schema version, chain, contract address or first block; text that is
damaged or does not match its digest; a field that is missing or not a valid amount,
address or number; a fee split of no sale; a contract that was not scanned from its
first block to the last one; or a last block more than 128 past the chain's head.
Up to 128 past the head, the node that answered is behind the one that was
scanned: the index is shown as it is, with no scan.

**What is never stored:**

- Anything read through a wallet's own RPC, because those answers are unchecked.
  Such a tab can start from the stored index, but cannot change or delete it, and
  going back to our RPC drops what the wallet answered. Another wallet's provider
  gets none of it either: not the index, not its logs, and not a load or scan that
  is still running. A wallet's scan can go on from logs read through our RPC, and
  goes on by itself if ours fails. Each account change in a wallet makes a new
  provider. It costs a scan from the start if there is nothing to go on from: nothing
  stored and no logs read through our RPC yet, or a wallet more than 128 blocks behind
  them.
- An empty or zero-address creator, or a fee split whose receipt was missing. A
  node may have been asked before it had the block, so the next load asks again,
  also in the same tab.
- Anything from a tab whose node is behind the index it holds. It scans nothing, so
  it cannot tell whether that index is still what the chain says.

**Which copy counts.** Each stored copy has a random id, and a scan replaces only the
copy it started from. While there is no index, a small mark with an id of its own is
stored instead, so a scan can also tell whether an index came and went. If another
tab has stored an index meanwhile, the scan stores nothing and reads the last blocks
again on top of that one, up to three scans in one load. So every stored copy comes
from a scan that began after the copy before it was stored, and an answer that
arrives late cannot undo what another tab corrected. A tab uses its own copy while
the stored one is the same, or the one it was made from, or there is none. Reading,
comparing and writing are one transaction. If a copy cannot be stored, the one it
would have replaced is deleted, as far as the browser still allows that.

**A scan goes only to a head that the RPC can show.** The RPC answers a range past its
last block as if it were empty, so a scan up to a head that is too high would leave out
for good what those blocks hold later. `readHead` therefore also asks for the block 16
below the head it was given, because nodes behind one RPC can be a few blocks apart. If
that block is not there, it reads the head again, three times in all. After that the load
fails and nothing changes.

If it is there, at most the last 16 blocks were read too early. The next scan starts 127
blocks below that head, so it reads them again, and at least 112 real blocks before them.
Those are what is left for a reorg, or a node that is behind, after such a head. Until the
chain has reached it, a load takes the index as current and scans nothing, so an event in
those blocks can show up to 16 blocks late, about two and a half minutes.

The index, item history, `/activity/` and a wallet's reads all go to such a head, so
nothing any of them keeps, stores or shares has a gap that lasts beyond the next scan. A
lower head that comes afterwards only means that the node which answered is behind.
ethers' `getBlockNumber` never returns less than it did before, so `readHead` asks for
`eth_blockNumber` itself. A head below the first contract's block does not count either.

**Every 250,000 blocks, a scan starts from the first block again.** That is every 26 to 29
days at the measured rates. A scan never goes on from an index, or from logs a tab
keeps, whose last block is in an earlier such period than the head (`isDue`). So an error
that no short scan corrects ends there at the latest. A node that is behind the start of
the period does not set this off. The old index stays stored until the new scan has
ended, and if that fails, the next load tries again. The tabs that are open then share
the scan like a first one. For one visit it takes as long as a first load.

A load reads the store first and the chain's head after. "Its own" is the index the
tab already holds, if that is not more than 128 blocks past the head or from an earlier
period either. The load shows what it starts from plus the blocks it scans:

| The store holds | The load starts from | Left in the store |
| --- | --- | --- |
| nothing | its own, else the first block | a new mark |
| a mark, whatever its id | its own, else the first block | that mark |
| the copy its own was stored as or made from | its own | that index |
| another index | the stored one | that index |
| an index more than 128 past the head | its own, else the first block | a new mark |
| an index from an earlier period | its own if that is not, else the first block | that index |
| anything unusable | its own, else the first block | a new mark |

When its scan ends:

| The store now holds | The load shows | Stored |
| --- | --- | --- |
| what it started from | its result | its result, under a new id |
| nothing, another mark or anything unusable | its result | nothing |
| another index | a new scan on top of that one | the result of the new scan |
| another index, for the third time | its result | nothing |
| what it started from, but no room | its result | a mark, then its result if it now fits |

Three kinds of load store nothing at the end: one whose node is behind the index it
starts from, one through a wallet's RPC, and one whose store does not answer or has
no room for a mark. A wallet's load starts from the same as any other, but leaves
the store as it was in every row.

**A warm index can know more than a new scan.** Once a sale is more than 128 blocks below
the last indexed block, a fee split that was read is kept, although the RPC may no longer
answer for the block of that sale. A scan from the start then shows that split as
unknown. A newer sale is read again by each load, so its split is lost if the RPC has
dropped that block by then, which it does after about 15.
[#55](https://github.com/VinuChain/VinuNFT-Frontend/issues/55) ends that. Apart from this
and the block at which a creator was read, both give the same state.

**A creator or a format is kept only while its token exists.** The contract gives an
id once, and deletes the author and the text when the last copy is burnt. A token
minted within the last 128 blocks is asked about again by the next load.

**Changing what is stored:** raise `INDEX_SCHEMA_VERSION` with any change to what
`normaliseEvent` records or to the creator and settlement entries.
`test/indexCache.test.mjs` pins the shape. Changes to the fold itself need
nothing, because `deserialize` folds again.

**Tabs take turns.** A scan of more than four ranges through our own RPC runs under
a Web Lock. The other tabs wait, then read the stored index and the last blocks.
The scanning tab reports progress on a BroadcastChannel. If a visible tab hears
nothing for 10 s, it takes the lock, and the other tab stops scanning, unless item
history or `/activity/` in that tab still needs the logs, and waits for its next
turn. A tab that lost a turn waits 60 s, longer than an unanswered call takes to
fail, and twice as long after each further turn it loses. Two tabs therefore cannot
take over from each other forever. Without Web Locks, BroadcastChannel or storage
that can be written, each tab scans on its own.

**A reorg deeper than 128 blocks is not detected.** What it orphaned stays in the
stored index over later visits, until the next scan from the first block. The same goes
for logs left out by a node that is more than 128 blocks behind the head of the scan and
answers a range as if it were complete, and for an RPC that shows blocks the chain does
not have. After a head that was too high by up to 16 blocks, both 128s count from there,
so they can be as few as 112 below the real head.

Before the index was stored, all three lasted until the page was reloaded. Now a reload
or Refresh does not help, but the first load after the next multiple of 250,000 blocks
does, within 29 days. Clearing the site's data in the browser helps at once. So does
raising `INDEX_SCHEMA_VERSION` (`indexer.js`), for every browser.

## Search, Filters, Sort And Paging

`src/common/marketplaceDiscovery.js` is the ONE implementation of "which rows
match, in what order, on what page". It is pure — no provider, no network — so
the page, the tests and any future consumer apply the same predicates. The page
used to re-implement all four predicates and disagreed with the module on an
unknown seller balance.

- **Search** (`filters.query`): an all-digits query matches the token id
  **exactly**; a `0x` query matches the seller address by case-insensitive
  prefix; an empty query filters nothing. A prefix match on ids would answer a
  search for token 1 with 11, 100 and 1000, which is worse than no search.
- **Filters**: NFT type, payment token, fulfillable-only.
- **Fulfillable-only and an unknown balance**: the row is **kept**. An unread
  balance is unknown availability, not a known shortfall, and hiding it would
  shrink the marketplace on the strength of a read that did not happen. The card
  labels it distinctly.
- **Sort** (`compareListingRows`): payment token first, then the raw base-unit
  price, then a deterministic identity. Currencies never interleave, because no
  price oracle exists to order 1 ETH against 100 VINU. Rows with no price sort
  last.
- **Paging** (`pageListings`): `LISTINGS_PAGE_SIZE` rows, bounded by a **cursor**
  (`nftType:tokenId:listingId`) rather than an offset, so a listing arriving
  between renders joins the page it belongs to instead of pushing the last row of
  every page onto the next. An unknown cursor restarts at the top; the page also
  resets the cursor whenever a filter changes.

## Availability

Three states, not two — a seller whose balance is known and short is a settled
fact, and calling it "needs checking" presents it as an open question:

| Condition | Rendered |
| --- | --- |
| `sellerBalance >= amount` | Fulfillable |
| `sellerBalance < amount` | Seller holds only N of M |
| `sellerBalance === null` | Seller balance unavailable |

## Metric Definitions

`src/common/marketplaceAnalytics.js` is a pure fold over the index. It is a
separate module because `test/audit-regressions.test.js` pins that
`marketplaceDiscovery.js` contains no `queryFilter`, and because filtering rows
and measuring a market are different jobs.

**Every money figure is keyed by payment token and is exact.** Coverage is the
complete event history of the deployed marketplace, from its first block
(2232125) to the head block the page names.

| Metric | Exact definition | Source |
| --- | --- | --- |
| Sales | Count of `TokenPurchased` logs. A purchase of 4 units is ONE sale. | events |
| Units sold | `SUM(_amount)`. | events |
| Traded volume | `SUM(_price x _amount)`. `_price` is the PER-UNIT price (`Marketplace.sol:196` reads the listing's unit price, `:211` charges `price * _amount`), so `SUM(_price)` under-reports every multi-unit sale. | events |
| Platform fees | `SUM` of the platform leg of each sale's `settlementBreakdown`, computed from `platformFeePercentage()` read AT THAT SALE'S BLOCK. | reads |
| Creator royalties | `SUM` of the creator leg, from `royaltyInfo(tokenId, remainder)` read AT THAT SALE'S BLOCK, where `remainder` is the total after the platform fee. | reads |
| Seller proceeds | `SUM` of the remaining leg. The three legs sum to the volume exactly. | reads |
| Last sale price | `_price` of the most recent `TokenPurchased` in this token, per unit, with its block. | events |
| Lowest active listing price | The lowest PER-UNIT price among listings active right now in this token. Per unit, not per lot: one unit at 60 is a cheaper way in than three at 50. Listings the seller may not be able to fulfil ARE included — fulfillability is a separate, separately-labelled fact. | events |
| Listings created | Count of distinct `(nftAddress, tokenId, listingId)` triples. NOT the `TokenListed` count: `editListing` re-emits `TokenListed` under the same id, and chain 207 has seven such events carrying two ids. | events |
| Active listings, distinct buyers, distinct sellers | Counts, so currency-free and safe to state globally. | events |

### Why the fee split is read per block, not multiplied

`TokenPurchased` carries no legs, and the deployed marketplace's event set is
`{OwnershipTransferred, Paused, TokenDelisted, TokenListed, TokenPurchased,
Unpaused}` — there is no fee-change event, while `decreasePlatformFeePercentage`
can move the rate at any time. Multiplying volume by today's rate would silently
misreport every sale executed under a different one. So each sale's rate and
royalty are read at that sale's own block and fed to the existing
`settlementBreakdown`, which is parity-tested against 128 executed purchases.

The public RPC keeps state up to block 14,700,096 and for about the last 15
blocks; blocks sampled between answered `missing trie node` (read 2026-12-26). A
sale outside that window shows no fee split for now, because the split is still
read from state at the sale's block.
[#55](https://github.com/VinuChain/VinuNFT-Frontend/issues/55) will take it from
the sale's receipt instead, which the RPC answers at any block.

Recipient-keyed or positional decoding of the receipt was rejected: in both real
sales all three legs go to the SAME address (`0x12BD…4023` is simultaneously the
seller, the royalty receiver and the commission account), and the positional
form collapses whenever the royalty is zero, since `_handleFunds` then emits two
legs. The receipt is still fetched, but only as an independent CHECK: `legsAgree`
records whether the derived legs reproduce the ERC-20 transfers the buyer paid.

If a sale's historical reads fail, its split is reported unavailable and the
sale still counts toward volume. Nothing is interpolated.

### Reconciliation

`test/marketplaceAnalytics.test.mjs` asserts these figures against the complete
chain-207 fixture and the two real purchase receipts:

| | Receipts | Computed |
| --- | --- | --- |
| Volume | 0.095 + 0.05 + 0.855 + 4.75 + 2.5 + 42.75 = **51.0 WVC** | 51.0 WVC |
| Platform fees | 0.05 + 2.5 | **2.55 WVC** |
| Creator royalties | 0.095 + 4.75 | **4.845 WVC** |
| Seller proceeds | 0.855 + 42.75 | **43.605 WVC** |
| Sales / units / listings created | 2 / 2 / 2 | 2 / 2 / 2 |

### What is deliberately NOT shown

- **No cross-currency aggregate of any kind** — no single volume, no single
  lowest price, no ranking of a WVC listing against a USDT one. This product
  integrates no price oracle (VN-PRICE-001), so any such number would be
  invented. Figures in different ERC-20s are never added or compared.
- **No movement-over-time figure** — no window, no rate of change, no direction
  indicator. It needs a defined window over a sales history the chain does not
  supply.
- **No rarity, no average or median price** — neither has an agreed definition
  here, and both read as authoritative once rendered.
- **No estimate substituted for a failed read.** If a scan fails the page shows
  no listings and no figures at all, rather than a partial view it cannot
  distinguish from a complete one.

## Remaining Gaps

- No shared server-side store and no ingestion off a page load, so each browser
  scans the chain once for itself.
- `/activity/` and `/nft/` still read `history.js` directly rather than the index.
- Settlement resolution is three round trips per sale, resolved on demand. Past
  a few hundred sales the legs want indexing from receipts in the scan itself.
