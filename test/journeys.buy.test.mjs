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
    waitForTextMatch,
    waitForWalletCalls,
    waitForQuiet,
    waitUntil,
    walletCalls,
    walletChainRpc,
    declineFirstSend,
    sends,
    sentHash,
    footerButton,
    openModal,
    BLOCK,
    RECEIPT_BLOCK,
    chainAnswers,
    chainMisses,
    chainReceipt,
    nftPageAnswers,
    appConfig as config,
    setChainAnswers,
    hurry,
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
const WVC = config.tokens.wvc;
const marketplaceIface = new ethers.utils.Interface([
    "function buyToken(address,uint256,uint256,uint256,uint256) payable",
]);
const erc20Iface = new ethers.utils.Interface([
    "function approve(address,uint256)",
]);

// Buy controls only render for listings the connected account does not own
// (Listings.js splits on seller === walletAddress), so this fixture's seller
// must not be TEST_ACCOUNT.
const SELLER = ethers.utils.getAddress(
    "0x00000000000000000000000000000000000d1ea5"
);
const escapeDots = (text) => text.replaceAll(".", "\\.");
const PRICE = "3.125";
const PRICE_PATTERN = escapeDots(PRICE);
const PRICE_RAW = ethers.utils.parseUnits(PRICE, WVC.decimals);
const PLENTY = ethers.utils.parseUnits("1000", WVC.decimals).toString();

const buyFixture = (overrides = {}) =>
    nftPageAnswers({
        listings: [
            { paymentToken: "wvc", price: PRICE, seller: SELLER, amount: 4 },
        ],
        balances: { [SELLER]: 10, [TEST_ACCOUNT]: 0 },
        approvals: { [SELLER]: true },
        ...overrides,
    });

const paymentBalance = (raw) =>
    chainAnswers([
        { to: "wvc", fn: "balanceOf", args: [TEST_ACCOUNT], returns: [raw] },
    ]);

useBrowser();

/**
 * `rpc` is given the working RPC handlers and returns the ones to replace. They
 * run while the page is still loading, before this function has returned it.
 * `beforeConnect` runs once the page is open and no wallet is connected yet.
 */
async function openNft(
    answers,
    chainOverrides = {},
    rpc = () => ({}),
    contextOptions = {},
    beforeConnect = async () => {}
) {
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await installMockWallet(page, {
        chain: {
            answers,
            blockNumber: BLOCK,
            receipt: chainReceipt({ blockNumber: RECEIPT_BLOCK }),
            ...chainOverrides,
        },
    });
    const chainRpc = walletChainRpc(page);
    await routeOffline(page, origin, {
        rpc: {
            ...chainRpc,
            eth_gasPrice: () =>
                page.evaluate(() => window.__chainState.gasPrice),
            ...rpc(chainRpc),
        },
    });
    await page.goto(`${origin}/nft/?type=text&id=1`, {
        waitUntil: "domcontentloaded",
    });
    await beforeConnect(page);
    await connectWallet(page);
    return { page, context, errors };
}

const DEPOSIT = ethers.utils.id("deposit()").slice(0, 10);
const ALLOWANCE = ethers.utils.id("allowance(address,address)").slice(0, 10);
const PLATFORM_FEE = ethers.utils.id("platformFeePercentage()").slice(0, 10);
const BALANCE_OF = ethers.utils.id("balanceOf(address)").slice(0, 10);
const BUY_TOKEN = marketplaceIface.getSighash("buyToken");

const sameAddress = (a, b) => a.toLowerCase() === b.toLowerCase();
const isPaymentCall = (body, selector) =>
    sameAddress(body.params[0].to, WVC.address) &&
    body.params[0].data.startsWith(selector);

const vc = (amount) => ethers.utils.parseUnits(amount, 18);
const nativeBalance = (amount) => ({
    nativeBalance: ethers.utils.hexValue(vc(amount)),
});

const modalBody = (page) => page.locator(".modal-card-body");
const alerts = (page) => modalBody(page).getByRole("alert");
const footerReads = (page, label) => waitForTextMatch(footerButton(page), label);
const stepStates = (page) =>
    page
        .getByTestId("buy-steps")
        .locator("li")
        .evaluateAll((items) =>
            items.map((li) => `${li.dataset.step}:${li.dataset.state}`)
        );

/** The dialog covers the toasts, so it has to link the transaction itself. */
const assertExplorerLink = async (page) =>
    assert.equal(
        await modalBody(page)
            .getByRole("link", { name: /explorer/i })
            .getAttribute("href"),
        `${config.blockExplorer.url}/tx/${await sentHash(page)}`
    );

/** Put the wallet on another account; most wallets announce it. */
const moveWallet = (page, account, { announce }) =>
    page.evaluate(
        ([account, announce]) => {
            const wallet = window.ethereum;
            const original = wallet.request.bind(wallet);
            wallet.request = async (args) =>
                args.method === "eth_accounts"
                    ? [account].filter(Boolean)
                    : original(args);
            if (!announce) return;
            for (const handler of wallet._events.accountsChanged) {
                handler([account]);
            }
        },
        [account, announce]
    );

const closeDialog = (page) =>
    page.getByRole("button", { name: "Close" }).click();
/** In a new block, because ethers looks for receipts only when one arrives. */
const mineEverything = (page, receipt) =>
    page.evaluate((r) => {
        const chain = window.__chainState;
        chain.receipt = r;
        chain.blockNumber = `0x${(Number(chain.blockNumber) + 1).toString(16)}`;
    }, receipt);
const toastReads = (page, label) =>
    waitForTextMatch(page.locator(".Toastify__toast").first(), label);

/** Make the wallet never answer `method`. */
const hangWallet = (page, method) =>
    page.evaluate((method) => {
        const wallet = window.ethereum;
        const original = wallet.request.bind(wallet);
        wallet.request = (args) =>
            args.method === method ? new Promise(() => {}) : original(args);
    }, method);
/** Make the wallet sit on `method`; the function returned lets it answer. */
const holdWallet = async (page, method) => {
    await page.evaluate((method) => {
        const wallet = window.ethereum;
        const original = wallet.request.bind(wallet);
        const held = new Promise((resolve) => (window.__release = resolve));
        window.__held = 0;
        wallet.request = async (args) => {
            if (args.method === method) {
                window.__held++;
                await held;
            }
            return original(args);
        };
    }, method);
    return () => page.evaluate(() => window.__release());
};
/** The footer was clicked and the wallet now sits on what `holdWallet` held. */
const waitUntilHeld = (page) =>
    waitUntil(() => page.evaluate(() => window.__held > 0), {
        label: "the wallet to be asked",
    });
/** Click the footer twice before the page can draw it as busy. */
const doubleClickFooter = (button) =>
    button.evaluate((element) => {
        element.click();
        element.click();
    });

/** Click the footer once it offers `label`, so no other step can be signed. */
async function clickFooter(page, label) {
    await footerReads(page, label);
    await waitUntil(() => footerButton(page).isEnabled(), {
        label: `${label} to be enabled`,
    });
    await footerButton(page).click();
}

/** Every transaction sent, having checked that only a WVC deposit has value. */
async function checkedSends(page) {
    const sent = (await sends(page)).map((c) => c.params[0]);
    for (const { to, data, value } of sent) {
        if (sameAddress(to, WVC.address) && data === DEPOSIT) continue;
        assert.equal(
            BigInt(value ?? 0),
            0n,
            `${data.slice(0, 10)} to ${to} must carry no VC`
        );
    }
    return sent;
}

const openBuyModal = (page) => openModal(page, /^Buy$/);

// The footer is disabled until the balance and allowance have been read.
const clickBuyFooter = async (page) => {
    await waitForTextMatch(footerButton(page), /^Buy$/);
    await footerButton(page).click();
};

test(
    "the buy footer offers Approve until the allowance covers the total, then Buy",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture(),
            ...paymentBalance(PLENTY),
        };
        const { page, context, errors } = await openNft(answers);
        try {
            await openBuyModal(page);
            const approveLabel = new RegExp(`Approve ${PRICE_PATTERN} ${WVC.symbol}`);
            // A zero allowance must offer approval, not a purchase.
            await waitForTextMatch(footerButton(page), approveLabel);

            // The mock chain records the approval once it mines.
            await clickFooter(page, approveLabel);
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            // The modal stays open across the approval, so the same footer
            // re-reads the allowance once it mines and must then offer Buy.
            await waitForTextMatch(footerButton(page), /^Buy$/);

            const approvals = (await sends(page)).filter(
                (c) => c.params[0].to.toLowerCase() === WVC.address.toLowerCase()
            );
            assert.equal(approvals.length, 1, "one approval, to the token");
            const decoded = erc20Iface.decodeFunctionData(
                "approve",
                approvals[0].params[0].data
            );
            assert.equal(decoded[0], MARKETPLACE);
            assert.equal(decoded[1].toString(), PRICE_RAW.toString());

            assert.deepEqual(await chainMisses(page), []);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a balance one wei short of the total cannot buy",
    { skip: !hasBuild },
    async () => {
        // The shortfall an 18-decimal token can hide: parseFloat collapses
        // "3.124999999999999999" and "3.125" onto the same double.
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PRICE_RAW.sub(1).toString()),
        };
        const { page, context } = await openNft(answers);
        try {
            await openBuyModal(page);
            await waitForTextMatch(
                page.locator(".modal-card-body"),
                /Insufficient balance/
            );
            assert.equal(
                await footerButton(page).isDisabled(),
                true,
                "an unaffordable purchase must not be submittable"
            );
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a listing whose price changed under the buyer is refused before signing",
    { skip: !hasBuild },
    async () => {
        // What the buyer saw and what the chain now holds, at once: `listings`
        // still answers the rendered price, `getListing` the new one.
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PLENTY),
            ...chainAnswers([
                {
                    to: "marketplace",
                    fn: "getListing",
                    args: [NFT, 1, 0],
                    returns: [
                        [
                            WVC.address,
                            ethers.utils.parseUnits("4.0", WVC.decimals),
                            SELLER,
                            4,
                        ],
                    ],
                },
            ]),
        };
        const { page, context } = await openNft(answers);
        try {
            await openBuyModal(page);
            await clickBuyFooter(page);
            await waitForTextMatch(
                page.locator(".standard-error-body"),
                /price of this listing changed/i
            );
            assert.deepEqual(
                await sends(page),
                [],
                "nothing may be signed against a stale price"
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "a seller who withdrew the marketplace's approval cannot be bought from",
    { skip: !hasBuild },
    async () => {
        // Price and quantity are untouched here, so only the authority check
        // can produce this rejection.
        const answers = {
            ...buyFixture({
                allowance: PLENTY,
                approvals: { [SELLER]: false },
            }),
            ...paymentBalance(PLENTY),
        };
        const { page, context } = await openNft(answers);
        try {
            await openBuyModal(page);
            await clickBuyFooter(page);
            await waitForTextMatch(
                page.locator(".standard-error-body"),
                /withdrawn the marketplace's permission/i
            );
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a fresh listing is bought at the price on screen and the receipt links to the explorer",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PLENTY),
        };
        const { page, context, errors } = await openNft(answers);
        try {
            await openBuyModal(page);
            await page.locator(".modal-card-body input[type=number]").fill("2");
            // The lot total is recomputed from the typed quantity, so it is
            // what says the form holds 2 rather than the default 1.
            await waitForTextMatch(
                page.locator(".modal-card-body"),
                /Total:\s*6\.25\s*WVC/
            );
            await clickBuyFooter(page);
            await waitForWalletCalls(page, "eth_sendTransaction", 1);

            const purchases = (await sends(page)).filter(
                (c) =>
                    c.params[0].to.toLowerCase() === MARKETPLACE.toLowerCase()
            );
            assert.equal(purchases.length, 1);
            await checkedSends(page);
            const decoded = marketplaceIface.decodeFunctionData(
                "buyToken",
                purchases[0].params[0].data
            );
            assert.equal(decoded[0], NFT);
            assert.equal(decoded[1].toNumber(), 1);
            assert.equal(decoded[2].toNumber(), 0, "the listing bought");
            assert.equal(decoded[3].toNumber(), 2, "the quantity typed");
            assert.equal(
                decoded[4].toString(),
                PRICE_RAW.toString(),
                "the unit price the buyer was shown, in the token's own units"
            );

            const hash = await sentHash(page);
            const toast = page.locator(".Toastify__toast").first();
            await waitForTextMatch(toast, /mined/i);
            assert.equal(
                await toast.locator("a").first().getAttribute("href"),
                `${config.blockExplorer.url}/tx/${hash}`
            );
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

// MetaMask's own words, which ethers turns into its longest message.
const METAMASK_DECLINE =
    "MetaMask Tx Signature: User denied transaction signature.";
const wrapLabel = new RegExp(`^Wrap ${PRICE_PATTERN} VC into WVC$`);
const approveLabel = new RegExp(`^Approve ${PRICE_PATTERN} WVC$`);

test(
    "a buyer with only VC wraps the shortfall, approves the total, then buys",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context, errors } = await openNft(
            answers,
            nativeBalance("10")
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            // The fee is on screen before the wallet is asked to sign:
            // 200,000 gas at 1 gwei in the harness.
            await waitForTextMatch(
                modalBody(page),
                /Network fee: about 0\.0002 VC\. .* up to about 0\.0004 VC more/
            );
            await waitForTextMatch(modalBody(page), /WVC, which is VC in token/);
            assert.deepEqual(await stepStates(page), [
                "wrap:current",
                "approve:waiting",
                "buy:waiting",
            ]);
            assert.deepEqual(await sends(page), []);

            await clickFooter(page, wrapLabel);
            await footerReads(page, approveLabel);
            assert.equal(
                await footerButton(page).evaluate(
                    (button) => button === document.activeElement
                ),
                true,
                "the keyboard stays on the button between steps"
            );
            assert.deepEqual(await stepStates(page), [
                "wrap:done",
                "approve:current",
                "buy:waiting",
            ]);

            await clickFooter(page, approveLabel);
            await footerReads(page, /^Buy$/);
            assert.deepEqual(await stepStates(page), [
                "wrap:done",
                "approve:done",
                "buy:current",
            ]);

            await clickFooter(page, /^Buy$/);
            await waitForWalletCalls(page, "eth_sendTransaction", 3);

            const [wrap, approval, purchase, ...rest] = await checkedSends(
                page
            );
            assert.deepEqual(rest, []);
            assert.ok(sameAddress(wrap.to, WVC.address));
            assert.equal(wrap.data, DEPOSIT);
            assert.equal(BigInt(wrap.value), PRICE_RAW.toBigInt());
            assert.equal(Number(wrap.chainId), 207);

            assert.ok(sameAddress(approval.to, WVC.address));
            const [spender, amount] = erc20Iface.decodeFunctionData(
                "approve",
                approval.data
            );
            assert.equal(spender, MARKETPLACE);
            assert.equal(amount.toString(), PRICE_RAW.toString());

            assert.ok(sameAddress(purchase.to, MARKETPLACE));
            assert.ok(purchase.data.startsWith(BUY_TOKEN));
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a buyer one wei short of WVC wraps exactly one wei",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PRICE_RAW.sub(1).toString()),
        };
        const { page, context } = await openNft(answers, nativeBalance("10"));
        try {
            await openBuyModal(page);
            await clickFooter(page, /^Wrap 0\.000000000000000001 VC into WVC$/);
            await footerReads(page, /^Buy$/);
            const sent = await checkedSends(page);
            assert.deepEqual(
                sent.map(({ data, value }) => [data, BigInt(value)]),
                [[DEPOSIT, 1n]]
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "enough WVC means no wrap step, however much VC there is",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture(),
            ...paymentBalance(PRICE_RAW.toString()),
        };
        const { page, context } = await openNft(answers, nativeBalance("1000"));
        try {
            await openBuyModal(page);
            await clickFooter(page, approveLabel);
            await clickFooter(page, /^Buy$/);
            await waitForWalletCalls(page, "eth_sendTransaction", 2);
            const sent = await checkedSends(page);
            assert.equal(sent.length, 2);
            assert.ok(sent.every(({ data }) => data !== DEPOSIT));
        } finally {
            await context.close();
        }
    }
);

// In the harness the wrap uses 200,000 gas and the steps after it 400,000, so
// the first fee here is 200,000 times the gas price and the second is twice it.
const LIVE_LIKE_GAS_PRICE = 36830230149;
const ALL_STEPS_GAS = 600000;
const shownFees = [
    // 0.0073660460298 and 0.0147320920596
    { gasPrice: LIVE_LIKE_GAS_PRICE, wrap: "0.0074", later: "0.015" },
    // 0.0099 has two digits already, and 0.00991 rounds up into the next place.
    { gasPrice: 49.5e9, wrap: "0.0099", later: "0.02" },
    { gasPrice: 49.55e9, wrap: "0.01", later: "0.02" },
    { gasPrice: 0, wrap: "0", later: "0" },
    { gasPrice: 1, wrap: "0.0000000000002", later: "0.0000000000004" },
    { gasPrice: 5000e9, wrap: "1", later: "2" },
    // 1.2345 and 2.469
    { gasPrice: 6172.5e9, wrap: "1.3", later: "2.5" },
    // 123.4 and 246.8: the whole part is never rounded away.
    { gasPrice: 617000e9, wrap: "124", later: "247" },
];

test(
    "network fees are shown to two digits, rounded up",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("1000")
        );
        try {
            for (const { gasPrice, wrap, later } of shownFees) {
                await page.evaluate((price) => {
                    window.__chainState.gasPrice = price;
                }, ethers.utils.hexValue(gasPrice));
                await openBuyModal(page);
                const text = `about ${wrap} VC. The steps after it cost up to about ${later} VC more.`;
                await waitForTextMatch(
                    modalBody(page),
                    new RegExp(`Network fee: ${escapeDots(text)}`)
                );
                await closeDialog(page);
            }
        } finally {
            await context.close();
        }
    }
);

test(
    "only the text of a fee is rounded: the balance is checked against all of it",
    { skip: !hasBuild },
    async () => {
        const gasPrice = ethers.utils.hexValue(LIVE_LIKE_GAS_PRICE);
        const needed = PRICE_RAW.add(
            ethers.BigNumber.from(LIVE_LIKE_GAS_PRICE).mul(ALL_STEPS_GAS)
        );
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            { gasPrice, nativeBalance: ethers.utils.hexValue(needed.sub(1)) }
        );
        try {
            // One base unit short. The exact fee is 0.0220981380894.
            await openBuyModal(page);
            await waitForTextMatch(
                modalBody(page),
                /You also need about 0\.023 VC for the network fees/
            );
            assert.equal(await footerButton(page).isDisabled(), true);
            await closeDialog(page);

            // Exactly enough, though less than the fee as it is written.
            await page.evaluate((left) => {
                window.__chainState.nativeBalance = left;
            }, ethers.utils.hexValue(needed));
            await openBuyModal(page);
            await waitForTextMatch(
                modalBody(page),
                new RegExp(
                    `and ${escapeDots(ethers.utils.formatEther(needed))} VC`
                )
            );
            await clickFooter(page, wrapLabel);
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            const [deposit, ...others] = await checkedSends(page);
            assert.equal(deposit.data, DEPOSIT);
            assert.equal(BigInt(deposit.value), PRICE_RAW.toBigInt());
            assert.deepEqual(others, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "VC that covers the wrap and its fee but not the later steps is not enough",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(answers, nativeBalance("3.1252"));
        try {
            await openBuyModal(page);
            await waitForTextMatch(
                modalBody(page),
                /Insufficient balance\. You also need about 0\.0006 VC/
            );
            assert.equal(await footerButton(page).isDisabled(), true);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wrap declined in the wallet says so and can be tried again",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(answers, nativeBalance("10"));
        try {
            await declineFirstSend(page, METAMASK_DECLINE);
            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(alerts(page), /The wrap was not sent\. You rejected the request in your wallet\.$/);
            assert.deepEqual(await stepStates(page), [
                "wrap:failed",
                "approve:waiting",
                "buy:waiting",
            ]);
            assert.deepEqual(await sends(page), []);

            await clickFooter(page, wrapLabel);
            await footerReads(page, approveLabel);
            assert.equal(await alerts(page).count(), 0);
            assert.equal((await checkedSends(page)).length, 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "an approval declined after the wrap mined never asks for a second wrap",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(answers, nativeBalance("10"));
        try {
            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await footerReads(page, approveLabel);

            await declineFirstSend(page, METAMASK_DECLINE);
            await clickFooter(page, approveLabel);
            await waitForTextMatch(
                alerts(page),
                /The approval was not sent\. You rejected the request in your wallet\. Your wrapped WVC is in your wallet/
            );
            assert.deepEqual(await stepStates(page), [
                "wrap:done",
                "approve:failed",
                "buy:waiting",
            ]);

            await clickFooter(page, approveLabel);
            await footerReads(page, /^Buy$/);
            const sent = await checkedSends(page);
            assert.equal(sent.length, 2);
            assert.equal(sent.filter(({ data }) => data === DEPOSIT).length, 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wrap that fails on chain is reported and leaves the wrap to do",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(answers, {
            ...nativeBalance("10"),
            receipt: chainReceipt({
                blockNumber: RECEIPT_BLOCK,
                status: "0x0",
            }),
        });
        try {
            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(
                alerts(page),
                /The wrap failed on VinuChain/
            );
            await assertExplorerLink(page);
            await footerReads(page, wrapLabel);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wrap whose result cannot be read is checked again, not sent again",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        let mined = false;
        let held = Promise.resolve();
        const { page, context } = await openNft(answers, nativeBalance("10"), () => ({
            eth_getTransactionReceipt: async (body) => {
                await held;
                return mined
                    ? {
                          ...chainReceipt({
                              blockNumber: RECEIPT_BLOCK,
                              to: WVC.address,
                          }),
                          transactionHash: body.params[0],
                      }
                    : null;
            },
        }));
        try {
            await openBuyModal(page);
            // The wallet sends the wrap, then fails to look it up.
            await page.evaluate(() => {
                window.__walletErrors = { eth_getTransactionByHash: true };
            });
            await clickFooter(page, wrapLabel);
            await footerReads(page, /^Check again$/);
            await waitForTextMatch(alerts(page), /couldn't read its\s+result/);
            await assertExplorerLink(page);

            // Held, so the next click can't come before this check has ended:
            // it would land on the step that the check brings up.
            let answer;
            held = new Promise((resolve) => (answer = resolve));
            await footerButton(page).click();
            await footerReads(page, /^Waiting for VinuChain/);
            answer();
            await footerReads(page, /^Check again$/);

            await setChainAnswers(page, paymentBalance(PRICE_RAW.toString()));
            mined = true;
            await clickFooter(page, /^Check again$/);
            await footerReads(page, approveLabel);
            assert.deepEqual(await stepStates(page), [
                "wrap:done",
                "approve:current",
                "buy:waiting",
            ]);
            assert.equal((await checkedSends(page)).length, 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "a balance that changed since the dialog opened stops the wrap",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(answers, nativeBalance("10"));
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            await setChainAnswers(page, paymentBalance(vc("1").toString()));
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(alerts(page), /Your balance changed/);
            await footerReads(page, /^Wrap 2\.125 VC into WVC$/);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wallet that moved to another network sends neither a wrap nor an approval",
    { skip: !hasBuild },
    async () => {
        for (const [balance, label] of [
            ["0", wrapLabel],
            [PRICE_RAW.toString(), approveLabel],
        ]) {
            const answers = { ...buyFixture(), ...paymentBalance(balance) };
            const { page, context } = await openNft(
                answers,
                nativeBalance("10")
            );
            try {
                await openBuyModal(page);
                await footerReads(page, label);
                // A wallet that never announces the change.
                await page.evaluate(() => {
                    const wallet = window.ethereum;
                    const original = wallet.request.bind(wallet);
                    wallet.request = async (args) =>
                        args.method === "eth_chainId" ? "0x1" : original(args);
                });
                await clickFooter(page, label);
                await waitForTextMatch(alerts(page), /another network/);
                assert.deepEqual(await sends(page), []);
            } finally {
                await context.close();
            }
        }
    }
);

for (const [name, method, selector] of [
    ["balance", "eth_call", BALANCE_OF],
    ["allowance", "eth_call", ALLOWANCE],
    ["VC balance", "eth_getBalance", null],
]) {
    test(
        `a failed ${name} read shows an error with a Retry that recovers`,
        { skip: !hasBuild },
        async () => {
            const answers = {
                ...buyFixture(),
                ...paymentBalance(PRICE_RAW.toString()),
            };
            let failing = true;
            const { page, context, errors } = await openNft(
                answers,
                nativeBalance("10"),
                (chainRpc) => ({
                    [method]: async (body) => {
                        if (
                            failing &&
                            (selector === null || isPaymentCall(body, selector))
                        ) {
                            throw new Error("node is down");
                        }
                        return chainRpc[method](body);
                    },
                })
            );
            try {
                await openBuyModal(page);
                await waitForTextMatch(
                    alerts(page),
                    /couldn't read your balance from VinuChain/
                );
                assert.doesNotMatch(
                    await page.locator(".modal-card").textContent(),
                    /Loading\.\.\./
                );
                assert.equal(await footerButton(page).isDisabled(), true);
                assert.deepEqual(errors, []);

                failing = false;
                await alerts(page)
                    .getByRole("button", { name: "Retry" })
                    .click();
                await footerReads(page, approveLabel);
                assert.equal(await alerts(page).count(), 0);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "a wrap fee that cannot be read blocks the wrap until a Retry gets it",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        let failing = true;
        const { page, context } = await openNft(answers, nativeBalance("10"), () => ({
            eth_estimateGas: () => {
                if (failing) throw new Error("node is down");
                return "0x30d40";
            },
        }));
        try {
            await openBuyModal(page);
            await waitForTextMatch(alerts(page), /couldn't get the network fee/);
            assert.equal(await footerButton(page).isDisabled(), true);
            failing = false;
            await alerts(page).getByRole("button", { name: "Retry" }).click();
            await clickFooter(page, wrapLabel);
            await footerReads(page, approveLabel);
        } finally {
            await context.close();
        }
    }
);

test(
    "neither Approve nor Buy is offered while the balance is still loading",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PLENTY),
        };
        let release;
        const held = new Promise((resolve) => (release = resolve));
        const { page, context } = await openNft(answers, {}, (chainRpc) => ({
            eth_call: async (body) => {
                if (isPaymentCall(body, ALLOWANCE)) await held;
                return chainRpc.eth_call(body);
            },
        }));
        try {
            await openBuyModal(page);
            await waitForTextMatch(modalBody(page), /Your balance: Loading/);
            assert.equal(await footerButton(page).textContent(), "Loading...");
            assert.equal(await footerButton(page).isDisabled(), true);
            release();
            await footerReads(page, /^Buy$/);
        } finally {
            release();
            await context.close();
        }
    }
);

/** The item page, with every read of a dialog's fees held back. */
async function openWithHeldFees(
    answers = {
        ...buyFixture({ allowance: PLENTY }),
        ...paymentBalance(PLENTY),
    }
) {
    let held;
    const opened = await openNft(
        answers,
        {},
        (chainRpc) => (held = holdFees(chainRpc.eth_call))
    );
    return { ...opened, held };
}

test(
    "the buy dialog sells only on the fees read since it was last opened",
    { skip: !hasBuild },
    async () => {
        const ownReads = await ownRoyaltyReads(() =>
            openWithHeldFees(buyFixture({ listings: [], balances: {} }))
        );
        const { page, context, errors, held } = await openWithHeldFees();
        try {
            await page.locator("button", { hasText: /^Buy$/ }).waitFor();
            await checkFeesPerOpening(page, held, {
                ownReads,
                breakdown: page.getByTestId("fee-breakdown"),
                openLabel: "Buy",
                waitingLabel: /^Loading\.\.\.$/,
                open: async () => {
                    await openBuyModal(page);
                    await waitForTextMatch(
                        modalBody(page),
                        /Your balance: 1000/
                    );
                },
                ready: () => footerReads(page, /^Buy$/),
                retry: async () => {
                    await footerReads(page, /^Fees unavailable$/);
                    assert.equal(await footerButton(page).isDisabled(), true);
                    await alerts(page)
                        .getByRole("button", { name: "Retry" })
                        .click();
                },
            });
            await clickBuyFooter(page);
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "the buy dialog names every read that failed",
    { skip: !hasBuild },
    async () => {
        const { page, context, held } = await openWithHeldFees();
        try {
            await waitForQuiet(page);
            await failWalletFees(page);
            await moveWallet(page, null, { announce: false });
            await openBuyModal(page);
            await waitForTextMatch(alerts(page), /didn't share an account/);
            await waitUntil(() => held.fees.length === 1, {
                label: "the fee read",
            });
            held.fees[0].fail();
            await waitForTextMatch(
                alerts(page),
                /didn't share an account.*couldn't read the platform fee/s
            );
            assert.equal(await alerts(page).count(), 1);

            await moveWallet(page, TEST_ACCOUNT, { announce: false });
            await alerts(page).getByRole("button", { name: "Retry" }).click();
            await waitUntil(() => held.fees.length === 2, {
                label: "the retry",
            });
            held.fees[1].answer(250);
            await waitUntil(() => held.royalties.length === 1, {
                label: "the royalty read",
            });
            held.royalties[0].answer(1000);
            await footerReads(page, /^Buy$/);
            assert.equal(await alerts(page).count(), 0);
        } finally {
            await context.close();
        }
    }
);

test(
    "the item page reads no allowance or platform fee until the buy dialog opens",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PLENTY),
        };
        const overHttp = [];
        const { page, context } = await openNft(answers, {}, (chainRpc) => ({
            eth_call: async (body) => {
                overHttp.push(body);
                return chainRpc.eth_call(body);
            },
        }));
        const contractReads = async () => [
            ...overHttp,
            ...(await walletCalls(page)).filter((c) => c.method === "eth_call"),
        ];
        const readsOf = async (selector) =>
            (await contractReads()).filter((c) =>
                c.params[0].data.startsWith(selector)
            ).length;
        try {
            // The page reads the account's own holding in the same pass that
            // used to read the allowances.
            const holding = `0x00fdd58e${TEST_ACCOUNT.slice(2)
                .toLowerCase()
                .padStart(64, "0")}`;
            await waitUntil(
                async () =>
                    (await contractReads()).some((c) =>
                        c.params[0].data.toLowerCase().startsWith(holding)
                    ),
                { label: "the page to read the account's holding" }
            );
            // The dialog is mounted with its button.
            await page
                .locator("button", { hasText: /^Buy$/ })
                .first()
                .waitFor();
            await waitForQuiet(page);
            assert.equal(await readsOf(ALLOWANCE), 0);
            assert.equal(await readsOf(PLATFORM_FEE), 0);

            await openBuyModal(page);
            await footerReads(page, /^Buy$/);
            await page.getByTestId("fee-breakdown").waitFor();
            assert.equal(await readsOf(ALLOWANCE), 1);
            assert.equal(await readsOf(PLATFORM_FEE), 1);
        } finally {
            await context.close();
        }
    }
);

function heldPurchase(press, opening) {
    const when = opening ? " during the first wallet read" : "";
    test("held purchase belongs to the original account " + press + when, { skip: !hasBuild }, async () => {
        const next = "0x000000000000000000000000000000000000bEEF";
        // Keep the public reader throughout. Replacing it can unmount the
        // dialog before the second buyer is ready, masking a held press.
        const { page, context, errors } = await openNft({
            ...buyFixture({ allowance: PLENTY, balances: { [SELLER]: 10, [TEST_ACCOUNT]: 0, [next]: 0 } }),
            ...paymentBalance(PLENTY),
            ...chainAnswers([
                { to: "wvc", fn: "balanceOf", args: [next], returns: [vc("99")] },
            ]),
        }, {}, undefined, {}, (page) => page.evaluate(() => {
            window.__walletErrors = { eth_chainId: true, net_version: true };
        }));
        try {
            await waitForWalletCalls(page, "net_version", 1);
            const release = await holdWallet(page, "eth_accounts");
            await openBuyModal(page);
            const action = footerButton(page);
            const original = await modalBody(page).elementHandle();
            await waitUntilHeld(page);
            await action.focus();
            if (opening) {
                await footerReads(page, /^Loading\.\.\.$/);
                assert.equal(await action.isDisabled(), true);
            } else {
                await release();
                await footerReads(page, /^Buy$/);
                await waitUntil(() => action.isEnabled(), { label: "first buyer ready" });
            }
            assert.equal(await action.evaluate((button) => button === document.activeElement),
                true, "the first wallet read preserves focus");
            await action.hover();
            if (press === "Space") await page.keyboard.down("Space");
            else if (press === "mouse") await page.mouse.down();
            else await action.dispatchEvent("pointerdown", { pointerType: "touch" });

            const checks = (await walletCalls(page)).filter((call) => call.method === "net_version");
            await moveWallet(page, next, { announce: true });
            await waitForWalletCalls(page, "net_version", checks.length + 1);
            await waitForTextMatch(modalBody(page), /Your balance: 99\.0 WVC/);
            await footerReads(page, /^Buy$/);
            await waitUntil(() => action.isEnabled(), { label: "second buyer ready" });
            assert.equal(await original.evaluate((node) => node.isConnected), true, "same dialog");
            if (opening) await release();
            // The wallet can answer the purchase checks again before either
            // the original gesture ends or a new one starts.
            await page.evaluate(() => { window.__walletErrors = {}; });
            if (press === "Space") await page.keyboard.up("Space");
            else if (press === "mouse") {
                await action.hover();
                await page.mouse.up();
            } else {
                // A browser can pick a tap's target as the finger lifts, so
                // the click goes to whichever button is there by then.
                await action.dispatchEvent("click", { detail: 1 });
            }
            await waitForWalletCalls(page, "eth_sendTransaction", 1, { timeout: 1000 })
                .catch((error) => { if (error.name !== "TimeoutError") throw error; });
            assert.deepEqual((await sends(page)).map((tx) =>
                sameAddress(tx.params[0].from, next) ? "second account" : "other account"
            ), [], "release after switching sent a purchase");
            assert.equal(await action.evaluate((button) => button === document.activeElement),
                true, "the second buyer's action keeps the focus");
            if (press === "Space") await action.press("Space");
            else await action.click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            const fresh = await sends(page);
            assert.equal(fresh.length, 1);
            assert.equal(sameAddress(fresh[0].params[0].from, next), true);
            assert.equal(fresh[0].params[0].data.slice(0, 10), BUY_TOKEN);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });
}

for (const press of ["Space", "mouse", "touch"]) {
    heldPurchase(press, false);
}
heldPurchase("Space", true);

for (const start of ["beside Buy, after a press was dragged off", "on something that covered Buy"]) test("a tap cannot land on Buy if it began " + start, { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openNft(
        { ...buyFixture({ allowance: PLENTY }), ...paymentBalance(PLENTY) },
        {}, undefined, { hasTouch: true }
    );
    try {
        await openBuyModal(page);
        await footerReads(page, /^Buy$/);
        const action = footerButton(page);
        await waitUntil(() => action.isEnabled(), { label: "ready to buy" });
        const covered = start.endsWith("covered Buy");
        if (!covered) {
            await action.hover();
            await page.mouse.down();
            await page.mouse.move(1, 1);
            await page.mouse.up();
        }
        const cdp = await context.newCDPSession(page);
        const touch = (type, touchPoints) =>
            cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
        const box = await action.boundingBox();
        const finger = { x: box.x + (covered ? box.width / 2 : box.width + 40), y: box.y + box.height / 2 };
        // Like a toast at the bottom of a phone.
        if (covered) await page.evaluate(() => {
            window.cover = document.body.appendChild(document.createElement("div"));
            window.cover.style.cssText = "position:fixed;inset:0;z-index:99999";
        });
        await touch("touchStart", [finger]);
        await action.evaluate((button, covered) => {
            if (covered) window.cover.remove();
            // The dialog moves under the finger, as when a balance arrives.
            else button.style.transform = "translateX(60px)";
        }, covered);
        const moved = await action.boundingBox();
        assert.ok(moved.x < finger.x && finger.x < moved.x + moved.width, "the button is under the finger");
        await touch("touchEnd", []);
        await waitForWalletCalls(page, "eth_sendTransaction", 1, { timeout: 1000 })
            .catch((error) => { if (error.name !== "TimeoutError") throw error; });
        assert.deepEqual(await sends(page), []);
        await action.tap();
        await waitForWalletCalls(page, "eth_sendTransaction", 1);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a near miss or a screen reader's counted click still buys", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openNft(
        { ...buyFixture({ allowance: PLENTY }), ...paymentBalance(PLENTY) }
    );
    try {
        await openBuyModal(page);
        await footerReads(page, /^Buy$/);
        const action = footerButton(page);
        await waitUntil(() => action.isEnabled(), { label: "ready to buy" });
        // Safari may give the click to a button just beside the touch. The same
        // events follow when a press ends without a click and a screen reader
        // then sends one that has a count.
        await modalBody(page).dispatchEvent("pointerdown", { pointerType: "touch" });
        await action.dispatchEvent("click", { detail: 1 });
        await waitForWalletCalls(page, "eth_sendTransaction", 1);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

// What a browser sends for a key, for cases Chromium's own keyboard can't show.
const sendKeys = (button, steps, init = { key: " ", code: "Space" }) =>
    button.evaluate((element, [names, options]) => {
        for (const name of names) {
            if (name === "blur") {
                element.blur();
                element.focus();
            } else {
                element.dispatchEvent(
                    name === "click"
                        ? new MouseEvent(name, { bubbles: true, cancelable: true })
                        : new KeyboardEvent(name, { bubbles: true, cancelable: true, ...options })
                );
            }
        }
    }, [steps, init]);
const NO_BREAK_SPACE = { key: "\u00a0", code: "Space" };

// Each is a press that begins at the old price: how it starts, and how it ends.
const SENT_PRESSES = {
    "Space again at once": [["keydown", "keyup", "keydown"], ["keyup", "click"]],
    "Space through a window switch": [["keydown", "blur"], ["keyup", "click"]],
    "Space that types a no-break space": [["keydown"], ["keyup", "click"], NO_BREAK_SPACE],
    "Space whose release is lost": [["keydown"], []],
};

test("a Space pressed again at once still buys", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openNft(
        { ...buyFixture({ allowance: PLENTY }), ...paymentBalance(PLENTY) }
    );
    try {
        await openBuyModal(page);
        await footerReads(page, /^Buy$/);
        const action = footerButton(page);
        await waitUntil(() => action.isEnabled(), { label: "ready to buy" });
        // The second press begins before the first one is forgotten.
        await sendKeys(action, ["keydown", "keyup", "keydown"]);
        await page.waitForTimeout(50);
        await sendKeys(action, ["keyup", "click"]);
        await waitForWalletCalls(page, "eth_sendTransaction", 1);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

for (const press of ["Space with Shift tapped", "Control+Space", ...Object.keys(SENT_PRESSES)]) test("a Buy press at an old price does not count for the new one " + press, { skip: !hasBuild }, async () => {
    const at = (price) => buyFixture({
        listings: [{ paymentToken: "wvc", price, seller: SELLER, amount: 4 }],
        balances: { [SELLER]: 10, [TEST_ACCOUNT]: 3 },
        allowance: PLENTY,
    });
    const { page, context, errors } = await openNft({ ...at(PRICE), ...paymentBalance(PLENTY) });
    try {
        // A mined Burn refreshes the listings behind the open dialog.
        const release = await holdWallet(page, "eth_getTransactionReceipt");
        await openModal(page, /^Burn$/);
        await modalBody(page).locator('[name="amount"]').fill("1");
        await footerButton(page).click();
        await waitUntilHeld(page);

        await openBuyModal(page);
        await footerReads(page, /^Buy$/);
        const action = footerButton(page);
        await waitUntil(() => action.isEnabled(), { label: "ready at the first price" });
        await action.focus();
        const [begin, end, key] = SENT_PRESSES[press] ?? [];
        if (begin) await sendKeys(action, begin, key);
        else {
            if (press === "Control+Space") await page.keyboard.down("Control");
            await page.keyboard.down("Space");
            if (press === "Space with Shift tapped") {
                await page.keyboard.press("Shift");
                // Space is still held long after that other key is up.
                await page.waitForTimeout(1200);
            }
        }
        await setChainAnswers(page, at("4.5"));
        await release();
        await waitForTextMatch(modalBody(page), /4\.5 WVC/);
        await footerReads(page, /^Buy$/);
        await waitUntil(() => action.isEnabled(), { label: "ready at the second price" });
        if (end) await sendKeys(action, end, key);
        else await page.keyboard.up("Space");
        if (press === "Control+Space") await page.keyboard.up("Control");
        await waitForWalletCalls(page, "eth_sendTransaction", 2, { timeout: 1000 })
            .catch((error) => { if (error.name !== "TimeoutError") throw error; });
        assert.equal((await sends(page)).length, 1, "only the Burn was sent");

        // Enter too must act at once, whatever a lost release left behind.
        await action.press(press === "Space whose release is lost" ? "Enter" : "Space");
        await waitForWalletCalls(page, "eth_sendTransaction", 2);
        const { data } = (await sends(page))[1].params[0];
        assert.equal(data, marketplaceIface.encodeFunctionData("buyToken", [NFT, 1, 0, 1, vc("4.5")]));
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test(
    "after an account switch the page and the dialog show the new account",
    { skip: !hasBuild },
    async () => {
        const next = "0x000000000000000000000000000000000000bEEF";
        const { page, context } = await openNft({
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PLENTY),
            ...chainAnswers([
                {
                    to: "wvc",
                    fn: "balanceOf",
                    args: [next],
                    returns: [vc("1")],
                },
            ]),
        });
        try {
            await openBuyModal(page);
            await footerReads(page, /^Buy$/);
            // A new price, so the listings on screen are known to be re-read.
            await setChainAnswers(
                page,
                buyFixture({
                    allowance: PLENTY,
                    listings: [
                        {
                            paymentToken: "wvc",
                            price: "4.5",
                            seller: SELLER,
                            amount: 4,
                        },
                    ],
                })
            );
            await moveWallet(page, next, { announce: true });
            await waitForTextMatch(page.locator("body"), /4\.5 WVC/);
            // Reading them again closes the dialog, unless the answer comes
            // before React has drawn the page without them.
            if ((await modalBody(page).count()) === 0) await openBuyModal(page);
            await waitForTextMatch(modalBody(page), /Your balance: 1\.0 WVC/);
            assert.equal(await footerButton(page).isDisabled(), true);
        } finally {
            await context.close();
        }
    }
);

test(
    "a read overtaken by reopening the dialog does not replace the newer one",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(vc("1").toString()),
        };
        let release;
        const held = new Promise((resolve) => (release = resolve));
        let reads = 0;
        let answered = false;
        const { page, context } = await openNft(answers, {}, (chainRpc) => ({
            eth_call: async (body) => {
                const answer = await chainRpc.eth_call(body);
                if (isPaymentCall(body, BALANCE_OF) && ++reads === 1) {
                    await held;
                    answered = true;
                }
                return answer;
            },
        }));
        try {
            await openBuyModal(page);
            await waitUntil(() => reads === 1, { label: "the first read" });
            await page.getByRole("button", { name: "Close" }).click();
            await setChainAnswers(page, paymentBalance(vc("7").toString()));
            await openBuyModal(page);
            await waitForTextMatch(modalBody(page), /Your balance: 7\.0 WVC/);

            release();
            await waitUntil(() => answered, { label: "the late answer" });
            await page.waitForTimeout(500);
            assert.match(
                await modalBody(page).textContent(),
                /Your balance: 7\.0 WVC/
            );
        } finally {
            release();
            await context.close();
        }
    }
);

test(
    "a wrap still pending when the page reloads is not sent a second time",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(answers, {
            ...nativeBalance("10"),
            receipt: null,
        });
        try {
            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await footerReads(page, /^Waiting for VinuChain/);
            // The reload clears the mock's memory of the first wrap, so carry
            // over what a real wallet would still know.
            const { sent, nonce } = await page.evaluate(
                () => window.__chainState
            );
            await page.reload({ waitUntil: "domcontentloaded" });
            await page.evaluate(
                (kept) => Object.assign(window.__chainState, kept),
                { sent, nonce }
            );
            await connectWallet(page);

            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(alerts(page), /still waiting on VinuChain/);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "on a phone the toasts leave every step's button reachable",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(
            answers,
            nativeBalance("10"),
            undefined,
            {
                viewport: { width: 375, height: 812 },
                isMobile: true,
                hasTouch: true,
            }
        );
        try {
            await openBuyModal(page);
            // Playwright's click fails if anything covers the button.
            await clickFooter(page, wrapLabel);
            await clickFooter(page, approveLabel);
            await clickFooter(page, /^Buy$/);
            await waitForWalletCalls(page, "eth_sendTransaction", 3);
            await checkedSends(page);
        } finally {
            await context.close();
        }
    }
);

/**
 * Hold the wallet's first read that starts with `selector` until __release;
 * __answered is set once the page has had time to act on the answer.
 */
const holdFirstRead = (page, selector, { fails = false } = {}) =>
    page.evaluate(
        ([selector, fails]) => {
            const wallet = window.ethereum;
            const original = wallet.request.bind(wallet);
            const released = new Promise((r) => (window.__release = r));
            wallet.request = async (args) => {
                const answer = await original(args);
                const data = args.params?.[0]?.data ?? "";
                if (window.__held || !data.startsWith(selector)) return answer;
                window.__held = true;
                await released;
                setTimeout(() => (window.__answered = true), 500);
                if (!fails) return answer;
                throw Object.assign(new Error("Internal JSON-RPC error."), {
                    code: -32603,
                });
            };
        },
        [selector, fails]
    );

const buyButton = (page) =>
    page.locator("button", { hasText: /^Buy$/ }).first();

test(
    "Retry on the item page reads the listings and the owned amount again",
    { skip: !hasBuild },
    async () => {
        const state = (price, amount) =>
            buyFixture({
                listings: [
                    { paymentToken: "wvc", price, seller: SELLER, amount: 4 },
                ],
                balances: { [SELLER]: 10, [TEST_ACCOUNT]: amount },
            });
        // The harness serves no media, so the page offers its Retry.
        const { page, context } = await openNft({
            ...state(PRICE, 3),
            ...paymentBalance("0"),
        });
        const owned = (amount) =>
            page.getByText(`Owned: ${amount}`, { exact: true });
        try {
            await buyButton(page).waitFor();
            await owned(3).waitFor();
            // New answers, so what was on screen before can't pass for them.
            await setChainAnswers(page, state("4.5", 5));
            await page.getByRole("button", { name: "Retry" }).first().click();
            await owned(5).waitFor();
            await waitForTextMatch(page.locator("body"), /4\.5 WVC/);
            await openBuyModal(page);
        } finally {
            await context.close();
        }
    }
);

test(
    "a first connect whose wallet names its network late keeps Buy, List and the owned amount",
    { skip: !hasBuild },
    async () => {
        const state = (price, amount) =>
            buyFixture({
                listings: [
                    { paymentToken: "wvc", price, seller: SELLER, amount: 4 },
                ],
                balances: { [SELLER]: 10, [TEST_ACCOUNT]: amount },
                approvals: { [SELLER]: true, [TEST_ACCOUNT]: true },
            });
        let lastRead = 0;
        const { page, context } = await openNft(
            { ...state(PRICE, 3), ...paymentBalance("0") },
            {},
            (chainRpc) => ({
                eth_call: (body) => {
                    lastRead = Date.now();
                    return chainRpc.eth_call(body);
                },
            }),
            {},
            // The page moves its reads to the wallet only once it knows the
            // wallet's network, so this holds that move back.
            (page) =>
                page.evaluate(() => {
                    const wallet = window.ethereum;
                    const original = wallet.request.bind(wallet);
                    const released = new Promise(
                        (r) => (window.__nameNetwork = r)
                    );
                    wallet.request = async (args) => {
                        if (args.method === "eth_chainId") await released;
                        return original(args);
                    };
                })
        );
        const owned = (amount) =>
            page.getByText(`Owned: ${amount}`, { exact: true });
        const listButton = page.locator("button", { hasText: /^List$/ });
        try {
            await buyButton(page).waitFor();
            await owned(3).waitFor();
            await listButton.first().waitFor();
            // Every read through the public RPC has to be over: one that is
            // still out could refill the page after the move.
            await waitUntil(() => Date.now() - lastRead > 2000);

            // New answers, so what was on screen before can't pass for them.
            await setChainAnswers(page, state("4.5", 5));
            await page.evaluate(() => window.__nameNetwork());
            await owned(5).waitFor();
            await waitForTextMatch(page.locator("body"), /4\.5 WVC/);
            await listButton.first().waitFor();
            await openBuyModal(page);
        } finally {
            await context.close();
        }
    }
);

test(
    "a late listings answer from before an account switch is dropped",
    { skip: !hasBuild },
    async () => {
        const next = "0x000000000000000000000000000000000000bEEF";
        const { page, context } = await openNft({
            ...buyFixture(),
            ...paymentBalance("0"),
        });
        try {
            const rowSelector = ethers.utils.id("listings(address,uint256,uint256)").slice(0, 10);
            const sellerBalance = "0x00fdd58e" + SELLER.slice(2).toLowerCase().padStart(64, "0");
            // The public reader can show the price before the wallet takes over.
            await page.waitForFunction((selectors) => selectors.every((selector) =>
                window.__walletCalls.some((call) => call.method === "eth_call" &&
                    call.params[0].data.startsWith(selector))
            ), [rowSelector, sellerBalance]);
            await waitUntil(() => buyButton(page).isEnabled(), { label: "wallet listing and balance" });
            const listings = page.getByRole("region", { name: "Listings" });
            await waitForTextMatch(listings, /3\.125 WVC/);

            // Capture the old row before switching. During a switch the old
            // reader can be replaced before it gets past the listing count.
            await holdFirstRead(page, rowSelector);
            await page.getByRole("button", { name: "Retry", exact: true }).first().click();
            await page.waitForFunction(() => window.__held);

            await setChainAnswers(page, buyFixture({
                listings: [
                    { paymentToken: "wvc", price: "4.5", seller: SELLER, amount: 4 },
                ],
                balances: { [SELLER]: 10, [next]: 2 },
                approvals: { [SELLER]: true, [next]: false },
            }));
            await moveWallet(page, next, { announce: true });
            await page.getByText("Not listed: 2", { exact: true }).waitFor();
            await waitForTextMatch(listings, /4\.5 WVC/);
            await page.evaluate(() => window.__release());
            await page.waitForFunction(() => window.__answered);
            const after = await listings.textContent();
            assert.match(after, /4\.5 WVC/);
            assert.doesNotMatch(after, /3\.125 WVC/);
        } finally {
            await context.close();
        }
    }
);

test(
    "a node behind the wrap never makes this or another listing's dialog wrap again",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture({
                listings: [PRICE, "4.5"].map((price) => ({
                    paymentToken: "wvc",
                    price,
                    seller: SELLER,
                    amount: 4,
                })),
            }),
            ...paymentBalance("0"),
        };
        let behind = true;
        const { page, context } = await openNft(
            answers,
            {
                ...nativeBalance("10"),
                receipt: chainReceipt({
                    blockNumber: ethers.utils.hexValue(Number(BLOCK) + 5),
                }),
            },
            (chainRpc) => ({
                eth_blockNumber: () =>
                    ethers.utils.hexValue(Number(BLOCK) + (behind ? 0 : 5)),
                eth_call: async (body) => {
                    if (behind && isPaymentCall(body, BALANCE_OF)) {
                        return ethers.constants.HashZero;
                    }
                    return chainRpc.eth_call(body);
                },
            })
        );
        try {
            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await toastReads(page, /mined/i);
            await page.waitForTimeout(1500);
            assert.equal(
                await footerButton(page).textContent(),
                "Checking your balance..."
            );

            await closeDialog(page);
            await page
                .locator("button", { hasText: /^Buy$/ })
                .nth(1)
                .click();
            await waitForTextMatch(modalBody(page), /Price: 4\.5/);
            await page.waitForTimeout(1500);
            assert.equal(await footerButton(page).textContent(), "Loading...");

            behind = false;
            await footerReads(page, /^Wrap 1\.375 VC into WVC$/);
            assert.equal((await checkedSends(page)).length, 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wrap with an unknown result survives closing the dialog and a page Retry",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        const { page, context } = await openNft(answers, {
            ...nativeBalance("10"),
            receipt: null,
        });
        try {
            await openBuyModal(page);
            await page.evaluate(() => {
                window.__walletErrors = { eth_getTransactionByHash: true };
            });
            await clickFooter(page, wrapLabel);
            await footerReads(page, /^Check again$/);

            await closeDialog(page);
            await openBuyModal(page);
            await footerReads(page, /^Check again$/);

            await closeDialog(page);
            // It remounts every listing's dialog.
            await page.getByRole("button", { name: "Retry" }).first().click();
            await openBuyModal(page);
            await footerReads(page, /^Check again$/);
            await waitForTextMatch(alerts(page), /Your wallet sent "Wrap 3\.125 VC/);
            assert.equal((await checkedSends(page)).length, 1);
        } finally {
            await context.close();
        }
    }
);

for (const found of [true, false]) {
    test(
        `a sent wrap that never mines offers Check again (${
            found ? "in" : "missing from"
        } the node's pool)`,
        { skip: !hasBuild },
        async () => {
            const answers = { ...buyFixture(), ...paymentBalance("0") };
            const { page, context } = await openNft(answers, {
                ...nativeBalance("10"),
                receipt: null,
            });
            try {
                await page.evaluate((found) => {
                    // The dialog's 90 seconds, without waiting for them.
                    const later = window.setTimeout;
                    window.setTimeout = (run, ms, ...args) =>
                        later(run, ms === 90000 ? 2000 : ms, ...args);
                    const wallet = window.ethereum;
                    const original = wallet.request.bind(wallet);
                    window.__lost = !found;
                    wallet.request = async (args) =>
                        window.__lost &&
                        args.method === "eth_getTransactionByHash"
                            ? null
                            : original(args);
                }, found);
                await openBuyModal(page);
                await clickFooter(page, wrapLabel);
                await footerReads(page, /^Waiting for VinuChain/);
                await assertExplorerLink(page);
                await footerReads(page, /^Check again$/);
                await assertExplorerLink(page);

                // It is still watched, so it finishes without a click.
                await page.evaluate(() => {
                    window.__lost = false;
                });
                await mineEverything(
                    page,
                    chainReceipt({ blockNumber: RECEIPT_BLOCK })
                );
                await footerReads(page, approveLabel);
                assert.equal((await checkedSends(page)).length, 1);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "a wallet that quietly moved to another account sends nothing",
    { skip: !hasBuild },
    async () => {
        const next = "0x000000000000000000000000000000000000bEEF";
        for (const [balance, label, message] of [
            ["0", wrapLabel, /wrap was not sent\. Your wallet is on another account\. Switch back/],
            [
                PRICE_RAW.toString(),
                approveLabel,
                /approval was not sent\. Your wallet is on another account\. Switch back/,
            ],
            [
                PLENTY,
                /^Buy$/,
                /Could not check the listing before buying: Your wallet is on another account, so nothing was sent/,
            ],
        ]) {
            const buying = balance === PLENTY;
            const answers = {
                ...buyFixture({ allowance: buying ? PLENTY : "0" }),
                ...paymentBalance(balance),
                ...chainAnswers([
                    {
                        to: "wvc",
                        fn: "balanceOf",
                        args: [next],
                        returns: ["0"],
                    },
                ]),
            };
            const { page, context } = await openNft(
                answers,
                nativeBalance("10")
            );
            try {
                await openBuyModal(page);
                await footerReads(page, label);
                await moveWallet(page, next, { announce: false });
                await clickFooter(page, label);
                // The dialog closes on the last step, so the page says it.
                if (buying) await waitForTextMatch(page.locator("body"), message);
                else await waitForTextMatch(alerts(page), message);
                assert.deepEqual(await sends(page), []);
            } finally {
                await context.close();
            }
        }
    }
);

test(
    "a step that ends after the dialog closed reads nothing until it reopens",
    { skip: !hasBuild },
    async () => {
        const answers = { ...buyFixture(), ...paymentBalance("0") };
        let allowanceReads = 0;
        const { page, context } = await openNft(
            answers,
            { ...nativeBalance("10"), receipt: null },
            (chainRpc) => ({
                eth_call: async (body) => {
                    if (isPaymentCall(body, ALLOWANCE)) allowanceReads++;
                    return chainRpc.eth_call(body);
                },
            })
        );
        try {
            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await footerReads(page, /^Waiting for VinuChain/);
            await closeDialog(page);
            const before = allowanceReads;
            await mineEverything(
                page,
                chainReceipt({ blockNumber: RECEIPT_BLOCK })
            );
            await toastReads(page, /mined/i);
            await page.waitForTimeout(500);
            assert.equal(allowanceReads, before);

            await openBuyModal(page);
            await footerReads(page, approveLabel);
        } finally {
            await context.close();
        }
    }
);

test(
    "a locked wallet is named as the problem, and Retry keeps the keyboard in place",
    { skip: !hasBuild },
    async () => {
        const answers = {
            ...buyFixture({ allowance: PLENTY }),
            ...paymentBalance(PLENTY),
        };
        const { page, context } = await openNft(answers);
        try {
            await moveWallet(page, null, { announce: false });
            await openBuyModal(page);
            await waitForTextMatch(alerts(page), /wallet didn't share an account/);
            await moveWallet(page, TEST_ACCOUNT, { announce: false });
            await alerts(page).getByRole("button", { name: "Retry" }).click();
            await footerReads(page, /^Buy$/);
            assert.equal(
                await footerButton(page).evaluate(
                    (button) => button === document.activeElement
                ),
                true
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "a late balance from before a Retry does not replace the newer one",
    { skip: !hasBuild },
    async () => {
        const holding = (amount) =>
            buyFixture({ balances: { [SELLER]: 10, [TEST_ACCOUNT]: amount } });
        const { page, context } = await openNft({
            ...holding(3),
            ...paymentBalance("0"),
        });
        const owned = (amount) =>
            page.getByText(`Owned: ${amount}`, { exact: true });
        const retry = page.getByRole("button", { name: "Retry" }).first();
        try {
            await owned(3).waitFor();
            await holdFirstRead(
                page,
                `0x00fdd58e${TEST_ACCOUNT.slice(2).toLowerCase().padStart(64, "0")}`
            );
            await retry.click();
            await page.waitForFunction(() => window.__held);

            await setChainAnswers(page, holding(5));
            await retry.click();
            await owned(5).waitFor();
            await page.evaluate(() => window.__release());
            await page.waitForFunction(() => window.__answered);
            assert.equal(await owned(5).count(), 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "a late balance from before a purchase does not replace the newer one",
    { skip: !hasBuild },
    async () => {
        const holding = (amount) =>
            buyFixture({
                allowance: PLENTY,
                balances: { [SELLER]: 10, [TEST_ACCOUNT]: amount },
            });
        const { page, context } = await openNft({
            ...holding(1),
            ...paymentBalance(PLENTY),
        });
        const owned = (amount) =>
            page.getByText(`Owned: ${amount}`, { exact: true });
        const buy = async (sent) => {
            await openBuyModal(page);
            await clickBuyFooter(page);
            await waitForWalletCalls(page, "eth_sendTransaction", sent);
        };
        try {
            await owned(1).waitFor();
            await holdFirstRead(
                page,
                `0x00fdd58e${TEST_ACCOUNT.slice(2).toLowerCase().padStart(64, "0")}`
            );
            // Unlike a Retry, a purchase reads again without clearing the page.
            await buy(1);
            await page.waitForFunction(() => window.__held);

            await setChainAnswers(page, holding(3));
            await buy(2);
            await owned(3).waitFor();
            await page.evaluate(() => window.__release());
            await page.waitForFunction(() => window.__answered);
            assert.equal(await owned(3).count(), 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wrap from elsewhere that mines during the click is not sent again",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10")
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            // It mines while the wallet counts the account's transactions.
            await page.evaluate((answers) => {
                const wallet = window.ethereum;
                const original = wallet.request.bind(wallet);
                wallet.request = async (args) => {
                    if (args.method === "eth_getTransactionCount") {
                        Object.assign(window.__chainState.answers, answers);
                    }
                    return original(args);
                };
            }, paymentBalance(PRICE_RAW.toString()));
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(alerts(page), /Your balance changed/);
            await footerReads(page, approveLabel);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a public node behind the wallet's never makes a buyer wrap twice",
    { skip: !hasBuild },
    async () => {
        let behind = true;
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10"),
            (chainRpc) => ({
                eth_blockNumber: () =>
                    ethers.utils.hexValue(Number(BLOCK) + (behind ? 0 : 1)),
                eth_call: async (body) =>
                    behind && isPaymentCall(body, BALANCE_OF)
                        ? ethers.constants.HashZero
                        : chainRpc.eth_call(body),
            })
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            // A wrap this page knows nothing about has mined at the wallet's node.
            await setChainAnswers(page, paymentBalance(PRICE_RAW.toString()));
            await page.evaluate((block) => {
                window.__chainState.blockNumber = block;
            }, ethers.utils.hexValue(Number(BLOCK) + 1));
            await clickFooter(page, wrapLabel);
            await page.waitForTimeout(1500);
            assert.equal(
                await footerButton(page).textContent(),
                "Checking your balance..."
            );

            behind = false;
            await waitForTextMatch(alerts(page), /Your balance changed/);
            await footerReads(page, approveLabel);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "VC spent since the dialog opened stops a wrap it no longer leaves fees for",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10")
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            await page.evaluate((left) => {
                window.__chainState.nativeBalance = left;
            }, nativeBalance("3.1251").nativeBalance);
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(modalBody(page), /Your balance changed/);
            await waitForTextMatch(modalBody(page), /You also need about/);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wallet that never answers a check frees the dialog, and is not asked to send",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10")
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            await hurry(page, 20000, 1000);
            await hangWallet(page, "eth_getTransactionCount");
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(
                alerts(page),
                /The wrap was not sent\. Your wallet or VinuChain didn't answer/
            );
            await footerReads(page, wrapLabel);
            assert.equal(await footerButton(page).isEnabled(), true);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wallet that shows no request to sign leaves the buyer a way out",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10")
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            await hurry(page, 60000, 1000);
            await hangWallet(page, "eth_sendTransaction");
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(
                alerts(page),
                /wallet hasn't answered yet\. If it shows no\s+request, reload this page/
            );
            await footerReads(page, /^Confirm in your wallet/);
        } finally {
            await context.close();
        }
    }
);

test(
    "a result that becomes readable reaches the open dialog without a click",
    { skip: !hasBuild },
    async () => {
        let mined = false;
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10"),
            () => ({
                eth_getTransactionReceipt: (body) =>
                    mined
                        ? {
                              ...chainReceipt({
                                  blockNumber: RECEIPT_BLOCK,
                                  to: WVC.address,
                              }),
                              transactionHash: body.params[0],
                          }
                        : null,
            })
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            await hurry(page, 10000, 500);
            await page.evaluate(() => {
                window.__walletErrors = { eth_getTransactionByHash: true };
            });
            await clickFooter(page, wrapLabel);
            await footerReads(page, /^Check again$/);
            await waitForTextMatch(alerts(page), /no\s+longer shows it/);

            await setChainAnswers(page, paymentBalance(PRICE_RAW.toString()));
            mined = true;
            await footerReads(page, approveLabel);
            assert.equal(await alerts(page).count(), 0);
            assert.equal((await checkedSends(page)).length, 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "a failure that came while the dialog was closed is gone when it reopens",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            { ...nativeBalance("10"), receipt: null }
        );
        try {
            await openBuyModal(page);
            await clickFooter(page, wrapLabel);
            await footerReads(page, /^Waiting for VinuChain/);
            await closeDialog(page);
            await mineEverything(
                page,
                chainReceipt({ blockNumber: RECEIPT_BLOCK, status: "0x0" })
            );
            await toastReads(page, /revert|failed/i);

            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            await page.waitForTimeout(500);
            assert.equal(await alerts(page).count(), 0);
            assert.deepEqual(await stepStates(page), [
                "wrap:current",
                "approve:waiting",
                "buy:waiting",
            ]);
        } finally {
            await context.close();
        }
    }
);

for (const [step, method, during] of [
    ["wrap", "eth_getTransactionCount", "its checks"],
    ["wrap", "eth_estimateGas", "its gas estimate"],
    ["approval", "eth_estimateGas", "its gas estimate"],
]) {
    test(
        `closing the dialog during ${during} calls the ${step} off`,
        { skip: !hasBuild },
        async () => {
            const [balance, label, next] =
                step === "wrap"
                    ? ["0", wrapLabel, approveLabel]
                    : [PLENTY, approveLabel, /^Buy$/];
            const { page, context } = await openNft(
                { ...buyFixture(), ...paymentBalance(balance) },
                nativeBalance("10")
            );
            try {
                await openBuyModal(page);
                await footerReads(page, label);
                const release = await holdWallet(page, method);
                await clickFooter(page, label);
                await waitUntilHeld(page);
                await closeDialog(page);

                // The step is off at once, not only when the wallet answers.
                await openBuyModal(page);
                await footerReads(page, label);
                await release();
                await page.waitForTimeout(1000);
                assert.deepEqual(await sends(page), []);
                assert.equal(await alerts(page).count(), 0);
                // A toast starts only once the checks are done.
                if (during === "its checks") {
                    assert.equal(
                        await page.locator(".Toastify__toast").count(),
                        0
                    );
                } else {
                    await toastReads(page, /called off before your\s+wallet was asked, so nothing/);
                }

                await clickFooter(page, label);
                await footerReads(page, next);
                assert.equal((await checkedSends(page)).length, 1);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "a wrap called off by closing reads nothing for the closed dialog",
    { skip: !hasBuild },
    async () => {
        let allowanceReads = 0;
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10"),
            (chainRpc) => ({
                eth_call: async (body) => {
                    if (isPaymentCall(body, ALLOWANCE)) allowanceReads++;
                    return chainRpc.eth_call(body);
                },
            })
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            const release = await holdWallet(page, "eth_getTransactionCount");
            await clickFooter(page, wrapLabel);
            await waitUntilHeld(page);
            await closeDialog(page);

            const before = allowanceReads;
            await release();
            await page.waitForTimeout(1000);
            assert.equal(allowanceReads, before);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a wrap called off by closing is never signed over another listing",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            {
                ...buyFixture({
                    listings: [PRICE, "4.5"].map((price) => ({
                        paymentToken: "wvc",
                        price,
                        seller: SELLER,
                        amount: 4,
                    })),
                }),
                ...paymentBalance("0"),
            },
            nativeBalance("10")
        );
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            const release = await holdWallet(page, "eth_getTransactionCount");
            await clickFooter(page, wrapLabel);
            await waitUntilHeld(page);
            await closeDialog(page);
            await page
                .locator("button", { hasText: /^Buy$/ })
                .nth(1)
                .click();
            const other = /^Wrap 4\.5 VC into WVC$/;
            await footerReads(page, other);
            await release();
            await page.waitForTimeout(1000);
            assert.deepEqual(await sends(page), []);

            await clickFooter(page, other);
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            const [deposit] = await checkedSends(page);
            assert.equal(BigInt(deposit.value), vc("4.5").toBigInt());
        } finally {
            await context.close();
        }
    }
);

test(
    "two clicks in one go start a step once",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            nativeBalance("10")
        );
        try {
            await openBuyModal(page);
            for (const [label, next] of [
                [wrapLabel, approveLabel],
                [approveLabel, /^Buy$/],
            ]) {
                await footerReads(page, label);
                await waitUntil(() => footerButton(page).isEnabled());
                await doubleClickFooter(footerButton(page));
                await footerReads(page, next);
            }
            await page.waitForTimeout(500);
            assert.equal((await checkedSends(page)).length, 2);
        } finally {
            await context.close();
        }
    }
);

test(
    "a balance read that never answers ends in the same error and Retry",
    { skip: !hasBuild },
    async () => {
        let hanging = true;
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance(PRICE_RAW.toString()) },
            nativeBalance("10"),
            (chainRpc) => ({
                eth_call: (body) =>
                    hanging && isPaymentCall(body, BALANCE_OF)
                        ? new Promise(() => {})
                        : chainRpc.eth_call(body),
            })
        );
        try {
            await hurry(page, 20000, 1000);
            await openBuyModal(page);
            await waitForTextMatch(alerts(page), /couldn't read your balance/);
            hanging = false;
            await alerts(page).getByRole("button", { name: "Retry" }).click();
            await footerReads(page, approveLabel);
        } finally {
            await context.close();
        }
    }
);

test(
    "the amount can't change during a step, and changing it clears the last failure",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(
            { ...buyFixture(), ...paymentBalance("0") },
            { ...nativeBalance("10"), receipt: null }
        );
        const amount = page.locator('.modal-card-body input[name="amount"]');
        try {
            await openBuyModal(page);
            await footerReads(page, wrapLabel);
            await declineFirstSend(page, METAMASK_DECLINE);
            await clickFooter(page, wrapLabel);
            await waitForTextMatch(alerts(page), /You rejected the request/);
            assert.equal(await amount.isEditable(), true);

            await amount.fill("2");
            await footerReads(page, /^Wrap 6\.25 VC into WVC$/);
            assert.equal(await alerts(page).count(), 0);

            await clickFooter(page, /^Wrap 6\.25 VC into WVC$/);
            await footerReads(page, /^Waiting for VinuChain/);
            assert.equal(await amount.isEditable(), false);
        } finally {
            await context.close();
        }
    }
);

for (const [name, selector] of [
    [
        "listings",
        ethers.utils.id("listingCount(address,uint256)").slice(0, 10),
    ],
    [
        "balance",
        `0x00fdd58e${TEST_ACCOUNT.slice(2).toLowerCase().padStart(64, "0")}`,
    ],
]) {
    test(
        `a late failure of an older ${name} read shows no error`,
        { skip: !hasBuild },
        async () => {
            const holding = (amount) =>
                buyFixture({
                    balances: { [SELLER]: 10, [TEST_ACCOUNT]: amount },
                });
            const { page, context } = await openNft({
                ...holding(3),
                ...paymentBalance("0"),
            });
            const owned = (amount) =>
                page.getByText(`Owned: ${amount}`, { exact: true });
            const retry = page.getByRole("button", { name: "Retry" }).first();
            try {
                await owned(3).waitFor();
                await holdFirstRead(page, selector, { fails: true });
                await retry.click();
                await page.waitForFunction(() => window.__held);

                await setChainAnswers(page, holding(5));
                await retry.click();
                await owned(5).waitFor();
                await buyButton(page).waitFor();
                await page.evaluate(() => window.__release());
                await page.waitForFunction(() => window.__answered);
                assert.equal(
                    await page.locator(".standard-error-body").count(),
                    0
                );
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "a balance from before a Retry stays out even when the newer read fails",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft({
            ...buyFixture({
                listings: [
                    {
                        paymentToken: "wvc",
                        price: PRICE,
                        seller: SELLER,
                        amount: 4,
                    },
                ],
                balances: { [SELLER]: 2, [TEST_ACCOUNT]: 0 },
            }),
            ...paymentBalance("0"),
        });
        const tag = page.getByText(/^Partially fulfillable/);
        const retry = page.getByRole("button", { name: "Retry" }).first();
        const sellerBalance = `0x00fdd58e${SELLER.slice(2)
            .toLowerCase()
            .padStart(64, "0")}`;
        const listingCount = ethers.utils
            .id("listingCount(address,uint256)")
            .slice(0, 10);
        try {
            await tag.waitFor();
            // The first read of the seller's balance is held. After the second
            // Retry the listings are too, so no newer balance read starts.
            await holdFirstRead(page, sellerBalance);
            await retry.click();
            await page.waitForFunction(() => window.__held);
            await page.evaluate((selector) => {
                const wallet = window.ethereum;
                const original = wallet.request.bind(wallet);
                const released = new Promise((r) => (window.__list = r));
                wallet.request = async (args) => {
                    const data = args.params?.[0]?.data ?? "";
                    if (data.startsWith(selector)) {
                        window.__listing = true;
                        await released;
                    }
                    if (window.__fail && data.startsWith(window.__fail)) {
                        throw Object.assign(new Error("Internal error"), {
                            code: -32603,
                        });
                    }
                    return original(args);
                };
            }, listingCount);
            await retry.click();
            await page.waitForFunction(() => window.__listing);
            await page.evaluate(() => window.__release());
            await page.waitForFunction(() => window.__answered);

            await page.evaluate((selector) => {
                window.__fail = selector;
                window.__list();
            }, sellerBalance);
            await buyButton(page).waitFor();
            const region = page.getByRole("region", { name: "Listings" });
            await waitForTextMatch(region, /A seller balance could not be read/);
            await region.getByRole("button", { name: /Check again.*listings/i }).waitFor();
            assert.equal(await tag.count(), 0);
        } finally {
            await context.close();
        }
    }
);

test("a seller balance retry stays mounted until its read finishes", { skip: !hasBuild }, async () => {
    const answers = buyFixture({
        listings: [{ paymentToken: "wvc", price: PRICE, seller: SELLER, amount: 4 }],
        balances: { [SELLER]: 2, [TEST_ACCOUNT]: 5 },
    });
    const dataFor = (account, amount) => Object.keys(chainAnswers([{
        to: "text", fn: "balanceOf", args: [account, 1], returns: [amount],
    }]))[0].split(":")[1];
    const sellerBalance = dataFor(SELLER, 2);
    const ownerBalance = dataFor(TEST_ACCOUNT, 5);
    const count = ethers.utils.id("listingCount(address,uint256)").slice(0, 10);
    const row = ethers.utils.id("listings(address,uint256,uint256)").slice(0, 10);
    const { page, context, errors } = await openNft(
        { ...answers, ...paymentBalance("0") }, {}, undefined, undefined,
        async (page) => page.evaluate(({ sellerBalance, ownerBalance, count, row }) => {
            const wallet = window.ethereum;
            const original = wallet.request.bind(wallet);
            let sellerReads = 0;
            const completed = new Set();
            window.__sellerRetryGate = new Promise((resolve) => {
                window.__releaseSellerRetry = resolve;
            });
            wallet.request = async (args) => {
                const result = await original(args);
                const data = args.params?.[0]?.data ?? "";
                if (args.method === "eth_call" && data === sellerBalance) {
                    sellerReads += 1;
                    if (sellerReads === 1) {
                        throw Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 });
                    }
                    if (sellerReads === 2) {
                        window.__sellerRetryStarted = true;
                        await window.__sellerRetryGate;
                        window.__sellerRetryReturned = true;
                    }
                }
                if (window.__sellerRetryTestArmed && args.method === "eth_call") {
                    if (data === ownerBalance) completed.add("owner");
                    if (data.startsWith(count)) completed.add("count");
                    if (data.startsWith(row)) completed.add("row");
                    window.__ordinaryRetryReadsReturned = completed.size === 3;
                }
                return result;
            };
        }, { sellerBalance, ownerBalance, count, row })
    );
    const region = page.getByRole("region", { name: "Listings" });
    const retry = region.getByRole("button", { name: "Check again for listings and balance" });
    const tag = page.getByText(/^Partially fulfillable/);
    try {
        await waitForTextMatch(region, /A seller balance could not be read/);
        await retry.waitFor();
        assert.equal(await tag.count(), 0);
        await page.evaluate(() => {
            window.__sellerRetryTestArmed = true;
        });
        await retry.focus();
        await retry.click();
        await page.waitForFunction(() => window.__sellerRetryStarted === true);
        await page.waitForFunction(() => window.__ordinaryRetryReadsReturned === true);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await retry.count(), 1, "retry stays mounted");
        assert.equal(await retry.getAttribute("aria-disabled"), "true");
        assert.equal(await retry.evaluate((button) => button === document.activeElement), true);
        assert.match(await region.innerText(), /Loading listings/);
        assert.equal(await tag.count(), 0);

        await page.evaluate(() => window.__releaseSellerRetry());
        await page.waitForFunction(() => window.__sellerRetryReturned === true);
        await tag.waitFor();
        assert.match(await tag.innerText(), /2 available/);
        await retry.waitFor({ state: "detached" });
        assert.equal(await region.evaluate((node) => node === document.activeElement), true);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("an open Buy dialog distinguishes missing seller balances from zero", { skip: !hasBuild }, async () => {
    const balance = (amount) => buyFixture({
        balances: { [SELLER]: amount, [TEST_ACCOUNT]: 0 }, allowance: PLENTY,
    });
    const [key] = Object.keys(chainAnswers([
        { to: "text", fn: "balanceOf", args: [SELLER, 1], returns: [2] },
    ]));
    const sellerData = key.split(":")[1];
    let answer;
    let held = false;
    let release;
    // Use the same public reader throughout, so there is one seller read
    // per refresh and the original dialog stays open.
    const { page, context, errors } = await openNft({
        ...balance(2), ...paymentBalance(PLENTY),
    }, {}, (rpc) => ({
        eth_call: (body) => {
            if (answer && body.params[0].data === sellerData) {
                held = true;
                return answer;
            }
            return rpc.eth_call(body);
        },
    }), {}, (page) => page.evaluate(() => {
        window.__walletErrors = { eth_chainId: true, net_version: true };
    }));
    const refresh = () => moveWallet(page, TEST_ACCOUNT, { announce: true });
    const modal = modalBody(page);
    const action = footerButton(page);
    const feedback = async () => ({
        disabled: await action.isDisabled(),
        zero: /Seller's balance: 0/.test(await modal.innerText()),
        warning: await alerts(page).filter({ hasText: /Cannot buy more tokens/ }).count(),
    });
    try {
        await waitForWalletCalls(page, "net_version", 1);
        await openBuyModal(page);
        const original = await modal.elementHandle();
        await waitForTextMatch(modal, /Seller's balance: 2/);
        await waitUntil(() => action.isEnabled(), { label: "buyer ready" });
        answer = new Promise((done) => { release = done; });
        await refresh();
        await waitUntil(() => held, { label: "seller balance held" });
        await footerReads(page, /^Buy$/);
        const pending = await feedback();
        await action.evaluate((button) => button.click());
        release("0x");
        await waitForTextMatch(page.getByRole("region", { name: "Listings" }), /A seller balance could not be read/);
        const failed = await feedback();
        answer = balance(0)[key];
        await refresh();
        await page.getByText("Unfulfillable", { exact: true }).waitFor();
        await waitForTextMatch(modal, /Seller's balance: 0/);
        const zero = await feedback();
        answer = balance(2)[key];
        await refresh();
        await waitForTextMatch(modal, /Seller's balance: 2/);
        await waitUntil(() => action.isEnabled(), { label: "seller balance recovered" });
        assert.equal(await original.evaluate((node) => node.isConnected), true, "same dialog");
        const unknown = { disabled: true, zero: false, warning: 0 };
        assert.deepEqual({ pending, failed, zero }, {
            pending: unknown, failed: unknown, zero: { disabled: true, zero: true, warning: 1 },
        });
        assert.deepEqual(await sends(page), []);
        assert.deepEqual(errors, []);
    } finally {
        release?.("0x");
        await context.close();
    }
});

// A wallet change reads the creator twice: through the old provider, then the
// new one. `older` and `newer` say how each ends; the older one ends last.
async function overlapCreatorReads(page, older, newer) {
    const authorOf = ethers.utils.id("authorOf(uint256)").slice(0, 10);
    // Buy can show while the page still reads through the public RPC.
    await page.waitForFunction(
        (selector) =>
            window.__walletCalls.some(({ params }) =>
                params?.[0]?.data?.startsWith(selector)
            ),
        authorOf
    );
    await setChainAnswers(
        page,
        buyFixture({
            listings: [
                { paymentToken: "wvc", price: "4.5", seller: SELLER, amount: 4 },
            ],
        })
    );
    await page.evaluate(
        ([selector, account, ends]) => {
            const wallet = window.ethereum;
            const original = wallet.request.bind(wallet);
            const released = new Promise((r) => (window.__release = r));
            window.__creatorReads = [];
            let markOlderSent;
            const olderSent = new Promise((r) => (markOlderSent = r));
            const request = async (args, read) => {
                // Keep the old reader in place until its creator read is out.
                if (read === 1 && args.method === "eth_chainId") {
                    await olderSent;
                }
                const data = args.params?.[0]?.data ?? "";
                if (!data.startsWith(selector) || window.__creatorReads[read]) {
                    return original(args);
                }
                window.__creatorReads[read] = "sent";
                if (read === 0) {
                    markOlderSent();
                    await released;
                }
                try {
                    if (ends[read] === "succeeds") return await original(args);
                    throw Object.assign(new Error("Internal JSON-RPC error."), {
                        code: -32603,
                    });
                } finally {
                    // Counted from the answer itself, so the page has it and
                    // has had time to act on it.
                    setTimeout(
                        () => (window.__creatorReads[read] = "ended"),
                        500
                    );
                }
            };
            // Both providers use the same wallet. Ethers binds sendAsync at
            // construction, so only the provider made by accountsChanged uses
            // it. The existing provider calls wallet.request on each read.
            delete wallet.request;
            wallet.sendAsync = (args, done) =>
                request(args, 1).then((result) => done(null, { result }), done);
            try {
                for (const handler of wallet._events.accountsChanged) {
                    handler([account]);
                }
            } finally {
                delete wallet.sendAsync;
                wallet.request = (args) => request(args, 0);
            }
        },
        [authorOf, TEST_ACCOUNT, [older, newer]]
    );
    await page.waitForFunction(() => window.__creatorReads[1] === "ended");
    assert.equal(
        await page.evaluate(() => window.__creatorReads[0]),
        "sent",
        "the older read must still be out"
    );
}
const endOlderCreatorRead = async (page) => {
    await page.evaluate(() => window.__release());
    await page.waitForFunction(() => window.__creatorReads[0] === "ended");
};

test(
    "a late failure of an older creator read does not withhold the listing",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft({
            ...buyFixture(),
            ...paymentBalance("0"),
        });
        const body = page.locator("body");
        try {
            await buyButton(page).waitFor();
            await overlapCreatorReads(page, "fails", "succeeds");
            await waitForTextMatch(body, /4\.5 WVC/);
            await endOlderCreatorRead(page);
            assert.match(await body.textContent(), /4\.5 WVC/);
            assert.doesNotMatch(
                await body.textContent(),
                /creator could not be read/
            );
            assert.equal(await page.locator(".standard-error-body").count(), 0);
            await openBuyModal(page);
        } finally {
            await context.close();
        }
    }
);

test(
    "a late success of an older creator read does not show what the newest could not check",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft({
            ...buyFixture(),
            ...paymentBalance("0"),
        });
        const body = page.locator("body");
        try {
            await buyButton(page).waitFor();
            await overlapCreatorReads(page, "succeeds", "fails");
            // The page says this only once it has read the listings, so it can't
            // pass for a page that is still loading. The reason may be missing:
            // no media is served here, and that message can replace it.
            const withheld = async () => {
                await waitForTextMatch(body, /No listings\./);
                assert.equal(await buyButton(page).count(), 0);
            };
            await withheld();
            await endOlderCreatorRead(page);
            await withheld();

            await page.getByRole("button", { name: "Retry" }).first().click();
            await waitForTextMatch(body, /4\.5 WVC/);
            await openBuyModal(page);
        } finally {
            await context.close();
        }
    }
);

test(
    "a reset withholds the listing until the creator is read again",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft({
            ...buyFixture(),
            ...paymentBalance("0"),
        });
        const body = page.locator("body");
        try {
            await buyButton(page).waitFor();
            await page.evaluate((selector) => {
                const wallet = window.ethereum;
                const original = wallet.request.bind(wallet);
                const released = new Promise((r) => (window.__release = r));
                wallet.request = async (args) => {
                    const data = args.params?.[0]?.data ?? "";
                    if (data.startsWith(selector)) {
                        window.__held = true;
                        await released;
                    }
                    return original(args);
                };
            }, ethers.utils.id("authorOf(uint256)").slice(0, 10));
            await page.getByRole("button", { name: "Retry" }).first().click();
            await page.waitForFunction(() => window.__held);
            await waitForTextMatch(body, /No listings\./);
            assert.equal(await buyButton(page).count(), 0);

            await page.evaluate(() => window.__release());
            await openBuyModal(page);
        } finally {
            await context.close();
        }
    }
);
