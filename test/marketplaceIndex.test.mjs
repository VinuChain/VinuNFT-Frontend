import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import {
    hasBuild,
    useBrowser,
    browser,
    origin,
    routeOffline,
    chainAnswers,
    answerCall,
    answerLogs,
    failLogScans,
    rawLog,
    appConfig as config,
    DEFAULT_BLOCK,
    TEST_ACCOUNT,
    BLOCK,
    installMockWallet,
    connectWallet,
    openModal,
    nftPageAnswers,
} from "./helpers/browserHarness.mjs";

const HEAD = parseInt(DEFAULT_BLOCK, 16);
const TEXT = config.contractAddresses.v1.text;
const MARKETPLACE = config.contractAddresses.v1.marketplace;
const WVC = config.tokens.wvc.address;
const ZERO = ethers.constants.AddressZero;

/**
 * The token the old bounded scan could not reach.
 *
 * `lastTokenId` is 40, so `tokenIdsFromLatest(40, 12)` yields 40..29 and token
 * 3 is never read. Only an index folded from the contract's whole event history
 * can surface it, which is exactly the claim this file exists to check.
 */
const OUTSIDE_WINDOW_ID = 3;
const LAST_TOKEN_ID = 40;
const LISTED_AMOUNT = 1234;
const LISTED_PRICE = ethers.utils.parseUnits("7", 18);

// A mint to the seller, then a listing of some of those units. The mint
// is what gives the fold a seller balance without a single balanceOf call.
const LOGS = [
    rawLog(
        "text",
        TEXT,
        "TransferSingle",
        [TEST_ACCOUNT, ZERO, TEST_ACCOUNT, OUTSIDE_WINDOW_ID, 5000],
        3000000
    ),
    rawLog("marketplace", MARKETPLACE, "TokenListed", [
        TEXT,
        OUTSIDE_WINDOW_ID,
        TEST_ACCOUNT,
        0,
        LISTED_AMOUNT,
        WVC,
        LISTED_PRICE,
    ], 3000001),
];

// Every read the *bounded* path would make, answered generously, so a red run
// cannot be blamed on a starved fixture.
const CALL_TABLE = chainAnswers([
    { to: "text", fn: "lastTokenId", returns: [LAST_TOKEN_ID] },
    { to: "image", fn: "lastTokenId", returns: [LAST_TOKEN_ID] },
    {
        to: "text",
        fn: "authorOf",
        args: [OUTSIDE_WINDOW_ID],
        returns: [TEST_ACCOUNT],
    },
]);

useBrowser();

const fullAmount = ethers.constants.MaxUint256.toString();

test(
    "the vault shows cards for a full-width balance and one unit, but not zero",
    { skip: !hasBuild },
    async () => {
        const answers = chainAnswers([
            { to: "text", fn: "lastTokenId", returns: [3] },
            { to: "image", fn: "lastTokenId", returns: [0] },
            { to: "text", fn: "authorOf", returns: [TEST_ACCOUNT] },
            { to: "text", fn: "uri", returns: ["data:text/plain,Hello"] },
            ...[fullAmount, 1, 0].map((value, i) => ({
                to: "text",
                fn: "balanceOf",
                args: [TEST_ACCOUNT, i + 1],
                returns: [value],
            })),
        ]);
        const context = await browser.newContext();
        try {
            const page = await context.newPage();
            await installMockWallet(page, {
                chain: { answers, blockNumber: BLOCK },
            });
            await routeOffline(page, origin, {
                rpc: { eth_call: (body) => answerCall(answers, body) },
            });
            await page.goto(origin + "/vault/", {
                waitUntil: "domcontentloaded",
            });
            await connectWallet(page);
            await page.setViewportSize({ width: 375, height: 812 });
            for (const id of [1, 2]) {
                await page
                    .getByRole("link", { name: `View text NFT #${id}` })
                    .waitFor({ timeout: 15000 });
            }
            assert.equal(
                await page
                    .getByRole("link", { name: "View text NFT #3" })
                    .count(),
                0
            );
            await assertPageFits(page);
        } finally {
            await context.close();
        }
    }
);

async function assertPageFits(page) {
    const width = await page.evaluate(
        () => document.documentElement.scrollWidth
    );
    assert.ok(
        width <= page.viewportSize().width,
        `${page.url()} is ${width}px wide`
    );
}

// Measure the actual text so clipping an unbroken quantity cannot pass.
async function assertLines(locator, digits, wrap) {
    const { lines, fits } = await locator.evaluate((element, digits) => {
        const node = [...element.childNodes].find(
            (child) =>
                child.nodeType === Node.TEXT_NODE && child.data.includes(digits)
        );
        const start = node.data.indexOf(digits);
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + digits.length);
        const rects = [...range.getClientRects()];
        const box = element.closest("p, .tag").getBoundingClientRect();
        return {
            lines: rects.length,
            fits: rects.every(
                (r) =>
                    r.left >= box.left - 1 &&
                    r.right <= box.right + 1 &&
                    r.top >= box.top - 1 &&
                    r.bottom <= box.bottom + 1 &&
                    r.left >= 0 &&
                    r.right <= window.innerWidth
            ),
        };
    }, digits);
    assert.equal(fits, true, `${locator} fits its container`);
    assert.ok(
        wrap ? lines > 1 : lines === 1,
        `${locator} spans ${lines} lines`
    );
}

test(
    "ordinary marketplace and dialog quantities stay on one line",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openMarketplace();
        try {
            const total = page.locator(".marketplace-listing__total");
            await total.waitFor();
            for (const width of [375, 1280]) {
                await page.setViewportSize({ width, height: 812 });
                await assertLines(total, String(LISTED_AMOUNT), false);
                await assertPageFits(page);
            }
        } finally {
            await context.close();
        }
        const owner = await browser.newContext();
        try {
            const page = await owner.newPage();
            const answers = nftPageAnswers({
                totalSupply: 5678,
                balances: { [TEST_ACCOUNT]: 5678 },
            });
            await installMockWallet(page, { chain: { answers, blockNumber: BLOCK } });
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: (body) => answerCall(answers, body),
                },
            });
            await page.goto(`${origin}/nft/?type=text&id=1`);
            await connectWallet(page);
            await openModal(page, /^Burn$/);
            const balance = page.getByText("Balance: 5678", { exact: true });
            for (const width of [375, 1280]) {
                await page.setViewportSize({ width, height: 812 });
                await assertLines(balance, "5678", false);
                await assertPageFits(page);
            }
        } finally {
            await owner.close();
        }
    }
);

test(
    "full-width quantities wrap at 375 px and ordinary quantities stay on one line",
    { skip: !hasBuild },
    async (t) => {
        const logs = [
            rawLog(
                "text",
                TEXT,
                "TransferBatch",
                [TEST_ACCOUNT, ZERO, TEST_ACCOUNT, [7, 8], [fullAmount, 62]],
                Number(BLOCK) - 2
            ),
            rawLog(
                "marketplace",
                MARKETPLACE,
                "TokenListed",
                [TEXT, 7, TEST_ACCOUNT, 0, fullAmount, WVC, 1],
                Number(BLOCK) - 1
            ),
        ];
        const calls = {
            ...nftPageAnswers({ id: 7, totalSupply: fullAmount }),
            ...nftPageAnswers({ id: 8, totalSupply: 62 }),
        };
        const context = await browser.newContext({
            viewport: { width: 375, height: 812 },
        });
        const visit = async (path, check) => {
            await t.test(path, async () => {
                const page = await context.newPage();
                const errors = [];
                page.on("pageerror", (error) => errors.push(error.message));
                try {
                    await routeOffline(page, origin, {
                        rpc: {
                            eth_blockNumber: BLOCK,
                            eth_call: (body) => answerCall(calls, body),
                            eth_getLogs: (body) => answerLogs(logs, body),
                        },
                    });
                    await page.goto(origin + path, {
                        waitUntil: "domcontentloaded",
                    });
                    await check(page);
                    await assertPageFits(page);
                    assert.deepEqual(errors, []);
                } finally {
                    await page.close();
                }
            });
        };
        try {
            await visit("/marketplace/", async (page) => {
                const row = page.locator(".marketplace-listing");
                await row
                    .getByText(fullAmount, { exact: true })
                    .first()
                    .waitFor();
                assert.match(
                    await row.textContent(),
                    new RegExp(`Amount${fullAmount}Supply${fullAmount}`)
                );
                await assertLines(
                    row.locator(".marketplace-listing__total"),
                    fullAmount,
                    true
                );
            });
            await visit("/activity/", async (page) => {
                await page.getByText("AMOUNT: 62", { exact: true }).waitFor();
                const amounts = page.getByText(`AMOUNT: ${fullAmount}`, {
                    exact: true,
                });
                assert.equal(await amounts.count(), 2);
                await assertLines(amounts.first(), fullAmount, true);
            });
            await visit(`/address/?address=${TEST_ACCOUNT}`, async (page) => {
                const owned = page.locator("section", {
                    hasText: "Owned NFTs",
                });
                for (const id of [7, 8]) {
                    await owned
                        .getByRole("link", { name: `View text NFT #${id}` })
                        .waitFor();
                }
            });
            for (const [id, digits] of [
                [7, fullAmount],
                [8, "62"],
            ]) {
                await visit(`/nft/?type=text&id=${id}`, async (page) => {
                    const owner = page
                        .locator("p")
                        .filter({ hasText: `${digits} ×` });
                    await owner.waitFor();
                    const widths = id === 7 ? [375] : [375, 1280];
                    for (const width of widths) {
                        await page.setViewportSize({ width, height: 812 });
                        await assertLines(owner, digits, id === 7);
                        await assertLines(
                            page.getByText(`Edition size: ${digits}`, {
                                exact: true,
                            }),
                            digits,
                            id === 7
                        );
                        await assertPageFits(page);
                    }
                    await page.getByRole("tab", { name: "History" }).click();
                    const amount = page
                        .getByText(`AMOUNT: ${digits}`, { exact: true })
                        .first();
                    for (const width of widths) {
                        await page.setViewportSize({ width, height: 812 });
                        await assertLines(amount, digits, id === 7);
                        await assertPageFits(page);
                    }
                });
            }
        } finally {
            await context.close();
        }
    }
);

async function openMarketplace({ failLogs = false, logs = LOGS } = {}) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const counts = { eth_getLogs: 0 };

    await routeOffline(page, origin, {
        rpc: {
            eth_call: (body) => answerCall(CALL_TABLE, body),
            eth_getLogs: (body) => {
                counts.eth_getLogs += 1;
                return answerLogs(logs, body);
            },
        },
    });

    if (failLogs) await failLogScans(page);

    await page.goto(`${origin}/marketplace/`, {
        waitUntil: "domcontentloaded",
    });

    // The scan is ~125 ranges; wait for the page to settle rather
    // than for a fixed time, or the assertion measures the loading state.
    await page.waitForFunction(
        () => !/Loading listings/.test(document.body.textContent ?? ""),
        null,
        { timeout: 60000 }
    );

    return { page, context, counts };
}

test(
    "the marketplace shows the lot total at the largest safe integer",
    { skip: !hasBuild },
    async () => {
        const quantity = "9007199254740991";
        const logs = [
            rawLog(
                "text",
                TEXT,
                "TransferSingle",
                [TEST_ACCOUNT, ZERO, TEST_ACCOUNT, OUTSIDE_WINDOW_ID, quantity],
                3000000
            ),
            rawLog(
                "marketplace",
                MARKETPLACE,
                "TokenListed",
                [
                    TEXT,
                    OUTSIDE_WINDOW_ID,
                    TEST_ACCOUNT,
                    0,
                    quantity,
                    WVC,
                    LISTED_PRICE,
                ],
                3000001
            ),
        ];
        const { page, context } = await openMarketplace({ logs });
        try {
            const total = page.locator(".marketplace-listing__total");
            assert.equal(
                await total.textContent({ timeout: 5000 }),
                "Total for 9007199254740991: 63050394783186937.0 WVC"
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "the marketplace lists a token the bounded window could never reach",
    { skip: !hasBuild },
    async () => {
        const { page, context, counts } = await openMarketplace();
        try {
            const card = page.locator(
                `a[href="/nft?type=text&id=${OUTSIDE_WINDOW_ID}"]`
            );
            assert.equal(
                await card.count(),
                1,
                "token 3 is outside the latest-12 window, so only an index-backed page can show it"
            );

            const body = (await page.textContent("main")) ?? "";
            assert.match(body, /7\.0 WVC/);
            assert.match(body, new RegExp(`Amount${LISTED_AMOUNT}`));

            // Freshness is stated, not implied.
            assert.match(body, new RegExp(`block ${HEAD}`));

            console.log(
                `cold /marketplace/ eth_getLogs: ${counts.eth_getLogs}`
            );
            // One pass for all three contracts, not one per contract, token or
            // filter.
            assert.ok(
                counts.eth_getLogs <= 130,
                `expected one pass for all contracts, saw ${counts.eth_getLogs} eth_getLogs`
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "a failed scan is reported, never rendered as an empty marketplace",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openMarketplace({ failLogs: true });
        try {
            const body = (await page.textContent("main")) ?? "";
            assert.doesNotMatch(
                body,
                /No listings/,
                "a failed index scan must not read as a marketplace with nothing for sale"
            );
            assert.equal(
                await page.locator(".notification.is-danger").count(),
                1
            );
        } finally {
            await context.close();
        }
    }
);

// ---------------------------------------------------------------------------
// The stored index, in a real browser: IndexedDB, Web Locks, BroadcastChannel
// ---------------------------------------------------------------------------

// 21 ranges from the first block, so a cold scan takes about two seconds.
const SHORT_RANGES = 21;
const SHORT_HEAD =
    config.firstBlocks.v1.image + SHORT_RANGES * (config.maxLogBlockRange + 1) - 1;

/** A tab that starts loading the marketplace. `scan` answers its log reads. */
async function startTab(context, { scan = null } = {}) {
    const page = await context.newPage();
    const tab = { page, ranges: 0 };
    // Listened for before the page can ask, or its first request is missed.
    tab.scanning = new Promise((resolve, reject) => {
        tab.startedScan = resolve;
        setTimeout(
            () => reject(new Error("a tab asked for no logs within 30 s")),
            30000
        ).unref();
    });
    // Only some tests wait for it.
    tab.scanning.catch(() => {});
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: ethers.utils.hexValue(SHORT_HEAD),
            eth_call: (body) => answerCall(CALL_TABLE, body),
            eth_getLogs: (body) => {
                tab.ranges += 1;
                tab.startedScan();
                return scan ? scan(body, tab) : answerLogs(LOGS, body);
            },
        },
    });
    await page.goto(`${origin}/marketplace/`, { waitUntil: "domcontentloaded" });
    return tab;
}

/** Wait until the tab shows the listing, and say how long that took. */
async function showsListing({ page }, timeout = 30000) {
    const started = Date.now();
    await page
        .locator(`a[href="/nft?type=text&id=${OUTSIDE_WINDOW_ID}"]`)
        .waitFor({ timeout });
    assert.match(
        (await page.textContent("main")) ?? "",
        new RegExp(`block ${SHORT_HEAD}`)
    );
    return Date.now() - started;
}

test("a reload reads the stored index and one range", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        const tab = await startTab(context);
        await showsListing(tab);
        assert.equal(tab.ranges, SHORT_RANGES);
        assert.deepEqual(
            await tab.page.evaluate(async () => [
                (await indexedDB.databases()).map(({ name }) => name),
                Object.keys(localStorage),
            ]),
            [["vinunft-index"], []]
        );

        await tab.page.reload({ waitUntil: "domcontentloaded" });
        await showsListing(tab);
        assert.equal(tab.ranges, SHORT_RANGES + 1);
    } finally {
        await context.close();
    }
});

test("three tabs opened together share one scan", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        const tabs = await Promise.all(
            [1, 2, 3].map(() => startTab(context))
        );
        await Promise.all(tabs.map((tab) => showsListing(tab)));
        assert.deepEqual(
            tabs.map(({ ranges }) => ranges).sort((a, b) => a - b),
            [1, 1, SHORT_RANGES]
        );
    } finally {
        await context.close();
    }
});

test("closing the tab that scans lets the next one scan", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        const never = () => new Promise(() => {});
        const first = await startTab(context, { scan: never });
        await first.scanning;
        const second = await startTab(context);
        await second.page.waitForTimeout(2000);
        assert.equal(second.ranges, 0, "it waits its turn");

        await first.page.close();
        const waited = await showsListing(second);
        assert.ok(waited < 9000, `it waited ${waited} ms, as if to take over`);
        assert.equal(second.ranges, SHORT_RANGES);
    } finally {
        await context.close();
    }
});

test("a visible tab takes over a scan that stands still, and both show the data", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        // The first five ranges are answered, and then nothing is until the
        // other tab is done.
        let stuck = true;
        const first = await startTab(context, {
            scan: (body, tab) =>
                tab.ranges <= 5 || !stuck
                    ? answerLogs(LOGS, body)
                    : new Promise(() => {}),
        });
        await first.scanning;
        const second = await startTab(context);
        const waited = await showsListing(second);
        assert.ok(waited > 8000 && waited < 20000, `took over after ${waited} ms`);
        assert.equal(second.ranges, SHORT_RANGES);
        stuck = false;
        const before = first.ranges;
        // It reads the index the other tab stored, once the calls that got no
        // answer time out after 15 s. It does not start its scan again: what it
        // sends is those calls' own retries and the last range.
        await showsListing(first, 30000);
        assert.ok(
            first.ranges - before <= 5,
            `${first.ranges - before} more ranges`
        );
    } finally {
        await context.close();
    }
});

test(
    "a batch transfer shows on the pages that read the event log",
    { skip: !hasBuild },
    async () => {
        // The batch is the only log that introduces token 8, and it supplies the
        // balances of both tokens.
        const logs = [
            rawLog(
                "text",
                TEXT,
                "TransferBatch",
                [TEST_ACCOUNT, ZERO, TEST_ACCOUNT, [7, 8], [61, 62]],
                3000002
            ),
            rawLog(
                "marketplace",
                MARKETPLACE,
                "TokenListed",
                [TEXT, 7, TEST_ACCOUNT, 0, 1, WVC, LISTED_PRICE],
                3000003
            ),
        ];
        const calls = chainAnswers(
            [7, 8].map((id) => ({
                to: "text",
                fn: "authorOf",
                args: [id],
                returns: [TEST_ACCOUNT],
            }))
        );
        // Just above the two logs, so a full scan is a few ranges and not 125.
        const head = 3100100;
        for (const { blockNumber } of logs) assert.ok(parseInt(blockNumber, 16) <= head);
        const context = await browser.newContext();
        try {
            const owned = (page, id) =>
                page
                    .locator("section", { hasText: "Owned NFTs" })
                    .getByRole("link", { name: `View text NFT #${id}` });
            for (const [path, shown] of [
                [
                    "/marketplace/",
                    (page) => [
                        page.locator(".marketplace-listing", {
                            hasText: "Supply61",
                        }),
                    ],
                ],
                [
                    "/activity/",
                    (page) => [
                        page.getByText("AMOUNT: 61"),
                        page.getByText("AMOUNT: 62"),
                    ],
                ],
                [
                    `/address/?address=${TEST_ACCOUNT}`,
                    (page) => [owned(page, 7), owned(page, 8)],
                ],
                // One token's owners, without the other token's copies.
                ["/nft/?type=text&id=7", (page) => [page.getByText("61 ×")]],
                ["/nft/?type=text&id=8", (page) => [page.getByText("62 ×")]],
            ]) {
                const page = await context.newPage();
                await routeOffline(page, origin, {
                    rpc: {
                        eth_blockNumber: ethers.utils.hexValue(head),
                        eth_call: (body) => answerCall(calls, body),
                        eth_getLogs: (body) => answerLogs(logs, body),
                    },
                });
                await page.goto(origin + path, {
                    waitUntil: "domcontentloaded",
                });
                for (const wanted of shown(page)) {
                    await wanted.first().waitFor({ timeout: 60000 });
                }
                await page.close();
            }
        } finally {
            await context.close();
        }
    }
);
