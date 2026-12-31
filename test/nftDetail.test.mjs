import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import { chromium } from "playwright";
import {
    hasBuild,
    startStaticServer,
    routeOffline,
    installMockWallet,
    connectWallet,
    openModal,
    footerButton,
    waitUntil,
    waitForTextMatch,
    waitForHydration,
    CONDITION_TIMEOUT,
    nftPageAnswers,
    chainAnswers,
    answerCall,
    answerLogs,
    chainReceipt,
    BLOCK,
    RECEIPT_BLOCK,
    TEST_ACCOUNT,
    ZERO_WORD,
    appConfig as config,
} from "./helpers/browserHarness.mjs";

/**
 * The NFT detail page against the real production build.
 *
 * Token metadata is hostile input, so these run the page with metadata a
 * malicious mint can actually store, and with media sources that are simply
 * gone. The page must stay up, state what is on chain and what is not, and say
 * so instead of holding a skeleton that is indistinguishable from loading.
 */
const METADATA_UNAVAILABLE = "Metadata unavailable";

const onChain = (metadata) =>
    "data:application/json;base64," +
    Buffer.from(JSON.stringify(metadata)).toString("base64");

/**
 * What each caller is here to read, as a condition.
 *
 * A CSS selector for an element the route must mount, or a regular expression
 * over the same `document.body.innerText` the assertions below read.
 */
async function waitForReady(page, until) {
    if (until instanceof RegExp) {
        await waitUntil(
            async () =>
                until.test(await page.evaluate(() => document.body.innerText)),
            { label: `body text matching ${until}` }
        );
        return;
    }
    await page.locator(until).first().waitFor({ timeout: CONDITION_TIMEOUT });
}

async function openPage(browser, origin, { route, answers, onCall, until, onPage }) {
    const page = await browser.newPage();
    onPage?.(page);
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: BLOCK,
            eth_call: (body) => {
                onCall?.(body);
                return answers ? answerCall(answers, body) : ZERO_WORD;
            },
        },
    });
    await installMockWallet(page, {
        chain: { answers: answers ?? {}, blockNumber: BLOCK },
    });
    await page.goto(`${origin}${route}`, { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    if (until) await waitForReady(page, until);
    return page;
}

test(
    "hostile metadata cannot blank the NFT page",
    { skip: !hasBuild },
    async () => {
        // `name` as an object used to be rendered as a React child. React threw,
        // and with no error boundary anywhere in this repo the whole tree unmounted.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = nftPageAnswers({
                nftType: "text",
                id: 1,
                uri: onChain({
                    name: { evil: 1 },
                    description: "x",
                    text_uri: "data:text/plain,hi",
                }),
            });
            const page = await openPage(browser, origin, {
                route: "/nft/?type=text&id=1",
                answers,
                until: new RegExp(METADATA_UNAVAILABLE),
            });
            const text = await page.evaluate(() => document.body.innerText);
            assert.ok(
                text.includes("VinuNFT"),
                "the page must still be mounted"
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "on-chain supply survives metadata that cannot be fetched",
    { skip: !hasBuild },
    async () => {
        // The gateway allowlist refuses this host outright, so no request is made.
        // Supply was read from the contract and is still true; hiding it because a
        // separate, external read failed reports the chain inaccurately.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = nftPageAnswers({
                nftType: "text",
                id: 1,
                uri: "https://evil.example/meta.json",
                totalSupply: 100,
            });
            const page = await openPage(browser, origin, {
                route: "/nft/?type=text&id=1",
                answers,
                // The metadata fetch is refused, so the on-chain figure is the
                // last thing this page has to say.
                until: /Edition size:\s*100/,
            });
            const text = await page.evaluate(() => document.body.innerText);
            assert.ok(
                text.includes(METADATA_UNAVAILABLE),
                "the failure must be stated, not implied"
            );
            assert.equal(
                await page.locator(".standard-error-body").count(),
                0,
                "a media failure must not take over the page-level error banner"
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "unreachable image media gets its own state and a retry",
    { skip: !hasBuild },
    async () => {
        // routeOffline aborts every non-origin request, so every IPFS gateway is
        // down by construction. This used to render <img src={undefined}>: no
        // skeleton, no message, nothing.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = nftPageAnswers({
                nftType: "image",
                id: 1,
                uri: onChain({
                    name: "Pic",
                    description: "d",
                    image: "ipfs://QmGone",
                }),
            });
            const page = await openPage(browser, origin, {
                route: "/nft/?type=image&id=1",
                answers,
                until: ".nft-media-unavailable",
            });
            assert.equal(
                await page.locator(".nft-media-unavailable").count(),
                1,
                "the failing media needs a terminal state of its own"
            );
            assert.equal(
                await page.locator("button.nft-media-retry").count(),
                1,
                "an unavailable media state must offer a retry"
            );
            assert.equal(
                await page.locator(".standard-error-body").count(),
                0,
                "a media failure must not take over the page-level error banner"
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "provenance names the contract, the token and where metadata lives",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = nftPageAnswers({
                nftType: "text",
                id: 1,
                uri: onChain({
                    name: "Nutshell",
                    description: "d",
                    text_uri: "data:text/plain,hi",
                }),
            });
            const page = await openPage(browser, origin, {
                route: "/nft/?type=text&id=1",
                answers,
                // The page must say where the metadata lives.
                until: /Metadata\s*On-chain/i,
            });
            const text = await page.evaluate(() => document.body.innerText);
            assert.match(
                text,
                /Token ID\s*1/,
                "the token id must be stated, not only implied by the URL"
            );
            const explorer = `${config.blockExplorer.url}/address/${config.contractAddresses.v1.text}`;
            assert.equal(
                await page.locator(`a[href="${explorer}"]`).count(),
                1,
                "the contract must be linked on the explorer"
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a malformed route issues no contract read",
    { skip: !hasBuild },
    async () => {
        // parseInt("5abc") is 5, so the page used to read a token the URL never
        // named, and an unknown type built a contract at address undefined.
        const uriSelector = ethers.utils.id("uri(uint256)").slice(0, 10);
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            for (const route of [
                "/nft/?type=text&id=5abc",
                "/nft/?type=bogus&id=1",
                // An id with no type built contracts at address undefined
                // with no ABI, and every read threw.
                "/nft/?id=1",
            ]) {
                const calls = [];
                const errors = [];
                const page = await openPage(browser, origin, {
                    onPage: (p) => p.on("pageerror", (e) => errors.push(e.message)),
                    route,
                    onCall: (body) =>
                        calls.push(String(body?.params?.[0]?.data ?? "")),
                    // The refusal is rendered from the parsed route, so once
                    // it is on screen the page has decided what to read.
                    until: ".nft-unsupported-route",
                });
                assert.ok(
                    !calls.some((data) => data.startsWith(uriSelector)),
                    `${route} must not read a token: ${calls.join(",")}`
                );
                // The reads are effects that start after the refusal renders.
                await page.waitForTimeout(1500);
                assert.deepEqual(errors, [], `${route} must not throw`);
                await page.close();
            }
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "an unsupported route says so instead of silently redirecting",
    { skip: !hasBuild },
    async () => {
        // `marketplace` is a configured address but not a collection, and -1 is
        // not a token. Bouncing to the home page tells the visitor nothing about
        // why the link they followed did not work.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            for (const route of [
                "/nft/?type=marketplace&id=1",
                "/nft/?type=text&id=-1",
            ]) {
                const page = await openPage(browser, origin, {
                    route,
                    until: ".nft-unsupported-route",
                });
                assert.equal(
                    await page.locator(".nft-unsupported-route").count(),
                    1,
                    `${route} must state that it names no token`
                );
                assert.ok(
                    page.url().includes("/nft/"),
                    `${route} must not be redirected away`
                );
                await page.close();
            }

            // The mirror case: a fix that rejects everything must not pass.
            const page = await openPage(browser, origin, {
                route: "/nft/?type=text&id=1",
                answers: nftPageAnswers({
                    nftType: "text",
                    id: 1,
                    uri: onChain({
                        name: "Nutshell",
                        description: "d",
                        text_uri: "data:text/plain,hi",
                    }),
                }),
                // The token has to have rendered before "no refusal here"
                // means anything.
                until: /Token ID\s*1/,
            });
            assert.equal(
                await page.locator(".nft-unsupported-route").count(),
                0,
                "a valid route must still render the token"
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "user content is framed as unendorsed and its links stay inert",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = nftPageAnswers({
                nftType: "text",
                id: 1,
                uri: onChain({
                    name: "Nutshell",
                    description: "d",
                    text_uri:
                        "data:text/html,<a href='https://evil.example'>click</a>",
                }),
            });
            const page = await openPage(browser, origin, {
                route: "/nft/?type=text&id=1",
                answers,
                until: "iframe",
            });
            // The sanitised content is put into the frame after it mounts, and
            // the frame sizes itself off that content.
            await waitUntil(
                async () =>
                    /click/.test(
                        await page
                            .locator("iframe")
                            .first()
                            .evaluate(
                                (el) => el.contentDocument?.body?.innerText ?? ""
                            )
                    ),
                { label: "the sanitised content in the viewer" }
            );
            // The built page shipped `sandbox` with no value, which React drops
            // for a string attribute, so no sandbox reached the browser at all.
            // The value has to be exactly this: `allow-same-origin` alone keeps
            // scripts, forms, popups, downloads and top-level navigation off
            // while letting the viewer measure its own height through the
            // frame's DOM (a fully empty sandbox renders the content at 0px).
            // Any added token — allow-scripts above all — fails here.
            assert.equal(
                await page.locator("iframe").first().getAttribute("sandbox"),
                "allow-same-origin",
                "the viewer sandbox must be present and grant nothing else"
            );
            // The sandbox and the viewer's own height measurement are in
            // tension: the viewer sizes itself by reading the frame's DOM, so a
            // fully empty sandbox would render every text NFT at 0px while every
            // other assertion in this suite still passed. Pin the height here,
            // or "tighten the sandbox" becomes an invisible outage.
            const frame = await page
                .locator("iframe")
                .first()
                .evaluate((el) => ({
                    clientHeight: el.clientHeight,
                    body: el.contentDocument?.body?.innerText ?? "",
                }));
            assert.ok(
                frame.clientHeight > 0,
                "the viewer must still size itself to its content"
            );
            assert.match(
                frame.body,
                /click/,
                "the sanitised content must actually be in the frame"
            );

            const text = await page.evaluate(() => document.body.innerText);
            assert.match(
                text,
                /not reviewed or endorsed/i,
                "the page must say the content is the creator's, not ours"
            );
            assert.match(
                text,
                /links inside it are disabled/i,
                "an inert link must be explained, not left to look broken"
            );
            assert.match(
                text,
                /not identity-verified/i,
                "an author address proves control of a key, not who someone is"
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a late answer for the token the user left cannot overwrite the token they are on",
    { skip: !hasBuild },
    async () => {
        // Client-side navigation, not a second goto: a goto reloads the
        // document, the component remounts, and no stale response can survive
        // — a test written that way passes whether the bug is present or not.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            // One table: every entry is keyed by the encoded token id, so the
            // two tokens' answers cannot collide.
            const answers = {
                ...nftPageAnswers({ id: 1, totalSupply: 100 }),
                ...nftPageAnswers({ id: 2, totalSupply: 10 }),
            };
            const nft = config.contractAddresses.v1.text.toLowerCase();
            const totalSupplySig = new ethers.utils.Interface([
                "function totalSupply(uint256) view returns (uint256)",
            ]).getSighash("totalSupply");

            // The stale read, counted at both ends: a navigation that happens
            // before it is issued proves nothing, and an assertion made before
            // its answer lands cannot see the overwrite it is looking for.
            const stale = { issued: 0, answered: 0 };
            const page = await browser.newPage();
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: async (body) => {
                        const call = body?.params?.[0] ?? {};
                        const to = String(call.to ?? "").toLowerCase();
                        const data = String(call.data ?? "").toLowerCase();
                        if (
                            to === nft &&
                            data.startsWith(totalSupplySig) &&
                            Number("0x" + data.slice(10, 74)) === 1
                        ) {
                            // The slow read the user navigated away from: it
                            // lands well after token 2 has already answered.
                            stale.issued += 1;
                            await new Promise((r) => setTimeout(r, 1500));
                            stale.answered += 1;
                        }
                        return answerCall(answers, body);
                    },
                },
            });
            await installMockWallet(page, {
                chain: { answers, blockNumber: BLOCK },
            });
            await page.goto(`${origin}/nft/?type=text&id=1`, {
                waitUntil: "domcontentloaded",
            });
            await waitForHydration(page);
            await waitUntil(() => stale.issued > 0, {
                label: "the slow token-1 read to be in flight",
            });

            await page.evaluate(() =>
                window.___navigate("/nft?type=text&id=2")
            );
            await waitUntil(() => stale.answered > 0, {
                label: "the abandoned read to answer",
            });
            const bodyText = async () =>
                (await page.evaluate(() => document.body.innerText)).replace(
                    /\s+/g,
                    " "
                );
            await waitUntil(async () => /Edition size: 10\b/.test(await bodyText()), {
                label: "token 2 to render",
            });
            // Bounded on purpose: the stale answer has left the harness, but
            // the render it could corrupt is a task or two later in the page
            // and nothing on screen marks a value that must never appear.
            // Measured rather than guessed: widening this to 4000 changed
            // nothing at load average ~45, so the overwrite does not land late,
            // it does not land.
            await page.waitForTimeout(300);

            const text = await bodyText();
            assert.match(text, /Edition size: 10\b/);
            assert.doesNotMatch(text, /Edition size: 100\b/);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "the Owners and History tabs are reachable and operable from the keyboard",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = nftPageAnswers({ id: 1 });
            const page = await openPage(browser, origin, {
                route: "/nft/?type=text&id=1",
                answers,
                until: ".tabs li",
            });

            const reached = [];
            for (let i = 0; i < 60; i++) {
                await page.keyboard.press("Tab");
                reached.push(
                    await page.evaluate(() =>
                        (document.activeElement?.textContent ?? "").trim()
                    )
                );
                if (reached.at(-1) === "History") break;
            }
            assert.ok(
                reached.includes("Owners"),
                "Owners tab is not focusable"
            );
            assert.ok(
                reached.includes("History"),
                "History tab is not focusable"
            );

            // Focus is on History; the tab must respond to a key, not only a click.
            await page.keyboard.press("Enter");
            const historyIsActive = () =>
                page.evaluate(() =>
                    document
                        .querySelector(".tabs li:nth-child(2)")
                        ?.className.includes("is-active")
                );
            await waitUntil(historyIsActive, {
                label: "Enter to switch to the History tab",
            });
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "media is not fetched until the creator policy decision is known",
    { skip: !hasBuild },
    async () => {
        // The content policy can hide a token because of WHO created it, and
        // the creator is an `authorOf` read. Until that read lands the page
        // does not know whether this media may be shown, so it must not pull
        // the bytes: "hidden" means not fetched, not fetched and then hidden.
        // The metadata here is on-chain, so nothing but the policy stands
        // between the page load and the media request.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        const CID = "QmRaceCanary";
        let releaseAuthor;
        const authorHeld = new Promise((resolve) => {
            releaseAuthor = resolve;
        });
        try {
            const answers = nftPageAnswers({
                nftType: "image",
                id: 1,
                uri: onChain({
                    name: "Canary",
                    description: "d",
                    image: `ipfs://${CID}`,
                }),
            });
            const mediaRequests = [];
            const page = await browser.newPage();
            page.on("request", (request) => {
                if (request.url().includes(CID)) {
                    mediaRequests.push(request.url());
                }
            });
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: async (body) => {
                        const data = String(
                            body?.params?.[0]?.data ?? ""
                        ).toLowerCase();
                        if (data.startsWith(AUTHOR_OF)) {
                            await authorHeld;
                        }
                        return answerCall(answers, body);
                    },
                },
            });
            await installMockWallet(page, {
                chain: { answers, blockNumber: BLOCK },
            });
            await page.goto(`${origin}/nft/?type=image&id=1`, {
                waitUntil: "domcontentloaded",
            });
            await waitForHydration(page);
            // The metadata is in hand: everything the media fetch needs except
            // permission to run.
            await waitUntil(
                async () =>
                    /Canary/.test(
                        await page.evaluate(() => document.body.innerText)
                    ),
                { label: "the token's on-chain metadata" }
            );

            // Generous next to the milliseconds an unguarded fetch takes: on
            // the unfixed page the request is already recorded by now.
            const fetchedEarly = await waitUntil(
                () => mediaRequests.length > 0,
                { timeout: 3000 }
            ).catch(() => false);
            assert.equal(
                fetchedEarly,
                false,
                `no media may be fetched while the creator is unknown, got: ${mediaRequests}`
            );

            releaseAuthor();
            // Anti-vacuity: the same request must happen once the decision is
            // known, or this test would pass against a page that never loads
            // media at all.
            await waitUntil(() => mediaRequests.length > 0, {
                label: "the media request, once the creator is known",
            });
        } finally {
            releaseAuthor();
            await browser.close();
            server.close();
        }
    }
);

test(
    "a creator read that fails leaves the media unfetched, not unguarded",
    { skip: !hasBuild },
    async () => {
        // The creator is the input an address-scoped entry is matched against.
        // A failed `authorOf` is an UNKNOWN creator, not an absent one, so
        // treating it as "no entry names them" would let any transient RPC
        // failure fetch and paint the very media an entry exists to suppress —
        // a suppression control that a flaky node switches off. The page fails
        // closed and offers its Retry instead.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        const CID = "QmUncheckedCreator";
        try {
            const answers = nftPageAnswers({
                nftType: "image",
                id: 1,
                uri: onChain({
                    name: "Unchecked",
                    description: "d",
                    image: `ipfs://${CID}`,
                }),
            });
            const mediaRequests = [];
            const page = await browser.newPage();
            page.on("request", (request) => {
                if (request.url().includes(CID)) {
                    mediaRequests.push(request.url());
                }
            });
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: (body) => {
                        const data = String(
                            body?.params?.[0]?.data ?? ""
                        ).toLowerCase();
                        // Empty return data: the shape a reverting or
                        // half-synced node actually answers with.
                        return data.startsWith(AUTHOR_OF)
                            ? "0x"
                            : answerCall(answers, body);
                    },
                },
            });
            await installMockWallet(page, {
                chain: { answers, blockNumber: BLOCK },
            });
            await page.goto(`${origin}/nft/?type=image&id=1`, {
                waitUntil: "domcontentloaded",
            });
            await waitForHydration(page);
            // Anti-vacuity: the page must reach a terminal state, or "no media
            // was fetched" would only mean "the page never got that far". The
            // metadata is on chain, so it lands whatever `authorOf` does.
            await waitUntil(
                async () =>
                    /Unchecked/.test(
                        await page.evaluate(() => document.body.innerText)
                    ),
                { label: "the token's on-chain metadata" }
            );
            await page
                .locator(".nft-media-retry")
                .first()
                .waitFor({ timeout: CONDITION_TIMEOUT });

            assert.deepEqual(
                mediaRequests,
                [],
                `no media may be fetched when the creator could not be read, got: ${mediaRequests}`
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

/** A 1x1 PNG, inline: media that needs no gateway and cannot fail offline. */
const PIXEL_PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const AUTHOR_OF = ethers.utils.id("authorOf(uint256)").slice(0, 10);
const isAuthorRead = (body) =>
    String(body?.params?.[0]?.data ?? "").startsWith(AUTHOR_OF);

// On chain, so the media resolves with no network at all. A gateway image fails
// offline, and its own error would REPLACE the creator error, which is the same
// visible recovery for the wrong reason.
const pixelAnswers = () =>
    nftPageAnswers({
        nftType: "image",
        id: 1,
        uri: onChain({ name: "Recovered", description: "d", image: PIXEL_PNG }),
    });
const pixelLoaded = (page) =>
    page.waitForFunction(
        (src) =>
            [...document.images].some(
                (image) => image.src === src && image.naturalWidth > 0
            ),
        PIXEL_PNG,
        { timeout: CONDITION_TIMEOUT }
    );

test(
    "a same-item refresh keeps the new edition size and royalty even when the first replies arrive last",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        // Synthetic markers distinguish the two sets of replies. A simulated
        // partial burn triggers the item's normal refresh after confirmation.
        const details = (totalSupply, royaltyBps) => nftPageAnswers({
            totalSupply,
            royaltyBps,
            balances: { [TEST_ACCOUNT]: 5 },
            uri: onChain({ name: "One", text_uri: "data:text/plain,one" }),
        });
        const initial = {
            ...details(11, 100),
            ...chainAnswers([
                { to: "text", fn: "lastTokenId", returns: [1] },
                { to: "image", fn: "lastTokenId", returns: [0] },
            ]),
        };
        const fresh = details(22, 200);
        const fields = Object.keys(fresh).filter((key) => fresh[key] !== initial[key]);
        assert.equal(fields.length, 2);
        try {
            for (const delay of [false, true]) {
                const page = await browser.newPage();
                await routeOffline(page, origin, {
                    rpc: { eth_blockNumber: BLOCK, eth_call: (body) => answerCall(initial, body) },
                });
                await installMockWallet(page, {
                    chain: {
                        answers: initial,
                        blockNumber: BLOCK,
                        receipt: chainReceipt({ blockNumber: RECEIPT_BLOCK }),
                    },
                });
                // Connect first so the initial read and the receipt-triggered
                // refresh both use the very same wallet and reader.
                await page.goto(origin + "/vault/", { waitUntil: "domcontentloaded" });
                await connectWallet(page);
                const card = page.getByRole("link", { name: "View One", exact: true });
                await card.waitFor();
                await page.evaluate(({ delay, fields, fresh }) => {
                    const wallet = window.ethereum;
                    const request = wallet.request.bind(wallet);
                    const held = [];
                    const reads = { first: [], returned: 0, refreshed: [] };
                    window.detailReads = reads;
                    window.releaseDetails = () => held.reverse().forEach((resolve) => resolve());
                    let mined = false;
                    wallet.request = async (args) => {
                        const result = await request(args);
                        if (args.method === "eth_getTransactionReceipt" && result?.status === "0x1") {
                            Object.assign(window.__chainState.answers, fresh);
                            mined = true;
                        }
                        if (args.method !== "eth_call") return result;
                        const { to, data } = args.params[0];
                        const key = (to + ":" + data).toLowerCase();
                        if (fields.includes(key)) {
                            if (mined) {
                                reads.refreshed.push(key);
                            } else {
                                reads.first.push(key);
                                if (delay) await new Promise((resolve) => held.push(resolve));
                                reads.returned++;
                            }
                        }
                        return result;
                    };
                }, { delay, fields, fresh });
                await card.click();
                await page.waitForFunction(() => new Set(window.detailReads.first).size === 2);
                const size = page.getByText(/^Edition size:/);
                const royalty = page.getByText(/% of every secondary sale/);
                if (!delay) {
                    await waitForTextMatch(size, /Edition size:\s*11\b/);
                    await waitForTextMatch(royalty, /^1\.00%/);
                }
                await page.getByText("Not listed: 5", { exact: true }).waitFor();
                await openModal(page, /^Burn$/);
                await page.locator('.modal-card-body input[name="amount"]').fill("1");
                await footerButton(page).click();
                await waitForTextMatch(size, /Edition size:\s*22\b/);
                await waitForTextMatch(royalty, /^2\.00%/);
                const before = await page.evaluate(() => window.detailReads);
                assert.equal(new Set(before.refreshed).size, 2, "both reads followed the receipt");
                assert.equal(before.returned, delay ? 0 : before.first.length);
                await page.evaluate(() => window.releaseDetails());
                await page.waitForFunction(() =>
                    window.detailReads.returned === window.detailReads.first.length
                );
                // Only start the absence check after every held reply has
                // returned. Ethers and React still need to process them.
                const oldValue = page.getByText(/^(Edition size: 11|1\.00% of every)/).first();
                const reverted = delay && await oldValue.waitFor({ timeout: 1000 }).then(
                    () => true,
                    (error) => {
                        if (error.name !== "TimeoutError") throw error;
                        return false;
                    }
                );
                assert.deepEqual(
                    {
                        size: await size.textContent(),
                        royalty: (await royalty.textContent()).split("%")[0],
                        reverted,
                    },
                    { size: "Edition size: 22", royalty: "2.00", reverted: false },
                    delay ? "late answers replaced the refresh" : "ordinary refresh"
                );
                await page.close();
            }
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "an older creator read that fails is never shown over the newer one",
    { skip: !hasBuild },
    async () => {
        // Connecting starts a second creator read. The first fails while it is
        // still out. It used to put "creator could not be read" on the page,
        // and at one time left it there over media the page went on to fetch.
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = pixelAnswers();
            const page = await browser.newPage();
            const ends = [];
            let release;
            const secondStarted = new Promise((resolve) => { release = resolve; });
            // Another network leaves the public reader in place.
            await installMockWallet(page, { chainId: "0x1", chain: { answers, blockNumber: BLOCK } });
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: async (body) => {
                        if (!isAuthorRead(body)) {
                            return answerCall(answers, body);
                        }
                        const read = ends.push("sent") - 1;
                        if (read === 0) {
                            await secondStarted;
                        } else {
                            release();
                            await new Promise((r) => setTimeout(r, 400));
                        }
                        ends[read] = read === 0 ? "failed" : "answered";
                        return read === 0 ? "0x" : answerCall(answers, body);
                    },
                },
            });
            await page.addInitScript(() => {
                window.__creatorErrors = 0;
                new MutationObserver(() => {
                    const root = document.getElementById("___gatsby");
                    if (/creator could not be read/i.test(root?.textContent)) {
                        window.__creatorErrors++;
                    }
                }).observe(document, {
                    childList: true,
                    subtree: true,
                    characterData: true,
                });
            });
            await page.goto(`${origin}/nft/?type=image&id=1`, {
                waitUntil: "domcontentloaded",
            });
            await waitForHydration(page);

            await waitUntil(() => ends.length === 1, { label: "first creator read" });
            await connectWallet(page);
            // Only now can "never shown" mean anything.
            await pixelLoaded(page);
            assert.deepEqual(ends, ["failed", "answered"]);
            assert.equal(await page.evaluate(() => window.__creatorErrors), 0);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a creator error clears when a later read succeeds, without a Retry",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = pixelAnswers();
            const page = await browser.newPage();
            let failing = true;
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: (body) =>
                        failing && isAuthorRead(body)
                            ? "0x"
                            : answerCall(answers, body),
                },
            });
            // On another network the page keeps its own RPC, so connecting reads
            // the creator again without the reset that clears every error.
            await installMockWallet(page, {
                chainId: "0x1",
                chain: { answers, blockNumber: BLOCK },
            });
            await page.goto(`${origin}/nft/?type=image&id=1`, {
                waitUntil: "domcontentloaded",
            });
            const media = page.locator(".nft-media-unavailable");
            await waitForTextMatch(media, /creator could not be read/);

            failing = false;
            await connectWallet(page);
            await pixelLoaded(page);
            assert.equal(await media.count(), 0);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a history that cannot be read says so, and Retry loads it",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const answers = nftPageAnswers({ id: 1 });
            const page = await browser.newPage();
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    // The creator is never read here, and the history must
                    // load without it.
                    eth_call: (body) =>
                        body.params[0].data.startsWith(AUTHOR_OF)
                            ? "0x"
                            : answerCall(answers, body),
                },
            });
            let busy = true;
            await page.route("**://**", (route) =>
                busy && /eth_getLogs/.test(route.request().postData() ?? "")
                    ? route.abort()
                    : route.fallback()
            );
            await page.goto(`${origin}/nft/?type=text&id=1`, {
                waitUntil: "domcontentloaded",
            });

            const failure = page.locator(".nft-history-error");
            await waitForTextMatch(failure, /public RPC is busy/);
            assert.match(
                await page.evaluate(() => document.body.innerText),
                /Minted in\s+Unavailable/
            );
            await page.getByRole("tab", { name: "History" }).click();
            assert.equal(await failure.count(), 1);
            assert.equal(await page.locator(".nft-history-empty").count(), 0);

            busy = false;
            await failure.getByRole("button", { name: "Retry" }).click();
            await page.locator(".nft-history-empty").waitFor();
            assert.equal(await failure.count(), 0);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

/** A scan asks for the block 16 below the head. It is not one whose time is shown. */
const isHeadCheck = (sent) => sent.includes(ethers.utils.hexValue(BLOCK - 16));

/**
 * The item page with its first history read scanning and a second one started
 * by the media Retry. The test decides when each one gets its answer.
 */
async function openTwoReads(browser, origin, { onHead, onLogs }) {
    const answers = nftPageAnswers({
        nftType: "image",
        id: 1,
        uri: onChain({
            name: "Pic",
            description: "d",
            image: "ipfs://QmGone",
        }),
    });
    const page = await browser.newPage();
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: BLOCK,
            eth_call: (body) => answerCall(answers, body),
        },
    });
    let heads = 0;
    await page.route("**://**", async (route) => {
        const sent = route.request().postData() ?? "";
        const answered = /eth_getLogs/.test(sent)
            ? await onLogs()
            : /eth_blockNumber/.test(sent)
            ? await onHead(++heads)
            : true;
        return answered ? route.fallback() : route.abort();
    });
    await page.goto(`${origin}/nft/?type=image&id=1`, {
        waitUntil: "domcontentloaded",
    });
    await page.locator("button.nft-media-retry").click();
    await page.getByRole("tab", { name: "History" }).click();
    return page;
}

const gate = () => {
    let open;
    const opened = new Promise((resolve) => (open = resolve));
    return { open, opened };
};

test(
    "an earlier read that fails late does not hide the history of a later one",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const firstLogs = gate();
            const secondHead = gate();
            let refused = 0;
            const page = await openTwoReads(browser, origin, {
                onHead: async (n) => {
                    if (n > 1) await secondHead.opened;
                    return true;
                },
                // One range, sent three times, and then the first read fails.
                onLogs: async () => {
                    await firstLogs.opened;
                    return ++refused > 3;
                },
            });
            firstLogs.open();
            await waitUntil(() => refused === 3, {
                label: "the first read to fail",
            });
            await page.waitForTimeout(300);
            secondHead.open();

            await page.locator(".nft-history-empty").waitFor();
            assert.equal(await page.locator(".nft-history-error").count(), 0);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "an earlier read that succeeds late does not hide the failure of a later one",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const firstLogs = gate();
            let answered = 0;
            const page = await openTwoReads(browser, origin, {
                onHead: (n) => n === 1,
                onLogs: async () => {
                    await firstLogs.opened;
                    answered += 1;
                    return true;
                },
            });
            const failure = page.locator(".nft-history-error");
            await failure.waitFor();
            firstLogs.open();
            await waitUntil(() => answered > 0, {
                label: "the first read to be answered",
            });
            // Nothing marks the first read's end on screen, which is the point.
            await page.waitForTimeout(500);

            assert.equal(await failure.count(), 1);
            assert.equal(await page.locator(".nft-history-empty").count(), 0);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a scanned activity feed survives the reads after it failing",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const block = Number(BLOCK);
            const { logs } = chainReceipt({
                blockNumber: BLOCK,
                transferSingle: { nft: "image" },
            });
            const mint = {
                ...logs[0],
                address: logs[0].address.toLowerCase(),
                transactionHash: `0x${"ef".repeat(32)}`,
            };
            const page = await browser.newPage();
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_getLogs: (body) => answerLogs([mint], body),
                },
            });
            let heads = 0;
            await page.route("**://**", (route) => {
                const sent = route.request().postData() ?? "";
                const refused =
                    (/eth_getBlockByNumber/.test(sent) && !isHeadCheck(sent)) ||
                    (/eth_blockNumber/.test(sent) && ++heads > 1);
                return refused ? route.abort() : route.fallback();
            });
            await page.goto(`${origin}/activity/`, {
                waitUntil: "domcontentloaded",
            });

            await waitForReady(page, new RegExp(`BLOCK ${block}\\b`));
            await waitForReady(page, /an unknown number of blocks behind/);
            const text = await page.evaluate(() => document.body.innerText);
            assert.match(text, /MINT/);
            assert.equal(await page.locator(".nft-scan-error").count(), 0);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

// The chain is `behind` blocks past the scan, and `steps` are the heads the RPC
// gives after it, relative to the scan's.
for (const [what, steps, behind] of [
    ["the next node is one block behind", [-1], 0],
    ["the chain has grown by five", [5], 5],
    ["the next head is false", [5000, 5], 5],
]) {
    test(
        `an activity feed says how far the chain is past it: ${what}`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const block = Number(BLOCK);
                const page = await browser.newPage();
                let heads = 0;
                await routeOffline(page, origin, {
                    rpc: {
                        // The scan's head first, then the ones that are asked for after it.
                        eth_blockNumber: () =>
                            ethers.utils.hexValue(
                                block + ([0, ...steps][heads++] ?? steps.at(-1))
                            ),
                        eth_getBlockByNumber: ({ params: [number] }) =>
                            Number(number) <= block + behind ? { number } : null,
                        eth_getLogs: (body) => answerLogs([], body),
                    },
                });
                await page.goto(`${origin}/activity/`, {
                    waitUntil: "domcontentloaded",
                });
                await waitForReady(page, /blocks? behind/);
                const text = await page.evaluate(() => document.body.innerText);
                assert.match(
                    text,
                    new RegExp(`block ${block} \\(${behind} blocks behind the head\\)`)
                );
                assert.equal(heads, 1 + steps.length);
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

test(
    "a failed block read does not replace a time that was read",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            // Two mints in one block, so its time is read once for each.
            const mints = [1, 2].map((id) => {
                const { logs } = chainReceipt({
                    blockNumber: BLOCK,
                    transferSingle: { nft: "image", id },
                });
                return {
                    ...logs[0],
                    address: logs[0].address.toLowerCase(),
                    logIndex: `0x${id}`,
                    transactionHash: `0x${String(id).repeat(64)}`,
                };
            });
            const page = await browser.newPage();
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_getLogs: (body) => answerLogs(mints, body),
                    eth_getBlockByNumber: {
                        hash: `0x${"cd".repeat(32)}`,
                        parentHash: `0x${"ce".repeat(32)}`,
                        number: BLOCK,
                        timestamp: "0x65000000",
                        nonce: "0x0000000000000000",
                        difficulty: "0x0",
                        gasLimit: "0x1c9c380",
                        gasUsed: "0x0",
                        miner: ethers.constants.AddressZero,
                        extraData: "0x",
                        transactions: [],
                    },
                },
            });
            let blockReads = 0;
            await page.route("**://**", (route) => {
                const sent = route.request().postData() ?? "";
                return /eth_getBlockByNumber/.test(sent) &&
                    !isHeadCheck(sent) &&
                    ++blockReads > 1
                    ? route.abort()
                    : route.fallback();
            });
            await page.goto(`${origin}/activity/`, {
                waitUntil: "domcontentloaded",
            });

            await waitForReady(page, /\bAGO\b/);
            // One answered, and the other refused all three times.
            await waitUntil(() => blockReads === 4, {
                label: "the second read to fail",
            });
            await page.waitForTimeout(300);
            const text = await page.evaluate(() => document.body.innerText);
            assert.equal(text.match(/\bAGO\b/g)?.length, 2);
            assert.doesNotMatch(text, /BLOCK \d+/);
        } finally {
            await browser.close();
            server.close();
        }
    }
);
