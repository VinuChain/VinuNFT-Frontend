import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import {
    hasBuild,
    useBrowser,
    browser,
    origin,
    routeOffline,
    installMockWallet,
    connectWallet,
    waitForQuiet,
    waitUntil,
    waitForTextMatch,
    waitForWalletCalls,
    sends,
    walletCalls,
    footerButton,
    openModal,
    BLOCK,
    RECEIPT_BLOCK,
    chainMisses,
    chainReceipt,
    answerCall,
    nftPageAnswers,
    appConfig as config,
    TEST_ACCOUNT,
} from "./helpers/browserHarness.mjs";
import {
    checkFeesPerOpening,
    failWalletFees,
    holdFees,
    ownRoyaltyReads,
} from "./helpers/feeOpenings.mjs";

const NFT = config.contractAddresses.v1.text;
const MARKETPLACE = config.contractAddresses.v1.marketplace;
const nftIface = new ethers.utils.Interface([
    "function isApprovedForAll(address,address)",
    "function setApprovalForAll(address,bool)",
]);
const marketplaceIface = new ethers.utils.Interface([
    "function listToken(address,uint256,address,uint256,uint256)",
    "function editListing(address,uint256,uint256,uint256,int256,int256)",
    "function delistToken(address,uint256,uint256)",
]);

const LISTED_PRICE = "1.5";

// Edit and Delist only render for a listing the connected account owns
// (Listings.js), so this fixture's seller is TEST_ACCOUNT — the mirror image of
// the buy fixture.
const listingFixture = (overrides = {}) =>
    nftPageAnswers({
        listings: [
            {
                paymentToken: "usdt",
                price: LISTED_PRICE,
                seller: TEST_ACCOUNT,
                amount: 3,
            },
        ],
        balances: { [TEST_ACCOUNT]: 5 },
        approvals: { [TEST_ACCOUNT]: true },
        ...overrides,
    });

useBrowser();

/**
 * `eth_call` replaces the public RPC's answers. `beforeLoad` runs before the page
 * opens, `beforeConnect` once it is open and no wallet is connected yet.
 */
async function openNft(
    answers,
    {
        eth_call = (body) => answerCall(answers, body),
        beforeLoad = async () => {},
        beforeConnect = async () => {},
    } = {}
) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await installMockWallet(page, {
        chain: {
            answers,
            blockNumber: BLOCK,
            receipt: chainReceipt({ blockNumber: RECEIPT_BLOCK }),
        },
    });
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: BLOCK,
            eth_call,
        },
    });
    await beforeLoad(page);
    await page.goto(`${origin}/nft/?type=text&id=1`, {
        waitUntil: "domcontentloaded",
    });
    await beforeConnect(page);
    await connectWallet(page);
    return { page, context, errors };
}

async function fillListing(page, { paymentToken, price, amount = "1" }) {
    await page
        .locator(".modal-card-body select")
        .selectOption(paymentToken);
    await page.locator('.modal-card-body input[name="amount"]').fill(amount);
    await page.locator('.modal-card-body input[name="price"]').fill(price);
}

test(
    "an unapproved seller approves the marketplace first, then can list",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            listingFixture({ approvals: { [TEST_ACCOUNT]: false } })
        );
        try {
            const approvalRead = nftIface.encodeFunctionData(
                "isApprovedForAll",
                [TEST_ACCOUNT, MARKETPLACE]
            );
            // The answer has to come through the wallet, not only the public RPC.
            await waitUntil(
                async () =>
                    (await walletCalls(page)).some(
                        (c) => c.params?.[0]?.data === approvalRead
                    ),
                { label: "the seller's approval read" }
            );
            await openModal(page, /^List$/);
            await waitForTextMatch(footerButton(page), /Approve Marketplace/);

            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            const [{ params }] = await sends(page);
            assert.equal(ethers.utils.getAddress(params[0].to), NFT);
            const [operator, approved] = nftIface.decodeFunctionData(
                "setApprovalForAll",
                params[0].data
            );
            assert.equal(operator, MARKETPLACE);
            assert.equal(approved, true);
            await waitForTextMatch(footerButton(page), /^List$/);
        } finally {
            await context.close();
        }
    }
);

test(
    "the list dialog lists only on the fees read since it was last opened",
    { skip: !hasBuild },
    async () => {
        const stranger = "0x00000000000000000000000000000000000d1ea5";
        const listing = (seller) => ({
            paymentToken: "usdt",
            price: LISTED_PRICE,
            seller,
            amount: 1,
        });
        const answers = listingFixture({
            listings: [TEST_ACCOUNT, stranger, stranger].map(listing),
            balances: { [TEST_ACCOUNT]: 5, [stranger]: 5 },
            approvals: { [TEST_ACCOUNT]: true, [stranger]: true },
        });
        const open = async (answers) => {
            const held = holdFees((body) => answerCall(answers, body));
            const { eth_call } = held;
            return { ...(await openNft(answers, { eth_call })), held };
        };
        const ownReads = await ownRoyaltyReads(() =>
            open(listingFixture({ listings: [], balances: {} }))
        );
        const { page, context, errors, held } = await open(answers);
        try {
            // One closed list dialog and a closed buy dialog per stranger's
            // listing are mounted, and none of them reads the fee.
            await page
                .locator("button", { hasText: /^List$/ })
                .first()
                .waitFor();
            await waitUntil(
                async () =>
                    (await page
                        .locator("button", { hasText: /^Buy$/ })
                        .count()) === 2,
                { label: "both strangers' listings" }
            );
            await checkFeesPerOpening(page, held, {
                ownReads,
                breakdown: page.getByTestId("listing-proceeds"),
                openLabel: "List",
                waitingLabel: /^Checking the fees/,
                open: () => openModal(page, /^List$/),
                ready: () => waitForTextMatch(footerButton(page), /^List$/),
                retry: async () => {
                    await waitForTextMatch(
                        footerButton(page),
                        /^Check again$/
                    );
                    await footerButton(page).click();
                },
            });
            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a seller can list through the wallet's node when the public one cannot give the fees",
    { skip: !hasBuild },
    async () => {
        const answers = listingFixture();
        const held = holdFees((body) => answerCall(answers, body));
        const { page, context, errors } = await openNft(answers, {
            eth_call: held.eth_call,
        });
        try {
            await waitForQuiet(page);
            await openModal(page, /^List$/);
            await waitUntil(() => held.fees.length === 1, {
                label: "the public fee read",
            });
            held.fees[0].fail();
            await waitForTextMatch(footerButton(page), /^List$/);
            assert.match(
                await page.getByTestId("listing-proceeds").textContent(),
                /Platform fee \(.*Creator royalty \(/s
            );
            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "one Check again repeats a failed approval read and a failed fee read",
    { skip: !hasBuild },
    async () => {
        const answers = listingFixture();
        const { fees, royalties, eth_call } = holdFees((body) =>
            answerCall(answers, body)
        );
        const approval = `${NFT}:${nftIface.encodeFunctionData(
            "isApprovedForAll",
            [TEST_ACCOUNT, MARKETPLACE]
        )}`.toLowerCase();
        const { page, context } = await openNft(
            { ...answers, [approval]: "0x" },
            { eth_call }
        );
        const alerts = page.locator('.modal-card-body [role="alert"]');
        try {
            await waitForQuiet(page);
            await failWalletFees(page);
            await openModal(page, /^List$/);
            await waitUntil(() => fees.length === 1, { label: "the fee read" });
            fees[0].fail();
            await waitUntil(async () => (await alerts.count()) === 2, {
                label: "both failures",
            });
            assert.equal(
                await footerButton(page).getAttribute("aria-label"),
                "Check again for marketplace approval and fees"
            );
            await page.evaluate(
                ([key, answer]) => {
                    window.__chainState.answers[key] = answer;
                },
                [approval, ethers.utils.defaultAbiCoder.encode(["bool"], [true])]
            );
            await footerButton(page).press("Enter");
            await waitUntil(() => fees.length === 2, { label: "the retry" });
            fees[1].answer(250);
            await waitUntil(() => royalties.length === 1, {
                label: "the royalty read",
            });
            royalties[0].answer(1000);
            await waitForTextMatch(footerButton(page), /^List$/);
            assert.equal(await alerts.count(), 0);
        } finally {
            await context.close();
        }
    }
);

test(
    "checking the fees again with an invalid price keeps the keyboard on the button",
    { skip: !hasBuild },
    async () => {
        const answers = listingFixture();
        const { fees, royalties, eth_call } = holdFees((body) =>
            answerCall(answers, body)
        );
        const { page, context } = await openNft(answers, { eth_call });
        const price = page.locator('.modal-card-body input[name="price"]');
        const readsList = () =>
            waitForTextMatch(footerButton(page), /^List$/);
        try {
            await waitForQuiet(page);
            await failWalletFees(page);
            await openModal(page, /^List$/);
            await waitUntil(() => fees.length === 1, { label: "the fee read" });
            fees[0].fail();
            await waitForTextMatch(footerButton(page), /^Check again$/);
            assert.equal(
                await footerButton(page).getAttribute("aria-label"),
                "Check again for fees"
            );
            await price.fill("0");
            await footerButton(page).press("Enter");
            await waitUntil(() => fees.length === 2, { label: "the retry" });
            fees[1].answer(250);
            await waitUntil(() => royalties.length === 1, {
                label: "the royalty read",
            });
            royalties[0].answer(1000);
            await readsList();
            assert.equal(await footerButton(page).isDisabled(), true);
            assert.equal(
                await footerButton(page).evaluate(
                    (button) => button === document.activeElement
                ),
                true
            );
            // The button has the focus, so a key press reaches it.
            await page.keyboard.press("Enter");
            assert.equal(await page.locator(".modal-card").count(), 1);

            await price.fill("2");
            await waitUntil(
                async () => !(await footerButton(page).isDisabled()),
                { label: "the List button" }
            );
            await footerButton(page).press("Enter");
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            assert.equal((await sends(page)).length, 1);
        } finally {
            await context.close();
        }
    }
);

const isApprovalRead = (data) =>
    data?.startsWith(nftIface.getSighash("isApprovedForAll"));

/**
 * Make the page clear and refill the owned amount in one drawing, so the List
 * dialog stays mounted instead of starting over. Otherwise the machine's speed
 * decides. React works through this channel, and here it
 * - takes one task per message. On a fast machine it would run the reads and the
 *   next drawing in one go, before the wallet can answer anything;
 * - gets the next message once the wallet has gone 20 timer turns without a
 *   call. ethers waits a turn between calls, so they are all answered by then.
 */
const drawLate = (page) =>
    page.addInitScript(() => {
        // React stops after a task that seems to have used up its 5 ms. It reads
        // the clock twice before the first one.
        const now = performance.now.bind(performance);
        let reads = null;
        performance.now = () =>
            now() + (reads !== null && ++reads > 2 ? 6 : 0);

        const Channel = window.MessageChannel;
        window.MessageChannel = function () {
            const { port1, port2 } = new Channel();
            const post = port2.postMessage.bind(port2);
            port2.postMessage = (message) => {
                let calls = -1;
                let quiet = 0;
                const turn = () => {
                    const now = window.__walletCalls?.length ?? 0;
                    quiet = now === calls ? quiet + 1 : 0;
                    calls = now;
                    if (quiet >= 20) post(message);
                    else setTimeout(turn, 0);
                };
                turn();
            };
            Object.defineProperty(port1, "onmessage", {
                set(handler) {
                    port1.addEventListener("message", (event) => {
                        reads = 0;
                        try {
                            handler(event);
                        } finally {
                            reads = null;
                        }
                    });
                    port1.start();
                },
            });
            return { port1, port2 };
        };
    });

/**
 * Hold the wallet's network name until __nameNetwork, or only the first answer:
 * ethers asks before every read, and the page asks first when a wallet changes.
 */
const holdNetwork = (page, { first = false } = {}) =>
    page.evaluate((first) => {
        let asked = 0;
        const wallet = window.ethereum;
        const original = wallet.request.bind(wallet);
        const named = new Promise((r) => (window.__nameNetwork = r));
        wallet.request = async (args) => {
            if (args.method === "eth_chainId" && !(first && asked++ > 0)) {
                await named;
            }
            return original(args);
        };
    }, first);

/** Hold the wallet's approval reads for `account` until __releaseApproval. */
const holdWalletApproval = (page, account) =>
    page.evaluate(
        ([selector, owner]) => {
            const wallet = window.ethereum;
            const original = wallet.request.bind(wallet);
            const released = new Promise(
                (r) => (window.__releaseApproval = r)
            );
            wallet.request = async (args) => {
                const data = args.params?.[0]?.data ?? "";
                if (!data.startsWith(selector) || !data.includes(owner)) {
                    return original(args);
                }
                window.__approvalHeld = true;
                await released;
                const answer = await original(args);
                setTimeout(() => (window.__approvalAnswered = true), 500);
                return answer;
            };
        },
        [
            nftIface.getSighash("isApprovedForAll"),
            account.slice(2).toLowerCase(),
        ]
    );

for (const [late, answer] of [
    ["says not approved", () => ethers.constants.HashZero],
    [
        "fails",
        () => {
            throw new Error("node is down");
        },
    ],
]) {
    test(
        `an approved seller gets List from the wallet, and a slower public read that ${late} changes nothing`,
        { skip: !hasBuild },
        async () => {
            const answers = listingFixture();
            let asked = false;
            let answered = false;
            let release;
            const released = new Promise((r) => (release = r));
            const { page, context } = await openNft(answers, {
                eth_call: async (body) => {
                    if (!isApprovalRead(body.params[0].data)) {
                        return answerCall(answers, body);
                    }
                    asked = true;
                    await released;
                    answered = true;
                    return answer();
                },
                beforeLoad: drawLate,
                beforeConnect: (page) => holdNetwork(page),
            });
            try {
                // The dialog asks the public RPC first: the page moves its
                // reads to the wallet once it knows the wallet's network.
                await waitUntil(() => asked, {
                    label: "the public approval read",
                });
                await openModal(page, /^List$/);
                assert.equal(
                    await footerButton(page).textContent(),
                    "Checking your approval..."
                );
                assert.equal(await footerButton(page).isDisabled(), true);

                await page.evaluate(() => window.__nameNetwork());
                await waitForTextMatch(footerButton(page), /^List$/);
                assert.equal(answered, false);

                release();
                await waitUntil(() => answered, {
                    label: "the late public answer",
                });
                await page.waitForTimeout(1000);
                assert.equal(await footerButton(page).textContent(), "List");
                assert.equal(
                    await page.locator(".standard-error-body").count(),
                    0
                );
                assert.equal((await sends(page)).length, 0);
            } finally {
                release();
                await context.close();
            }
        }
    );
}

for (const [how, broken] of [
    ["fails", "throw"],
    ["never answers", "hang"],
]) {
    test(
        `an approval read that ${how} says so, and Check again recovers`,
        { skip: !hasBuild },
        async () => {
            const answers = listingFixture();
            // Neither the public RPC nor the wallet can read it at first.
            const { page, context } = await openNft(answers, {
                eth_call: (body) => {
                    if (!isApprovalRead(body.params[0].data)) {
                        return answerCall(answers, body);
                    }
                    if (broken === "hang") return new Promise(() => {});
                    throw new Error("node is down");
                },
                beforeConnect: (page) =>
                    page.evaluate(
                        ([selector, broken]) => {
                            // The page's 20 seconds, without waiting for them.
                            const later = window.setTimeout;
                            window.setTimeout = (run, ms, ...args) =>
                                later(run, ms === 20000 ? 1000 : ms, ...args);
                            const wallet = window.ethereum;
                            const original = wallet.request.bind(wallet);
                            window.__broken = broken;
                            wallet.request = async (args) => {
                                const data = args.params?.[0]?.data ?? "";
                                if (
                                    !window.__broken ||
                                    !data.startsWith(selector)
                                ) {
                                    return original(args);
                                }
                                if (window.__broken === "hang") {
                                    return new Promise(() => {});
                                }
                                throw Object.assign(
                                    new Error("Internal JSON-RPC error."),
                                    { code: -32603 }
                                );
                            };
                        },
                        [nftIface.getSighash("isApprovedForAll"), broken]
                    ),
            });
            try {
                await openModal(page, /^List$/);
                await waitForTextMatch(footerButton(page), /^Check again$/);
                await waitForTextMatch(
                    page.locator(".modal-card-body").getByRole("alert"),
                    /couldn't check whether you have\s+approved/
                );

                await page.evaluate(() => (window.__broken = null));
                await footerButton(page).click();
                await waitForTextMatch(footerButton(page), /^List$/);
                assert.equal(
                    await footerButton(page).evaluate(
                        (button) => button === document.activeElement
                    ),
                    true,
                    "the keyboard stays on the button"
                );
                assert.equal(
                    await page
                        .locator(".modal-card-body")
                        .getByRole("alert")
                        .count(),
                    0
                );
                assert.equal((await sends(page)).length, 0);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "an approval that mined is not undone by a read from before it",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            listingFixture({ approvals: { [TEST_ACCOUNT]: false } }),
            { beforeLoad: drawLate }
        );
        try {
            await openModal(page, /^List$/);
            await waitForTextMatch(footerButton(page), /Approve Marketplace/);
            // The wallet reports the same account again, and so it is read again.
            await holdWalletApproval(page, TEST_ACCOUNT);
            await page.evaluate((account) => {
                for (const handler of window.ethereum._events.accountsChanged) {
                    handler([account]);
                }
            }, TEST_ACCOUNT);
            await page.waitForFunction(() => window.__approvalHeld);
            await footerButton(page).click();
            await waitForTextMatch(footerButton(page), /^List$/);

            await page.evaluate(() => window.__releaseApproval());
            await page.waitForFunction(() => window.__approvalAnswered);
            assert.equal(await footerButton(page).textContent(), "List");
        } finally {
            await context.close();
        }
    }
);

test(
    "after an account switch the previous account's approval does not count",
    { skip: !hasBuild },
    async () => {
        const next = ethers.utils.getAddress(
            "0x000000000000000000000000000000000000beef"
        );
        // Both accounts sell this token, so the page already knows how many the
        // next one owns and keeps the dialog open through the switch.
        const listing = { paymentToken: "usdt", price: LISTED_PRICE, amount: 3 };
        const { page, context } = await openNft(
            listingFixture({
                listings: [
                    { ...listing, seller: TEST_ACCOUNT },
                    { ...listing, seller: next },
                ],
                balances: { [TEST_ACCOUNT]: 5, [next]: 4 },
                approvals: { [TEST_ACCOUNT]: true, [next]: true },
            })
        );
        const balance = (amount) =>
            waitForTextMatch(
                page.locator(".modal-card-body"),
                new RegExp(`Balance: ${amount}`)
            );
        try {
            // Each listing has been read, and both sellers' balances with them.
            await page.getByText("Other Listings").waitFor();
            await openModal(page, /^List$/);
            await balance(5);
            await waitForTextMatch(footerButton(page), /^List$/);

            await holdNetwork(page, { first: true });
            await holdWalletApproval(page, next);
            await page.evaluate((account) => {
                const wallet = window.ethereum;
                const original = wallet.request.bind(wallet);
                wallet.request = async (args) =>
                    args.method === "eth_accounts" ? [account] : original(args);
                for (const handler of wallet._events.accountsChanged) {
                    handler([account]);
                }
            }, next);
            await page.waitForFunction(() => window.__approvalHeld);
            await balance(4);
            assert.equal(
                await footerButton(page).textContent(),
                "Checking your approval..."
            );

            await page.evaluate(() => window.__releaseApproval());
            await waitForTextMatch(footerButton(page), /^List$/);
        } finally {
            await context.close();
        }
    }
);

test(
    "an approved seller can list, and the price is submitted in the token's own decimals",
    { skip: !hasBuild },
    async () => {
        // The pair to the test above: with the same page and only the stubbed
        // approval flipped, the footer must offer the listing itself.
        const { page, context, errors } = await openNft(listingFixture());
        try {
            await openModal(page, /^List$/);
            await waitForTextMatch(footerButton(page), /^List$/);

            await fillListing(page, {
                paymentToken: "usdt",
                price: "2.5",
                amount: "2",
            });
            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);

            const listings = await sends(page);
            assert.equal(listings.length, 1);
            assert.equal(
                ethers.utils.getAddress(listings[0].params[0].to),
                MARKETPLACE
            );
            const decoded = marketplaceIface.decodeFunctionData(
                "listToken",
                listings[0].params[0].data
            );
            assert.equal(decoded[0], NFT);
            assert.equal(decoded[1].toNumber(), 1);
            assert.equal(decoded[2], config.tokens.usdt.address);
            assert.equal(
                decoded[3].toString(),
                "2500000",
                "2.5 USDT is 2500000 base units, not 2.5e18"
            );
            assert.equal(decoded[4].toNumber(), 2);

            const toast = page.locator(".Toastify__toast").first();
            await waitForTextMatch(toast, /mined/i);
            assert.deepEqual(await chainMisses(page), []);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "the same typed price on an 18-decimal token submits a different amount",
    { skip: !hasBuild },
    async () => {
        // Without this pair, a listToken assertion could be satisfied by any
        // fixed encoding of "2.5".
        const { page, context } = await openNft(listingFixture());
        try {
            await openModal(page, /^List$/);
            await fillListing(page, { paymentToken: "wvc", price: "2.5" });
            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);

            const decoded = marketplaceIface.decodeFunctionData(
                "listToken",
                (await sends(page))[0].params[0].data
            );
            assert.equal(decoded[2], config.tokens.wvc.address);
            assert.equal(decoded[3].toString(), "2500000000000000000");
        } finally {
            await context.close();
        }
    }
);

test(
    "a price finer than the payment token can hold is refused before signing",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(listingFixture());
        try {
            await openModal(page, /^List$/);
            await fillListing(page, {
                paymentToken: "usdt",
                price: "0.0000001",
            });

            await waitForTextMatch(
                page.locator(".modal-card-body"),
                /at most 6 decimal places/i
            );
            assert.equal(await footerButton(page).isDisabled(), true);

            // The same seven-decimal price is perfectly listable in WVC, so the
            // refusal is about the token, not about the digits.
            await fillListing(page, {
                paymentToken: "wvc",
                price: "0.0000001",
            });
            // The refusal was on screen a moment ago; the same price becoming
            // submittable in WVC is the transition that ends this wait.
            await waitUntil(
                async () => !(await footerButton(page).isDisabled()),
                { label: "the WVC price to become submittable" }
            );
            assert.doesNotMatch(
                await page.locator(".modal-card-body").textContent(),
                /at most 6 decimal places/i
            );
            assert.equal(await footerButton(page).isDisabled(), false);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "editing only the price leaves the listed quantity untouched",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(listingFixture());
        try {
            await openModal(page, /^Edit$/);
            await page
                .locator(".modal-card-body label", { hasText: "Edit Price" })
                .locator("input[type=checkbox]")
                .check();
            await page
                .locator('.modal-card-body input[name="price"]')
                .fill("4.25");
            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);

            const [tx] = (await sends(page))[0].params;
            assert.equal(ethers.utils.getAddress(tx.to), MARKETPLACE);
            const decoded = marketplaceIface.decodeFunctionData(
                "editListing",
                tx.data
            );
            assert.equal(decoded[0], NFT);
            assert.equal(decoded[1].toNumber(), 1);
            assert.equal(decoded[2].toNumber(), 0, "the listing edited");
            assert.equal(decoded[3].toString(), "4250000", "the new USDT price");
            assert.equal(decoded[4].toNumber(), -1, "quantity left alone");
            assert.equal(
                decoded[5].toNumber(),
                -1,
                "and therefore no expected-quantity guard"
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "delisting submits delistToken for that listing",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(listingFixture());
        try {
            await page.locator("button", { hasText: /^Delist$/ }).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);

            const [tx] = (await sends(page))[0].params;
            assert.equal(ethers.utils.getAddress(tx.to), MARKETPLACE);
            const decoded = marketplaceIface.decodeFunctionData(
                "delistToken",
                tx.data
            );
            assert.deepEqual(
                [decoded[0], decoded[1].toNumber(), decoded[2].toNumber()],
                [NFT, 1, 0]
            );
            const toast = page.locator(".Toastify__toast").first();
            await waitForTextMatch(toast, /mined/i);
        } finally {
            await context.close();
        }
    }
);

// --- prices and amounts the token parser would refuse -----------------------

const EXPONENT =
    '"Price" must be written as a plain number, without an exponent';
const TOO_PRECISE =
    /USDT prices must have at most 6 decimal places after the decimal point\./;

/** Open the list or edit dialog on a USDT listing, ready for a price. */
async function priceDialog(kind) {
    const { page, context } = await openNft(listingFixture());
    await waitForQuiet(page);
    const body = page.locator(".modal-card-body");
    const price = body.locator('input[name="price"]');
    if (kind === "List") {
        await openModal(page, /^List$/);
        await body.locator("select").selectOption("usdt");
        await waitForTextMatch(footerButton(page), /^List$/);
    } else {
        await openModal(page, /^Edit$/);
        await body.getByLabel("Edit Price").check();
    }
    return { page, context, body, price };
}

const ready = (button) =>
    waitUntil(async () => !(await button.isDisabled()), {
        label: "the footer button",
    });

for (const kind of ["List", "Edit"]) {
    for (const [typed, message] of [
        ["1e-7", EXPONENT],
        ["1e3", EXPONENT],
        ["0.0000001", TOO_PRECISE],
    ]) {
        test(
            `${kind}: the price ${typed} is refused before anything is sent`,
            { skip: !hasBuild },
            async () => {
                const { page, context, body, price } = await priceDialog(kind);
                try {
                    // A good price first, so the refusal is this one's doing.
                    await price.fill("2");
                    await ready(footerButton(page));
                    await price.fill(typed);
                    await waitForTextMatch(
                        body,
                        message instanceof RegExp
                            ? message
                            : new RegExp(message)
                    );
                    assert.equal(await footerButton(page).isDisabled(), true);
                    await footerButton(page).click({ force: true });
                    await page.waitForTimeout(500);
                    assert.deepEqual(await sends(page), []);
                } finally {
                    await context.close();
                }
            }
        );
    }

    test(
        `${kind}: a price with all of USDT's six decimals is sent`,
        { skip: !hasBuild },
        async () => {
            const { page, context, price } = await priceDialog(kind);
            try {
                await price.fill("0.000001");
                await ready(footerButton(page));
                await footerButton(page).click();
                await waitForWalletCalls(page, "eth_sendTransaction", 1);
                const [tx] = (await sends(page))[0].params;
                const decoded = marketplaceIface.decodeFunctionData(
                    kind === "List" ? "listToken" : "editListing",
                    tx.data
                );
                // The price is the fourth argument of both calls.
                assert.equal(decoded[3].toString(), "1");
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "List: the amount 1e0 is refused rather than read as a number",
    { skip: !hasBuild },
    async () => {
        const { page, context, body } = await priceDialog("List");
        try {
            await body.locator('input[name="amount"]').fill("1e0");
            await waitForTextMatch(
                body,
                /"Amount" must be a whole number, without an exponent/
            );
            assert.equal(await footerButton(page).isDisabled(), true);
            await footerButton(page).click({ force: true });
            await page.waitForTimeout(500);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);
