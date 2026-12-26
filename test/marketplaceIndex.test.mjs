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
const LISTED_AMOUNT = 2;
const LISTED_PRICE = ethers.utils.parseUnits("7", 18);

// A mint of five units to the seller, then a listing of two of them. The mint
// is what gives the fold a seller balance without a single balanceOf call.
const LOGS = [
    rawLog(
        "text",
        TEXT,
        "TransferSingle",
        [TEST_ACCOUNT, ZERO, TEST_ACCOUNT, OUTSIDE_WINDOW_ID, 5],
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
