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

async function openMarketplace({ failLogs = false } = {}) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const counts = { eth_getLogs: 0 };

    await routeOffline(page, origin, {
        rpc: {
            eth_call: (body) => answerCall(CALL_TABLE, body),
            eth_getLogs: (body) => {
                counts.eth_getLogs += 1;
                return answerLogs(LOGS, body);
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
