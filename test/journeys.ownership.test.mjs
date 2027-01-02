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
    waitUntil,
    waitForTextMatch,
    waitForWalletCalls,
    sends,
    walletCalls,
    chainAnswers,
    bodyText,
    footerButton,
    openModal,
    BLOCK,
    RECEIPT_BLOCK,
    chainMisses,
    chainReceipt,
    answerCall,
    answerLogs,
    rawLog,
    nftPageAnswers,
    hurry,
    appConfig as config,
    TEST_ACCOUNT,
} from "./helpers/browserHarness.mjs";

const NFT = config.contractAddresses.v1.text;
const nftIface = new ethers.utils.Interface([
    "function setApprovalForAll(address,bool)",
    "function safeTransferFrom(address,address,uint256,uint256,bytes)",
    "function burn(address,uint256,uint256)",
]);

const RECIPIENT = ethers.utils.getAddress(
    "0x000000000000000000000000000000000000f00d"
);

// Five owned, three of them tied up in the account's own listing, so
// userAvailableAmount() is 2 and the two figures on screen must differ.
const ownerFixture = () =>
    nftPageAnswers({
        listings: [
            {
                paymentToken: "usdt",
                price: "1.5",
                seller: TEST_ACCOUNT,
                amount: 3,
            },
        ],
        balances: { [TEST_ACCOUNT]: 5 },
        approvals: { [TEST_ACCOUNT]: true },
    });

useBrowser();

async function openNft(answers = ownerFixture(), chain = {}) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await installMockWallet(page, {
        chain: {
            answers,
            blockNumber: BLOCK,
            receipt: chainReceipt({ blockNumber: RECEIPT_BLOCK }),
            ...chain,
        },
    });
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: BLOCK,
            eth_call: (body) => answerCall(answers, body),
        },
    });
    await page.goto(`${origin}/nft/?type=text&id=1`, {
        waitUntil: "domcontentloaded",
    });
    await connectWallet(page);
    return { page, context, errors };
}

const modalBody = (page) => page.locator(".modal-card-body");

test(
    "the owner block separates what is owned from what is free to move",
    { skip: !hasBuild },
    async () => {
        const { page, context, errors } = await openNft();
        try {
            // The two figures are read from the chain after the wallet
            // connects, so the later of them is what says the block is done.
            await waitUntil(
                async () => /Not listed: 2/.test(await bodyText(page)),
                { label: "the owner block" }
            );
            assert.match(await bodyText(page), /Owned: 5/);
            assert.deepEqual(await chainMisses(page), []);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "both modals say what cannot be undone",
    { skip: !hasBuild },
    async () => {
        // Scoped to the body: "Burn" is in the header, so a page-wide match
        // would let a loose regex pass on the title alone.
        const { page, context } = await openNft();
        try {
            await openModal(page, /^Burn$/);
            assert.match(
                await modalBody(page).textContent(),
                /permanently|cannot be recovered/i
            );
            // The card covers the background, so close it the way the
            // handler is actually wired rather than through a real click.
            await page.locator(".modal-background").dispatchEvent("click");

            await openModal(page, /^Gift$/);
            assert.match(await modalBody(page).textContent(), /final/i);
        } finally {
            await context.close();
        }
    }
);

test(
    "moving more than is free warns that listings become unfulfillable",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft();
        try {
            await openModal(page, /^Gift$/);
            const amount = modalBody(page).locator('input[name="amount"]');

            // Bounded on purpose: a quantity inside the free balance renders
            // nothing at all, so there is no arrival to wait for and polling
            // for the absent warning would pass before the form re-rendered.
            await amount.fill("2");
            await page.waitForTimeout(300);
            assert.equal(
                await page.locator(".notification.is-warning").count(),
                0,
                "the two free tokens carry no warning"
            );

            await amount.fill("3");
            const warning = page.locator(".notification.is-warning");
            await warning.waitFor({ state: "visible" });
            assert.match(
                await warning.textContent(),
                /tied to existing listings/i
            );

            await amount.fill("6");
            const danger = page.locator(".notification.is-danger");
            await waitForTextMatch(
                danger,
                /Cannot gift more tokens than you own \(5\)/
            );
            assert.equal(await footerButton(page).isDisabled(), true);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a gift submits safeTransferFrom for exactly the typed quantity",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft();
        try {
            await openModal(page, /^Gift$/);
            await modalBody(page).locator('input[name="amount"]').fill("2");
            await modalBody(page).locator('input[name="to"]').fill(RECIPIENT);
            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);

            const [tx] = (await sends(page))[0].params;
            assert.equal(ethers.utils.getAddress(tx.to), NFT);
            const decoded = nftIface.decodeFunctionData(
                "safeTransferFrom",
                tx.data
            );
            assert.equal(decoded[0], TEST_ACCOUNT, "from the owner");
            assert.equal(decoded[1], RECIPIENT);
            assert.equal(decoded[2].toNumber(), 1);
            assert.equal(decoded[3].toNumber(), 2);
            assert.equal(decoded[4], "0x");
            const toast = page.locator(".Toastify__toast").first();
            await waitForTextMatch(toast, /mined/i);
        } finally {
            await context.close();
        }
    }
);

test(
    "a burn destroys exactly the typed quantity from the owner's balance",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft();
        try {
            await openModal(page, /^Burn$/);
            await modalBody(page).locator('input[name="amount"]').fill("1");
            await footerButton(page).click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);

            const [tx] = (await sends(page))[0].params;
            assert.equal(ethers.utils.getAddress(tx.to), NFT);
            const decoded = nftIface.decodeFunctionData(
                "burn",
                tx.data
            );
            assert.equal(decoded[0], TEST_ACCOUNT);
            assert.equal(decoded[1].toNumber(), 1);
            assert.equal(decoded[2].toNumber(), 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "a recipient that is neither an address nor an ENS name cannot be gifted",
    { skip: !hasBuild },
    async () => {
        const { page, context, errors } = await openNft();
        try {
            await openModal(page, /^Gift$/);
            const to = modalBody(page).locator('input[name="to"]');

            await to.fill("0x123");
            const help = page.locator("p.help.is-danger");
            await waitForTextMatch(help, /valid Ethereum name or address/);
            assert.equal(await footerButton(page).isDisabled(), true);

            // A blank recipient is the same mistake, and used to be accepted
            // and then dereferenced as `to.includes(".eth")` on undefined.
            // Clearing the field restores the form default, so isDirty goes
            // false and the button is live again — the submit itself has to
            // refuse.
            await to.fill("");
            // The message is already on screen from "0x123", so it is the
            // button coming back to life that says the empty field has been
            // revalidated.
            await waitUntil(async () => !(await footerButton(page).isDisabled()), {
                label: "the submit button to go live on the restored default",
            });
            assert.match(
                await help.textContent(),
                /valid Ethereum name or address/
            );
            await footerButton(page).click();
            // Bounded on purpose: a submit that refuses renders nothing and
            // navigates nowhere, so there is no arrival that proves the
            // handler ran and declined.
            await page.waitForTimeout(1000);

            assert.deepEqual(await sends(page), []);
            assert.deepEqual(errors, [], "no recipient may crash the handler");
        } finally {
            await context.close();
        }
    }
);

test(
    "an ENS name that cannot be resolved is reported as such",
    { skip: !hasBuild },
    async () => {
        // The ENS provider is off-origin, so routeOffline aborts it: the same
        // outcome as a name nobody registered.
        const { page, context } = await openNft();
        try {
            await openModal(page, /^Gift$/);
            await modalBody(page).locator('input[name="to"]').fill("nobody.eth");
            await footerButton(page).click();
            const error = page.locator(".standard-error-body");
            await waitForTextMatch(error, /Could not resolve ENS name/);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

// Use decimal strings for uint256 fixtures from 2^53 up.
const LARGE = (2n ** 53n + 1n).toString();
const OWNED = (2n ** 60n).toString();
const LISTED = (2n ** 60n - 2n).toString();
const STRANGER = ethers.utils.getAddress(
    "0x00000000000000000000000000000000000d1ea5"
);

const marketIface = new ethers.utils.Interface([
    "function listToken(address,uint256,address,uint256,uint256)",
    "function editListing(address,uint256,uint256,uint256,int256,int256)",
    "function buyToken(address,uint256,uint256,uint256,uint256) payable",
]);
const limit = "9007199254740991";
const unitPrice = ethers.utils.parseUnits("1", config.tokens.wvc.decimals);

test(
    "dialog warnings and totals use the validated quantity",
    { skip: !hasBuild },
    async (t) => {
        const listing = (seller, amount, price = "1") => ({
            paymentToken: "wvc",
            price,
            seller,
            amount,
        });
        for (const action of ["Gift", "Burn", "List", "Edit", "Buy"]) {
            // Editing releases the selected listing's unit, leaving two free.
            const editing = action === "Edit";
            const answers = {
                ...nftPageAnswers({
                    totalSupply: String(BigInt(OWNED) * 2n),
                    listings: [
                        ...(editing ? [listing(TEST_ACCOUNT, 1)] : []),
                        listing(TEST_ACCOUNT, LISTED, "2"),
                        listing(STRANGER, OWNED),
                    ],
                    balances: { [TEST_ACCOUNT]: OWNED, [STRANGER]: OWNED },
                    approvals: { [TEST_ACCOUNT]: true, [STRANGER]: true },
                    allowance: ethers.constants.MaxUint256,
                }),
                ...chainAnswers([
                    {
                        to: "wvc",
                        fn: "balanceOf",
                        returns: [unitPrice.mul(10)],
                    },
                ]),
            };
            const { page, context, errors } = await openNft(answers);
            try {
                await openModal(page, new RegExp(`^${action}$`));
                const modal = modalBody(page);
                if (action === "Gift") {
                    await modal.locator('[name="to"]').fill(RECIPIENT);
                }
                if (editing) {
                    await waitForTextMatch(modal, /Current listing: 1 for/);
                    await modal.getByLabel("Edit Amount").check();
                }
                if (action === "List") {
                    await modal.locator("select").selectOption("wvc");
                    await modal.locator('[name="price"]').fill("1");
                }
                const amount = modal.locator('[name="amount"]');
                for (const spelling of ["3.0"]) {
                    await t.test(`${action} ${spelling}`, async () => {
                        await amount.fill("1");
                        await modal
                            .locator(".is-warning")
                            .waitFor({ state: "hidden" });
                        await amount.fill(spelling);
                        assert.equal(await amount.inputValue(), spelling);
                        await waitForTextMatch(
                            modal,
                            action === "Buy"
                                ? /Total: 3\.0 WVC/
                                : /will use 1 token/,
                            { timeout: 3000 }
                        );
                        if (action === "List") {
                            await waitForTextMatch(
                                modal,
                                /Buyer pays: 3\.0 WVC/
                            );
                        }
                        assert.doesNotMatch(
                            await modal.innerText(),
                            /Cannot (buy|list)/
                        );
                    });
                }
                for (const input of [
                    "",
                    "3e",
                    "1.5",
                    // An exponent is refused, not read as the number.
                    "3e0",
                    "3.0000000000000001",
                    "0.99999999999999999",
                    "0",
                    String(2n ** 61n + 1n),
                ]) {
                    await t.test(
                        `${action} invalid quantity "${input}"`,
                        async () => {
                            await amount.fill("");
                            if (input === "3e") {
                                await amount.pressSequentially(input);
                                assert.equal(await amount.inputValue(), "");
                            } else if (input) {
                                await amount.fill(input);
                            }
                            await waitUntil(
                                () => footerButton(page).isDisabled(),
                                {
                                    label: "disabled submit for invalid quantity",
                                    timeout: 2000,
                                }
                            );
                            if (input === "1.5") {
                                await waitForTextMatch(
                                    modal,
                                    /must be an integer/
                                );
                            }
                            assert.doesNotMatch(
                                await modal.innerText(),
                                /NaN|will use|Cannot (gift|burn|buy|list)|(?:Total|Buyer pays):\s*\d|If it sells/
                            );
                        }
                    );
                }
                assert.equal(
                    (await walletCalls(page)).some(
                        (c) => c.method === "eth_estimateGas"
                    ),
                    false
                );
                assert.deepEqual(await sends(page), []);
                assert.deepEqual(errors, []);
            } finally {
                await context.close();
            }
        }
    }
);

test(
    "editing releases only the selected listing before clamping availability",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openNft(twoListings().answers);
        try {
            await openModal(page, /^List$/);
            const modal = modalBody(page);
            await waitForTextMatch(
                modal,
                /Available \(not listed\) balance: 0/
            );
            await page.locator(".modal-background").dispatchEvent("click");
            await openModal(page, /^Edit$/);
            assert.match(
                await modal.innerText(),
                /Available \(not listed\) balance: 1/
            );
            await modal.getByLabel("Edit Amount").check();
            await modal.locator('[name="amount"]').fill("2");
            await waitForTextMatch(modal, /will use 1 token tied/);
        } finally {
            await context.close();
        }
    }
);

function twoListings() {
    const answers = nftPageAnswers({
        listings: ["1", "2"].map((price) => ({
            seller: TEST_ACCOUNT,
            paymentToken: "wvc",
            price,
            amount: 4,
        })),
        balances: { [TEST_ACCOUNT]: 5 },
        approvals: { [TEST_ACCOUNT]: true },
    });
    const [second, unsupported] = Object.entries(
        chainAnswers([
            {
                to: "marketplace",
                fn: "listings",
                args: [NFT, 1, 1],
                returns: [STRANGER, unitPrice, TEST_ACCOUNT, 4],
            },
        ])
    )[0];
    return { answers, second, unsupported };
}

test(
    "a listing with an unknown payment token still reserves the owner's units",
    { skip: !hasBuild },
    async () => {
        const { answers, second, unsupported } = twoListings();
        const { page, context, errors } = await openNft({
            ...answers,
            [second]: unsupported,
        });
        try {
            await page
                .getByRole("button", { name: "Edit", exact: true })
                .first()
                .waitFor();
            await waitUntil(
                async () => /Not listed: \d/.test(await bodyText(page)),
                {
                    label: "availability after reading both listings",
                }
            );
            assert.match(await bodyText(page), /Not listed: 0/);
            assert.equal(
                await page
                    .getByRole("button", { name: "Edit", exact: true })
                    .count(),
                1
            );
            await openModal(page, /^List$/);
            assert.match(
                await modalBody(page).innerText(),
                /Available \(not listed\) balance: 0/
            );
            await page.locator(".modal-background").dispatchEvent("click");
            await openModal(page, /^Edit$/);
            assert.match(
                await modalBody(page).innerText(),
                /Available \(not listed\) balance: 1/
            );
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "the first listings read uses the skeleton without a retry status line",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        const answers = ownerFixture();
        const count = ethers.utils.id("listingCount(address,uint256)").slice(0, 10);
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        let reading = false;
        try {
            await routeOffline(page, origin, {
                rpc: {
                    eth_call: async (body) => {
                        if (body.params[0].data.startsWith(count)) {
                            reading = true;
                            await held;
                        }
                        return answerCall(answers, body);
                    },
                },
            });
            await page.goto(origin + "/nft/?type=text&id=1", {
                waitUntil: "domcontentloaded",
            });
            await waitUntil(() => reading, { label: "first listing count" });
            const region = page.getByRole("region", { name: "Listings" });
            await region.locator(".react-loading-skeleton").first().waitFor();
            assert.doesNotMatch(await region.innerText(), /loading listings/i);
            release();
            await region.getByText("Connect wallet to buy").waitFor();
        } finally {
            release();
            await context.close();
        }
    }
);

async function retryByKeyboard(page, scope, key, answer) {
    await walletRead(page, key);
    // Hold the retry until we have checked the loading state.
    await page.evaluate(
        ({ key, answer }) => {
            window.__chainState.answers[key] = answer;
            const wallet = window.ethereum;
            const request = wallet.request.bind(wallet);
            const ready = new Promise(
                (resolve) => (window.__finishListing = resolve)
            );
            wallet.request = async (args) => {
                if (args.params?.[0]?.data === key.split(":")[1]) {
                    window.__readingListing = true;
                    await ready;
                }
                return request(args);
            };
        },
        { key, answer }
    );
    const retry = scope.getByRole("button", { name: "Check again" });
    await retry.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__readingListing);
    return retry.evaluateAll(([button]) => ({
        focused: !!button && button === document.activeElement,
        disabled: button?.getAttribute("aria-disabled") === "true",
        outsideStatus: !!button && !button.closest('[role="status"]'),
    }));
}

async function assertRetryFocus(page, held, destination) {
    const restored = await page.evaluate(
        (selector) => document.activeElement.matches(selector),
        destination
    );
    assert.deepEqual(
        { ...held, restored },
        { focused: true, disabled: true, outsideStatus: true, restored: true },
        "retry focus during and after the read"
    );
}

test(
    "the listings retry keeps keyboard focus on the item page",
    { skip: !hasBuild },
    async () => {
        const { answers, second } = twoListings();
        const { page, context } = await openNft({ ...answers, [second]: "0x" });
        try {
            await waitUntil(async () => /Owned: 5/.test(await bodyText(page)), {
                label: "connected owner",
            });
            const held = await retryByKeyboard(page, listingsRegion(page), second, answers[second]);
            await page.evaluate(() => window.__finishListing());
            await waitUntil(async () => /Not listed: 0/.test(await bodyText(page)), {
                label: "updated availability",
            });
            await assertRetryFocus(page, held, '[role="region"][aria-label="Listings"]');
        } finally {
            await context.close();
        }
    }
);

for (const action of [
    "List",
    "Gift",
    "Burn",
    "Edit",
    "List after a failed count",
]) {
    test(
        action + " waits for complete listings and recovers in the open dialog",
        { skip: !hasBuild },
        async () => {
            const { answers, second } = twoListings();
            const count = Object.keys(
                chainAnswers([
                    {
                        to: "marketplace",
                        fn: "listingCount",
                        args: [NFT, 1],
                        returns: [2],
                    },
                ])
            )[0];
            const key = action.includes("count") ? count : second;
            const { page, context, errors } = await openNft({
                ...answers,
                [key]: "0x",
            });
            try {
                const name = action.split(" ")[0];
                await openModal(page, new RegExp("^" + name + "$"));
                const modal = modalBody(page);
                const submit = footerButton(page);
                if (name === "Gift")
                    await modal.locator('[name="to"]').fill(RECIPIENT);
                if (name === "List") {
                    await modal.locator("select").selectOption("wvc");
                    await modal.locator('[name="price"]').fill("1");
                    await waitForTextMatch(submit, /^List$/);
                }
                if (name === "Edit") {
                    await modal.getByLabel("Edit Price").check();
                    await modal.locator('[name="price"]').fill("2");
                } else {
                    await modal.locator('[name="amount"]').fill("2");
                }
                await waitForTextMatch(modal, /listings could not be read/i, {
                    timeout: 3000,
                });
                const blocked =
                    name === "Edit" ? modal.getByLabel("Edit Amount") : submit;
                assert.equal(await blocked.isDisabled(), true, "blocked during a failed read");
                assert.doesNotMatch(
                    await bodyText(page),
                    /Not listed:\s*\d|Available \(not listed\) balance:/
                );
                if (name === "Edit") {
                    await waitUntil(async () => !(await submit.isDisabled()), {
                        label: "price edit",
                    });
                } else {
                    await submit.dispatchEvent("click");
                    assert.equal(await modal.isVisible(), true);
                }
                const heldFocus = await retryByKeyboard(page, modal, key, answers[key]);
                assert.match(await modal.innerText(), /loading listings/i);
                assert.equal(await blocked.isDisabled(), true);
                await page.evaluate(() => window.__finishListing());
                await waitForTextMatch(
                    modal,
                    name === "Edit"
                        ? /Available \(not listed\) balance: 1/
                        : /Available \(not listed\) balance: 0/
                );
                await assertRetryFocus(page, heldFocus, '[role="dialog"]');
                assert.equal(await blocked.isDisabled(), false);
                const field = name === "Edit" ? "price" : "amount";
                assert.equal(await modal.locator('[name="' + field + '"]').inputValue(), "2");
                if (name === "Gift") assert.equal(await modal.locator('[name="to"]').inputValue(), RECIPIENT);
                if (name === "List") assert.equal(await modal.locator('[name="price"]').inputValue(), "1");
                assert.match(await bodyText(page), /Not listed: 0/);
                assert.deepEqual(await sends(page), []);
                assert.deepEqual(errors, []);
            } finally {
                await context.close();
            }
        }
    );
}

for (const [inactive, invalid] of [
    ["amount", "6"],
    ["amount", "1.5"],
    ["price", "-1"],
]) {
    test(
        `unticking an invalid ${inactive} (${invalid}) clears it and leaves the other edit usable`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openNft(ownerFixture(), {
                estimateGasError: "Stop at calldata",
            });
            try {
                await openModal(page, /^Edit$/);
                const modal = modalBody(page);
                const priceOnly = inactive === "amount";
                await modal.getByLabel("Edit Amount").check();
                await modal.getByLabel("Edit Price").check();
                await modal
                    .locator('[name="amount"]')
                    .fill(priceOnly ? invalid : "2");
                await modal
                    .locator('[name="price"]')
                    .fill(priceOnly ? "2" : invalid);
                await modal
                    .locator(
                        invalid === "6"
                            ? ".notification.is-danger"
                            : ".help.is-danger"
                    )
                    .waitFor();
                assert.equal(await footerButton(page).isDisabled(), true);
                const toggle = modal.getByLabel(
                    priceOnly ? "Edit Amount" : "Edit Price"
                );
                await toggle.uncheck();
                await toggle.check();
                assert.equal(
                    await modal.locator(`[name="${inactive}"]`).inputValue(),
                    "",
                    "re-ticked field is empty"
                );
                assert.equal(
                    await modal
                        .locator(".help.is-danger, .notification.is-danger")
                        .count(),
                    0
                );
                await toggle.uncheck();
                await footerButton(page).click({ timeout: 3000 });
                await waitForWalletCalls(page, "eth_estimateGas", 1);
                const estimate = (await walletCalls(page)).find(
                    (call) => call.method === "eth_estimateGas"
                );
                assert.equal(
                    estimate.params[0].data,
                    marketIface.encodeFunctionData("editListing", [
                        NFT,
                        1,
                        0,
                        ethers.utils.parseUnits(
                            priceOnly ? "2" : "1.5",
                            config.tokens.usdt.decimals
                        ),
                        priceOnly ? -1 : 2,
                        priceOnly ? -1 : 3,
                    ])
                );
                assert.deepEqual(await sends(page), []);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "quantity edits require a signed listing and balance and price edits use both sentinels",
    { skip: !hasBuild },
    async (t) => {
        const boundary = 2n ** 255n;
        for (const [label, previous, balance, priceOnly] of [
            ["both at 2^255 - 1", boundary - 1n, boundary - 1n, false],
            ["listing at 2^255", boundary, boundary, true],
            ["listing at 2^255 with a smaller balance", boundary, 1n, true],
            ["one listed with a balance of 2^255", 1n, boundary, true],
            ["unknown balance", 1n, null, true],
        ]) {
            await t.test(label, async () => {
                const amount = String(previous);
                const answers = nftPageAnswers({
                    totalSupply: String(
                        previous > balance ? previous : balance
                    ),
                    listings: [
                        {
                            seller: TEST_ACCOUNT,
                            paymentToken: "wvc",
                            price: "1",
                            amount,
                        },
                    ],
                    balances: { [TEST_ACCOUNT]: String(balance ?? 1n) },
                    approvals: { [TEST_ACCOUNT]: true },
                });
                if (balance === null) {
                    // An empty RPC response leaves the balance unknown.
                    const [key] = Object.keys(
                        chainAnswers([
                            {
                                to: "text",
                                fn: "balanceOf",
                                args: [TEST_ACCOUNT, 1],
                                returns: [1],
                            },
                        ])
                    );
                    answers[key] = "0x";
                }
                const { page, context } = await openNft(answers, {
                    estimateGasError: "Stop at calldata",
                });
                try {
                    await openModal(page, /^Edit$/);
                    const modal = modalBody(page);
                    const quantity = modal.getByLabel("Edit Amount");
                    if (balance !== null) {
                        await waitForTextMatch(
                            modal,
                            new RegExp(`Balance: ${balance}`)
                        );
                    }
                    assert.equal(await quantity.isDisabled(), priceOnly);
                    if (priceOnly) {
                        assert.match(
                            await modal.innerText(),
                            balance === null
                                ? /balance.*unavailable/i
                                : /listed quantity or your balance exceeds the contract’s limit for quantity edits\. You can still edit the price\./
                        );
                        await modal.getByLabel("Edit Price").check();
                        await modal.locator('[name="price"]').fill("2");
                    } else {
                        await quantity.check();
                        assert.equal(
                            await footerButton(page).isDisabled(),
                            true
                        );
                        await modal.locator('[name="amount"]').fill("1");
                    }
                    await footerButton(page).click();
                    await waitForWalletCalls(page, "eth_estimateGas", 1);
                    const estimates = (await walletCalls(page))
                        .filter((c) => c.method === "eth_estimateGas")
                        .map((c) => c.params[0].data);
                    assert.deepEqual(estimates, [
                        marketIface.encodeFunctionData("editListing", [
                            NFT,
                            1,
                            0,
                            priceOnly ? unitPrice.mul(2) : unitPrice,
                            priceOnly ? -1 : 1,
                            priceOnly ? -1 : amount,
                        ]),
                    ]);
                    assert.deepEqual(await sends(page), []);
                } finally {
                    await context.close();
                }
            });
        }
    }
);

// The mock stops at gas estimation. Compare the bytes with the ABI encoding
// of an ordinary number or, at the boundary, its exact decimal representation.
for (const action of ["Gift", "Burn", "List", "Edit", "Buy"]) {
    test(
        `${action} builds exact calldata through the largest safe integer`,
        { skip: !hasBuild },
        async (t) => {
            const cases = [
                ["2", "3"],
                [limit, "3"],
            ];
            if (action === "Edit") cases.push(["1", limit], ["1", LARGE]);
            for (const [quantity, previous] of cases) {
                await t.test(`${quantity} (previous ${previous})`, async () => {
                    const buying = action === "Buy";
                    const seller = buying ? STRANGER : TEST_ACCOUNT;
                    const answers = {
                        ...nftPageAnswers({
                            totalSupply: OWNED,
                            listings: [
                                {
                                    paymentToken: "wvc",
                                    price: "1",
                                    seller,
                                    amount: buying ? OWNED : previous,
                                },
                            ],
                            balances: { [TEST_ACCOUNT]: 0, [seller]: OWNED },
                            approvals: { [seller]: true },
                            allowance: ethers.constants.MaxUint256,
                        }),
                        ...chainAnswers([
                            {
                                to: "wvc",
                                fn: "balanceOf",
                                args: [TEST_ACCOUNT],
                                returns: [ethers.constants.MaxUint256],
                            },
                        ]),
                    };
                    const { page, context } = await openNft(answers, {
                        estimateGasError: "Stop at calldata",
                    });
                    try {
                        await openModal(page, new RegExp(`^${action}$`));
                        const modal = modalBody(page);
                        if (action === "Edit") {
                            await modal.getByLabel("Edit Amount").check();
                        }
                        if (action === "List") {
                            await modal.locator("select").selectOption("wvc");
                            await modal.locator('[name="price"]').fill("1");
                        }
                        if (action === "Gift") {
                            await modal.locator('[name="to"]').fill(RECIPIENT);
                        }
                        await modal.locator('[name="amount"]').fill(quantity);
                        if (buying || action === "List") {
                            await waitForTextMatch(
                                footerButton(page),
                                new RegExp(`^${action}$`)
                            );
                        }
                        await footerButton(page).click({ timeout: 10000 });
                        const estimates = async () =>
                            (await walletCalls(page))
                                .filter((c) => c.method === "eth_estimateGas")
                                .map((c) => c.params[0].data);
                        await waitForWalletCalls(page, "eth_estimateGas", 1, {
                            timeout: 8000,
                        });
                        const n = quantity === limit ? limit : Number(quantity);
                        const [iface, method, args] = {
                            Gift: [
                                nftIface,
                                "safeTransferFrom",
                                [TEST_ACCOUNT, RECIPIENT, 1, n, "0x"],
                            ],
                            Burn: [nftIface, "burn", [TEST_ACCOUNT, 1, n]],
                            List: [
                                marketIface,
                                "listToken",
                                [
                                    NFT,
                                    1,
                                    config.tokens.wvc.address,
                                    unitPrice,
                                    n,
                                ],
                            ],
                            Edit: [
                                marketIface,
                                "editListing",
                                [NFT, 1, 0, unitPrice, n, previous],
                            ],
                            Buy: [
                                marketIface,
                                "buyToken",
                                [NFT, 1, 0, n, unitPrice],
                            ],
                        }[action];
                        assert.deepEqual(await estimates(), [
                            iface.encodeFunctionData(method, args),
                        ]);
                        assert.deepEqual(await sends(page), []);
                    } finally {
                        await context.close();
                    }
                });
            }
        }
    );
}

test(
    "every dialog shows balances and listings of 2^53 and more exactly",
    { skip: !hasBuild },
    async () => {
        const listing = (seller, amount) => ({
            paymentToken: "usdt",
            price: "1.5",
            seller,
            amount,
        });
        const { page, context, errors } = await openNft(
            nftPageAnswers({
                listings: [
                    listing(TEST_ACCOUNT, LISTED),
                    listing(STRANGER, LARGE),
                ],
                balances: { [TEST_ACCOUNT]: OWNED, [STRANGER]: 5 },
                approvals: { [TEST_ACCOUNT]: true, [STRANGER]: true },
            })
        );
        const shows = async (locator, texts) => {
            for (const text of texts) {
                await waitForTextMatch(locator, new RegExp(text));
            }
        };
        const close = async () => {
            await page.keyboard.press("Escape");
            await modalBody(page).waitFor({ state: "detached" });
        };
        try {
            await shows(page.locator("body"), [
                `Owned:\\s*${OWNED}`,
                "Not listed:\\s*2(?!\\d)",
                `LIST AMOUNT${LISTED}`,
                `LIST AMOUNT${LARGE}`,
                "Partially fulfillable \\(5 available\\)",
            ]);

            // One more than the two that are free, so the warning subtracts.
            for (const label of [/^Burn$/, /^Gift$/, /^List$/]) {
                await openModal(page, label);
                await modalBody(page).locator('input[name="amount"]').fill("3");
                await shows(modalBody(page), [
                    `Balance: ${OWNED}`,
                    "Available \\(not listed\\) balance: 2(?!\\d)",
                    "will use 1 token",
                ]);
                await close();
            }

            // Editing frees the listing's own amount: a Number plus a BigInt.
            await openModal(page, /^Edit$/);
            await shows(modalBody(page), [
                `Current listing: ${LISTED} for`,
                `Balance: ${OWNED}`,
            ]);
            await close();

            await openModal(page, /^Buy$/);
            await shows(modalBody(page), [
                `Listed quantity: ${LARGE}`,
                "Seller's balance: 5",
            ]);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

test(
    "the owners and history tabs show a large mint and history includes a zero transfer",
    { skip: !hasBuild },
    async () => {
        const mint = rawLog(
            "text",
            NFT,
            "TransferSingle",
            [
                TEST_ACCOUNT,
                ethers.constants.AddressZero,
                TEST_ACCOUNT,
                1,
                LARGE,
            ],
            Number(BLOCK) - 1
        );
        const transfer = rawLog(
            "text",
            NFT,
            "TransferSingle",
            [TEST_ACCOUNT, TEST_ACCOUNT, STRANGER, 1, 0],
            Number(BLOCK)
        );
        const answers = nftPageAnswers({ totalSupply: LARGE });
        const context = await browser.newContext();
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        try {
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_getLogs: (body) => answerLogs([mint, transfer], body),
                    eth_call: (body) => answerCall(answers, body),
                },
            });
            await page.goto(`${origin}/nft/?type=text&id=1`, {
                waitUntil: "domcontentloaded",
            });
            const body = page.locator("body");
            await waitForTextMatch(body, new RegExp(`${LARGE}\\s*×`));
            await page.locator('[role="tab"]', { hasText: "History" }).click();
            await waitForTextMatch(body, new RegExp(`AMOUNT: ${LARGE}`));
            const row = page
                .locator(".mb-4")
                .filter({ has: page.getByText("TRANSFER", { exact: true }) })
                .last();
            assert.match(await row.innerText(), /AMOUNT: 0\b/);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

const callKey = (to, fn, args, returns) =>
    Object.keys(chainAnswers([{ to, fn, args, returns }]))[0];
const countKey = callKey("marketplace", "listingCount", [NFT, 1], [1]);
const balanceKey = callKey("text", "balanceOf", [TEST_ACCOUNT, 1], [1]);
const listingsRegion = (page) => page.getByRole("region", { name: "Listings" });

async function walletRead(page, key) {
    await page.waitForFunction(
        (data) => window.__walletCalls.some((call) => call.params?.[0]?.data === data),
        key.split(":")[1]
    );
}

async function changeAccount(page, account, { announce = true } = {}) {
    await page.evaluate(([account, announce]) => {
        const wallet = window.ethereum;
        const request = wallet.request.bind(wallet);
        wallet.request = (args) =>
            args.method === "eth_accounts"
                ? Promise.resolve(account ? [account] : [])
                : request(args);
        if (!announce) return;
        for (const handler of wallet._events.accountsChanged) {
            handler(account ? [account] : []);
        }
    }, [account, announce]);
}

// Hold an answer, not the browser clock. The next read can finish first.
async function holdRead(page, key) {
    await page.evaluate((key) => {
        const wallet = window.ethereum;
        const request = wallet.request.bind(wallet);
        const held = new Promise((resolve) => (window.releaseRead = resolve));
        wallet.request = async (args) => {
            const answer = await request(args);
            const data = key.split(":")[1];
            if (data ? args.params?.[0]?.data === data : args.method === key) {
                window.readStarted = true;
                await held;
                window.readReturned = true;
            }
            return answer;
        };
    }, key);
}

async function releaseRead(page) {
    await page.evaluate(() => window.releaseRead());
    await page.waitForFunction(() => window.readReturned);
    // Let ethers and React handle the abandoned response before asserting absence.
    await page.evaluate(() => new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done(true)))
    ));
}

async function setAnswers(page, answers) {
    await page.evaluate((values) => Object.assign(window.__chainState.answers, values), answers);
}

async function ownerReady(page) {
    await walletRead(page, balanceKey);
    await page.getByText("Not listed: 2", { exact: true }).waitFor();
}

test("a listing retry refreshes a non-selling owner's balance too", { skip: !hasBuild }, async () => {
    const answers = nftPageAnswers({ balances: { [TEST_ACCOUNT]: 5 } });
    const { page, context } = await openNft({ ...answers, [countKey]: "0x" });
    try {
        await walletRead(page, countKey);
        await page.getByText("Owned: 5", { exact: true }).waitFor();
        await setAnswers(page, { [countKey]: answers[countKey], [balanceKey]: "0x" });
        await listingsRegion(page).getByRole("button", { name: /Check again/ }).click();
        await waitUntil(async () => /balance could not be read|Not listed: 5/i.test(await bodyText(page)),
            { label: "balance retry result", timeout: 5000 });
        assert.doesNotMatch(await bodyText(page), /Not listed:\s*\d/);
        await setAnswers(page, nftPageAnswers({ balances: { [TEST_ACCOUNT]: 3 } }));
        await listingsRegion(page).getByRole("button", { name: /Check again/ }).click();
        await page.getByText("Not listed: 3", { exact: true }).waitFor();
    } finally {
        await context.close();
    }
});

test("availability waits for the balance of the same refresh", { skip: !hasBuild }, async () => {
    const { answers, second } = twoListings();
    const { page, context } = await openNft({ ...answers, [second]: "0x" });
    try {
        await walletRead(page, second);
        await page.getByText("Owned: 5", { exact: true }).waitFor();
        await holdRead(page, balanceKey);
        await setAnswers(page, answers);
        await listingsRegion(page).getByRole("button", { name: /Check again/ }).click();
        await page.waitForFunction(() => window.readStarted);
        await page.getByRole("button", { name: "Edit", exact: true }).nth(1).waitFor({ timeout: 5000 });
        assert.doesNotMatch(await bodyText(page), /Not listed:\s*\d/);
        await releaseRead(page);
        await page.getByText("Not listed: 0", { exact: true }).waitFor();
    } finally {
        await context.close();
    }
});

for (const condition of ["late", "failed", "disconnected"]) {
    test("item owner ignores a " + condition + " wallet lookup", { skip: !hasBuild }, async () => {
        const answers = {
            ...ownerFixture(),
            ...chainAnswers([{ to: "text", fn: "balanceOf", args: [STRANGER, 1], returns: [7] }]),
        };
        const { page, context } = await openNft(answers);
        try {
            await ownerReady(page);
            if (condition === "late") {
                await holdRead(page, "eth_accounts");
                await page.evaluate(() => {
                    for (const handler of window.ethereum._events.chainChanged) handler("0xcf");
                });
                await page.waitForFunction(() => window.readStarted);
                await changeAccount(page, STRANGER);
                await page.getByText("Owned: 7", { exact: true }).waitFor();
                await releaseRead(page);
                // The old lookup can trigger another balance read. Give that
                // read time to restore the old owner before checking absence.
                const restored = await page.getByText("Owned: 5", { exact: true })
                    .waitFor({ timeout: 1500 }).then(() => true, (error) => {
                        if (error.name !== "TimeoutError") throw error;
                        return false;
                    });
                assert.equal(restored, false, "the late lookup restored the old owner");
                assert.match(await bodyText(page), /Owned: 7/);
            } else {
                if (condition === "failed") {
                    await page.evaluate(() => {
                        window.__walletErrors = { eth_accounts: true };
                        for (const handler of window.ethereum._events.chainChanged) handler("0xcf");
                    });
                    await page.locator(".standard-error-body, [aria-label='Listings'] button[aria-label*='again']").first().waitFor();
                } else {
                    await changeAccount(page, null);
                    await page.locator(".vinunft-wallet__status.is-connected").first().waitFor({ state: "hidden" });
                }
                await page.getByText("LIST PRICE").first().waitFor();
                assert.doesNotMatch(await bodyText(page), /Your Listings|Owned: 5/);
            }
        } finally {
            await context.close();
        }
    });
}

for (const kind of ["count", "row"]) {
    test("a stalled listing " + kind + " offers another check", { skip: !hasBuild }, async () => {
        const { answers, second } = twoListings();
        const key = kind === "count" ? countKey : second;
        const { page, context } = await openNft({ ...answers, [key]: "0x" });
        try {
            await walletRead(page, key);
            await page.getByText("Owned: 5", { exact: true }).waitFor();
            await page.evaluate(() => {
                const later = window.setTimeout;
                window.setTimeout = (fn, ms, ...args) => later(fn, ms === 20000 ? 750 : ms, ...args);
            });
            await holdRead(page, key);
            await setAnswers(page, answers);
            const retry = listingsRegion(page).getByRole("button", { name: /Check again/ });
            await retry.click();
            await page.waitForFunction(() => window.readStarted);
            await waitUntil(async () => !(await retry.isDisabled()), { timeout: 5000, label: "retry after deadline" });
            await releaseRead(page);
            assert.match(await listingsRegion(page).innerText(), /could not be read/i);
            await retry.click();
            await page.getByText("Not listed: 0", { exact: true }).waitFor();
        } finally {
            await context.close();
        }
    });
}

test("an abandoned balance error stays off the next token", { skip: !hasBuild }, async () => {
    const { answers, second } = twoListings();
    const { page, context } = await openNft({
        ...answers, [second]: "0x", ...nftPageAnswers({ id: 2, totalSupply: 10, balances: { [TEST_ACCOUNT]: 2 } }),
    });
    try {
        await walletRead(page, second);
        await page.getByText("Owned: 5", { exact: true }).waitFor();
        await setAnswers(page, { [second]: answers[second], [balanceKey]: "0x" });
        await holdRead(page, balanceKey);
        await listingsRegion(page).getByRole("button", { name: /Check again/ }).click();
        await page.waitForFunction(() => window.readStarted);
        await page.evaluate(() => window.___navigate("/nft?type=text&id=2"));
        await page.getByText("Owned: 2", { exact: true }).waitFor();
        await releaseRead(page);
        assert.equal(await page.locator(".standard-error-body").count(), 0);
        assert.doesNotMatch(await bodyText(page), /could not be read/i);
    } finally {
        await context.close();
    }
});

test("unsupported offers explain why units are reserved", { skip: !hasBuild }, async () => {
    const { answers, second, unsupported } = twoListings();
    const first = second.slice(0, -1) + "0";
    const { page, context } = await openNft({ ...answers, [first]: unsupported, [second]: unsupported });
    try {
        await walletRead(page, second);
        await page.getByText("Not listed: 0", { exact: true }).waitFor();
        assert.match(await listingsRegion(page).innerText(), /no supported offers.*reserv/i);
        assert.doesNotMatch(await bodyText(page), /No listings\./);
    } finally {
        await context.close();
    }
});

for (const kind of ["count", "row"]) {
    test("Edit retains the draft and focus after a second failed " + kind, { skip: !hasBuild }, async () => {
        const { answers, second } = twoListings();
        const key = kind === "count" ? countKey : second.slice(0, -1) + "0";
        const { page, context } = await openNft({ ...answers, [second]: "0x" });
        try {
            await walletRead(page, second);
            await openModal(page, /^Edit$/);
            const modal = modalBody(page);
            await modal.getByLabel("Edit Price").check();
            const price = modal.locator('[name="price"]');
            await price.fill("7");
            const held = await retryByKeyboard(page, modal, key, "0x");
            await page.evaluate(() => window.__finishListing());
            await waitUntil(async () => !(await modal.isVisible()) ||
                /could not be read/i.test(await modal.innerText()), { label: "second failure" });
            assert.equal(await modal.isVisible(), true, "Edit stays open");
            assert.equal(await price.inputValue(), "7");
            assert.equal(await footerButton(page).isEnabled(), true,
                "an incomplete read by itself does not remove a current offer");
            assert.equal(await modal.getByRole("button", { name: /Check again/ }).evaluate(
                (button) => button === document.activeElement
            ), true);
            await setAnswers(page, answers);
            await modal.getByRole("button", { name: /Check again/ }).click();
            await waitForTextMatch(modal, /Available \(not listed\) balance: 1/);
            await assertRetryFocus(page, held, '[role="dialog"]');
            assert.equal(await price.inputValue(), "7");
        } finally {
            await context.close();
        }
    });
}

test("a nonowner has no List approval read or error from a closed dialog", { skip: !hasBuild }, async () => {
    const approval = callKey("text", "isApprovedForAll",
        [TEST_ACCOUNT, config.contractAddresses.v1.marketplace], [false]);
    const answers = nftPageAnswers({ balances: { [TEST_ACCOUNT]: 0, [STRANGER]: 3 },
        approvals: { [STRANGER]: true } });
    const { page, context, errors } = await openNft({ ...answers, [approval]: "0x" });
    try {
        await walletRead(page, balanceKey);
        await walletRead(page, countKey);
        const banner = await page.locator(".standard-error-body").waitFor({ timeout: 1000 })
            .then(() => true, (error) => {
                if (error.name !== "TimeoutError") throw error;
                return false;
            });
        assert.equal(await listingsRegion(page).getByRole("button", { name: "List", exact: true }).count(), 0);
        const checked = (await walletCalls(page)).some((call) => call.params?.[0]?.data === approval.split(":")[1]);
        assert.deepEqual({ checked, banner }, { checked: false, banner: false });

        await changeAccount(page, STRANGER);
        await page.getByText("Not listed: 3", { exact: true }).waitFor();
        await openModal(page, /^List$/);
        await waitForTextMatch(footerButton(page), /^List$/);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("List can request approval only after confirming ownership for the current account", { skip: !hasBuild }, async () => {
    const { page, context } = await openNft(nftPageAnswers({
        balances: { [TEST_ACCOUNT]: 5, [STRANGER]: 0 },
        approvals: { [TEST_ACCOUNT]: false, [STRANGER]: false },
    }));
    try {
        await walletRead(page, balanceKey);
        await openModal(page, /^List$/);
        const approve = footerButton(page);
        await waitForTextMatch(approve, /Approve Marketplace/);
        await holdRead(page, callKey("text", "balanceOf", [STRANGER, 1], [0]));
        await changeAccount(page, STRANGER);
        await page.waitForFunction(() => window.readStarted);
        await waitForTextMatch(approve, /Approve Marketplace/);
        const pending = await approve.isDisabled();
        if (pending) await approve.evaluate((button) => button.click());
        await releaseRead(page);
        await waitForTextMatch(modalBody(page), /Balance: 0/);
        const empty = await approve.isDisabled();
        await approve.evaluate((button) => button.click());
        assert.deepEqual({ pending, empty }, { pending: true, empty: true });
        assert.deepEqual(await sends(page), []);

        await changeAccount(page, TEST_ACCOUNT);
        await waitForTextMatch(modalBody(page), /Balance: 5/);
        await approve.click();
        await waitForWalletCalls(page, "eth_sendTransaction", 1);
        const transactions = await sends(page);
        assert.equal(transactions.length, 1);
        assert.equal(transactions[0].params[0].from.toLowerCase(), TEST_ACCOUNT.toLowerCase());
        await waitForTextMatch(approve, /^List$/);
    } finally {
        await context.close();
    }
});

test("List keeps focus when approval recovers before the listings", { skip: !hasBuild }, async () => {
    const answers = nftPageAnswers({ balances: { [TEST_ACCOUNT]: 5 } });
    const approval = callKey("text", "isApprovedForAll",
        [TEST_ACCOUNT, config.contractAddresses.v1.marketplace], [false]);
    const { page, context } = await openNft({ ...answers, [countKey]: "0x", [approval]: "0x" });
    try {
        await walletRead(page, approval);
        await openModal(page, /^List$/);
        const action = footerButton(page);
        await waitForTextMatch(action, /^Check again$/);
        const retry = modalBody(page).getByRole("button", { name: /Check again.*listings/i });
        await retry.waitFor();
        await setAnswers(page, answers);
        await action.focus();
        await page.keyboard.press("Enter");
        await waitForTextMatch(action, /^Approve Marketplace$/);
        assert.equal(await action.isDisabled(), true);
        assert.equal(await action.evaluate((button) => button === document.activeElement), true,
            "the unavailable approval action keeps keyboard focus");
        await page.keyboard.press("Enter");
        await retry.click();
        await waitUntil(() => action.isEnabled(), { label: "approval ready after listings recover" });
        assert.deepEqual(await sends(page), []);
    } finally {
        await context.close();
    }
});

async function heldListPress(approved, press) {
    const marketplace = config.contractAddresses.v1.marketplace;
    const answers = nftPageAnswers({
        balances: { [TEST_ACCOUNT]: 5 },
        approvals: { [TEST_ACCOUNT]: approved },
    });
    const approval = callKey("text", "isApprovedForAll", [TEST_ACCOUNT, marketplace], [approved]);
    const retry = press === "Enter";
    const { page, context, errors } = await openNft(retry ? { ...answers, [approval]: "0x" } : answers);
    try {
        await walletRead(page, approval);
        await page.getByText("Not listed: 5", { exact: true }).waitFor();
        await openModal(page, /^List$/);
        const action = footerButton(page);
        const focused = () => action.evaluate((button) => button === document.activeElement);
        const label = approved ? /^List$/ : /^Approve Marketplace$/;
        const original = await action.elementHandle();
        let expectedFocus = true;
        if (approved) {
            const modal = modalBody(page);
            await modal.locator("select").selectOption("wvc");
            await modal.locator('[name="price"]').fill("1");
            await modal.locator('[name="amount"]').fill("2");
        }
        if (retry) {
            await waitForTextMatch(action, /^Check again$/);
            await setAnswers(page, answers);
            await action.focus();
            await page.keyboard.down("Enter");
        } else {
            await waitForTextMatch(action, label);
            await waitUntil(() => action.isEnabled(), { label: "first check complete" });
            await action.focus();
            await holdRead(page, balanceKey);
            await changeAccount(page, TEST_ACCOUNT);
            await page.waitForFunction(() => window.readStarted);
            await waitUntil(() => action.isDisabled(), { label: "same account still pending" });
            assert.equal(await focused(), true, "same wallet retains focus");
            if (press === "Space") await page.keyboard.down("Space");
            else {
                await action.hover();
                await page.mouse.down();
                // WebKit drops focus on pointerdown even on a native button.
                expectedFocus = await focused();
            }
            await releaseRead(page);
        }
        await waitForTextMatch(action, label);
        await waitUntil(() => action.isEnabled(), { label: "action ready after recovery" });
        assert.equal(await action.evaluate((button, first) => button === first, original), true,
            "the same button stays mounted");
        assert.equal(await focused(), expectedFocus, "recovery preserves the current focus state");
        if (press === "mouse") {
            await action.hover();
            await page.mouse.up();
        } else {
            // A second keydown without keyup is a browser key repeat.
            if (retry) await page.keyboard.down("Enter");
            await page.keyboard.up(press);
        }
        await waitForWalletCalls(page, "eth_sendTransaction", 1, { timeout: 1000 })
            .catch((error) => { if (error.name !== "TimeoutError") throw error; });
        assert.equal((await sends(page)).length, 0, "the held press cannot submit the recovered action");

        if (press === "mouse") await action.click();
        else await page.keyboard.press(press);
        await waitForWalletCalls(page, "eth_sendTransaction", 1);
        const fresh = await sends(page);
        assert.equal(fresh.length, 1);
        const tx = fresh[0].params[0];
        assert.equal(tx.from.toLowerCase(), TEST_ACCOUNT.toLowerCase());
        assert.equal(tx.to.toLowerCase(), (approved ? marketplace : NFT).toLowerCase());
        assert.equal(tx.data, approved
            ? marketIface.encodeFunctionData("listToken", [NFT, 1, config.tokens.wvc.address, unitPrice, 2])
            : nftIface.encodeFunctionData("setApprovalForAll", [marketplace, true]));
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
}

for (const [approved, press] of [[false, "mouse"], [true, "Space"], [true, "Enter"]]) {
    const label = approved ? "List" : "Approve Marketplace";
    test(label + " requires a fresh " + press + " press after recovery", { skip: !hasBuild },
        () => heldListPress(approved, press));
}

test("a screen reader can approve after an earlier press was dragged off", { skip: !hasBuild }, async () => {
    const approval = callKey("text", "isApprovedForAll",
        [TEST_ACCOUNT, config.contractAddresses.v1.marketplace], [false]);
    const answers = nftPageAnswers({ balances: { [TEST_ACCOUNT]: 5 } });
    const { page, context } = await openNft({ ...answers, [approval]: "0x" });
    try {
        await walletRead(page, approval);
        await page.getByText("Not listed: 5", { exact: true }).waitFor();
        await openModal(page, /^List$/);
        const action = footerButton(page);
        await waitForTextMatch(action, /^Check again$/);
        await setAnswers(page, answers);
        await holdRead(page, approval);
        await action.click();
        await page.waitForFunction(() => window.readStarted);
        await waitForTextMatch(action, /^Checking your approval/);
        await action.hover();
        await page.mouse.down();
        await page.mouse.move(1, 1);
        await page.mouse.up();
        await releaseRead(page);
        await waitForTextMatch(action, /^Approve Marketplace$/);
        // Like a screen reader's, this click has no pointer or key before it.
        await action.evaluate((button) => button.click());
        await waitForWalletCalls(page, "eth_sendTransaction", 1);
    } finally {
        await context.close();
    }
});

test("one approval is asked for, and is remembered after the wallet reconnects", { skip: !hasBuild }, async () => {
    const { page, context } = await openNft(nftPageAnswers({ balances: { [TEST_ACCOUNT]: 5 } }));
    try {
        await walletRead(page, balanceKey);
        await openModal(page, /^List$/);
        const action = footerButton(page);
        await waitForTextMatch(action, /^Approve Marketplace$/);
        await waitUntil(() => action.isEnabled(), { label: "ready to approve" });
        await holdRead(page, "eth_getTransactionReceipt");
        await action.dblclick();
        await page.waitForFunction(() => window.readStarted);
        assert.equal((await sends(page)).length, 1, "a double click asks once");
        await waitForTextMatch(action, /^Approving Marketplace/);
        assert.equal(await action.isDisabled(), true);

        await page.keyboard.press("Escape");
        await modalBody(page).waitFor({ state: "detached" });
        // The page drops the dialog with the wallet, as it does for another token.
        await changeAccount(page, null);
        await page.getByText("Not listed: 5", { exact: true }).waitFor({ state: "detached" });
        await changeAccount(page, TEST_ACCOUNT);
        await page.getByText("Not listed: 5", { exact: true }).waitFor();
        await openModal(page, /^List$/);
        await waitForTextMatch(action, /^Approving Marketplace/);
        await releaseRead(page);
        await waitForTextMatch(action, /^List$/);
        assert.equal((await sends(page)).length, 1);
    } finally {
        await context.close();
    }
});

for (const [name, label] of [
    ["List", "Approve Marketplace"],
    ["List", "List"],
    ["Edit", "Edit"],
]) {
    test(`a wallet that quietly moved to another account cannot use ${label}`, { skip: !hasBuild }, async () => {
        const approved = label !== "Approve Marketplace";
        const { page, context } = await openNft(nftPageAnswers({
            listings: [{ paymentToken: "usdt", price: "1.5", seller: TEST_ACCOUNT, amount: 3 }],
            balances: { [TEST_ACCOUNT]: 5, [STRANGER]: 5 },
            approvals: { [TEST_ACCOUNT]: approved, [STRANGER]: approved },
        }));
        try {
            await ownerReady(page);
            await openModal(page, new RegExp(`^${name}$`));
            if (name === "Edit") {
                await modalBody(page).getByLabel("Edit Price").check();
                await modalBody(page).locator('[name="price"]').fill("7");
            }
            const action = footerButton(page);
            await waitForTextMatch(action, new RegExp(`^${label}$`));
            await waitUntil(() => action.isEnabled(), { label: `${label} ready` });
            await changeAccount(page, STRANGER, { announce: false });
            await action.click();
            // Edit reads the listing first, and says it in its dialog.
            await waitForTextMatch(
                name === "Edit" ? modalBody(page) : page.locator(".Toastify__toast").first(),
                /another account, so nothing was sent/);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    });
}

for (const [name, amount] of [["List", "2"], ["Edit", "4"]]) {
    test(`a held ${name} press cannot accept a warning that appeared under it`, { skip: !hasBuild }, async () => {
        const listing = { paymentToken: "usdt", price: "1.5", seller: TEST_ACCOUNT };
        const at = (...amounts) => nftPageAnswers({
            listings: amounts.map((amount) => ({ ...listing, amount })),
            balances: { [TEST_ACCOUNT]: 5 },
            approvals: { [TEST_ACCOUNT]: true },
        });
        const { page, context } = await openNft(at(3));
        try {
            await ownerReady(page);
            // A mined Burn refreshes the listings behind the open dialog.
            await holdRead(page, "eth_getTransactionReceipt");
            await openModal(page, /^Burn$/);
            await modalBody(page).locator('[name="amount"]').fill("1");
            await footerButton(page).click();
            await page.waitForFunction(() => window.readStarted);

            await openModal(page, new RegExp(`^${name}$`));
            const modal = modalBody(page);
            if (name === "Edit") await modal.getByLabel("Edit Amount").check();
            await modal.locator('[name="amount"]').fill(amount);
            const action = footerButton(page);
            await waitForTextMatch(action, new RegExp(`^${name}$`));
            await waitUntil(() => action.isEnabled(), { label: `${name} ready` });
            const warning = modal.getByText(/making some listings unfulfillable/);
            assert.equal(await warning.count(), 0);
            await action.focus();
            await page.keyboard.down("Space");
            await setAnswers(page, at(3, 2));
            await releaseRead(page);
            await warning.waitFor();
            await waitUntil(() => action.isEnabled(), { label: `${name} ready again` });
            await page.keyboard.up("Space");
            await waitForWalletCalls(page, "eth_sendTransaction", 2, { timeout: 1000 })
                .catch((error) => { if (error.name !== "TimeoutError") throw error; });
            assert.equal((await sends(page)).length, 1, "only the Burn was sent");
            await action.press("Space");
            await waitForWalletCalls(page, "eth_sendTransaction", 2);
        } finally {
            await context.close();
        }
    });
}

for (const outcome of ["never answered", "unread", "unread while the dialog is closed"]) {
    test(`an approval that is ${outcome} is explained and asked for once`, { skip: !hasBuild }, async () => {
        const owned = (approved) => nftPageAnswers({
            balances: { [TEST_ACCOUNT]: 5 },
            approvals: { [TEST_ACCOUNT]: approved },
        });
        const { page, context } = await openNft(owned(false));
        try {
            await walletRead(page, balanceKey);
            await openModal(page, /^List$/);
            const action = footerButton(page);
            await waitForTextMatch(action, /^Approve Marketplace$/);
            await waitUntil(() => action.isEnabled(), { label: "ready to approve" });
            if (outcome !== "never answered") {
                if (outcome === "unread") await hurry(page, 10000, 500);
                await page.evaluate(() => {
                    window.__walletErrors = { eth_getTransactionByHash: true };
                });
            } else {
                await hurry(page, 60000, 1000);
                await holdRead(page, "eth_sendTransaction");
            }
            await action.click();
            await waitForTextMatch(action, /^Check again$/);
            const notice = modalBody(page).getByRole("alert")
                .filter({ hasText: /approval hasn't been confirmed yet/ });
            await notice.waitFor();
            assert.equal((await sends(page)).length, 1);
            if (outcome === "unread") {
                // The open dialog finds out by itself.
                await setAnswers(page, owned(true));
            } else if (outcome !== "never answered") {
                await page.keyboard.press("Escape");
                await modalBody(page).waitFor({ state: "detached" });
                await setAnswers(page, owned(true));
                await openModal(page, /^List$/);
                // Well before the next look, ten seconds on.
                await waitForTextMatch(action, /^List$/, { timeout: 5000 });
            } else {
                // Not approved yet, and the request can still be answered.
                const data = callKey("text", "isApprovedForAll",
                    [TEST_ACCOUNT, config.contractAddresses.v1.marketplace], [false]).split(":")[1];
                const checks = async () => (await walletCalls(page)).filter(
                    (call) => call.params?.[0]?.data === data
                ).length;
                const before = await checks();
                const announced = await notice.elementHandle();
                await action.click();
                await waitUntil(async () => (await checks()) > before, { label: "approval read again" });
                await waitForTextMatch(action, /^Check again$/);
                await notice.waitFor();
                assert.equal(await announced.evaluate((node) => node.isConnected), false,
                    "a new notice, so that it is announced again");
                await releaseRead(page);
            }
            await waitForTextMatch(action, /^List$/);
            assert.equal(await modalBody(page).getByRole("alert").count(), 0);
            assert.equal((await sends(page)).length, 1);
        } finally {
            await context.close();
        }
    });
}

test("an old approval request cannot undo a newer one", { skip: !hasBuild }, async () => {
    const owned = (approved) => nftPageAnswers({
        balances: { [TEST_ACCOUNT]: 5 },
        approvals: { [TEST_ACCOUNT]: approved },
    });
    const { page, context } = await openNft(owned(false));
    try {
        await walletRead(page, balanceKey);
        await hurry(page, 60000, 500);
        await page.evaluate(() => {
            const wallet = window.ethereum;
            const request = wallet.request.bind(wallet);
            window.declines = [];
            wallet.request = (args) => args.method === "eth_sendTransaction"
                ? new Promise((_, reject) => window.declines.push(() =>
                    reject(Object.assign(new Error("User rejected the request."), { code: 4001 }))))
                : request(args);
        });
        const asked = (count) => page.waitForFunction((n) => window.declines.length === n, count);
        await openModal(page, /^List$/);
        const action = footerButton(page);
        await waitForTextMatch(action, /^Approve Marketplace$/);
        await waitUntil(() => action.isEnabled(), { label: "ready to approve" });
        await action.click();
        await asked(1);
        // Approved from somewhere else, while the first request is still open.
        await waitForTextMatch(action, /^Check again$/);
        await setAnswers(page, owned(true));
        await action.click();
        await waitForTextMatch(action, /^List$/);

        // Revoked there too, and the page reads that as the wallet reconnects.
        await setAnswers(page, owned(false));
        await changeAccount(page, null);
        await page.getByText("Not listed: 5", { exact: true }).waitFor({ state: "detached" });
        await changeAccount(page, TEST_ACCOUNT);
        await page.getByText("Not listed: 5", { exact: true }).waitFor();
        await openModal(page, /^List$/);
        await waitForTextMatch(action, /^Approve Marketplace$/);
        await waitUntil(() => action.isEnabled(), { label: "ready to approve again" });
        await action.click();
        await asked(2);
        await waitForTextMatch(action, /^Check again$/);

        await page.evaluate(() => window.declines[0]());
        await page.locator(".Toastify__toast", { hasText: /rejected|denied|cancel/i }).first().waitFor();
        await page.waitForTimeout(300);
        assert.match(await action.textContent(), /^Check again$/, "the second request is still open");
    } finally {
        await context.close();
    }
});

test("focus stays in Edit when the amount to confirm changes back", { skip: !hasBuild }, async () => {
    const fixture = (amount) => nftPageAnswers({
        listings: [{ paymentToken: "wvc", price: "1", seller: TEST_ACCOUNT, amount }],
        balances: { [TEST_ACCOUNT]: 6 },
        approvals: { [TEST_ACCOUNT]: true },
    });
    const { page, context } = await openNft(fixture(4));
    try {
        await walletRead(page, balanceKey);
        await page.getByText("Not listed: 2", { exact: true }).waitFor();
        await openModal(page, /^Edit$/);
        const modal = modalBody(page);
        await modal.getByLabel("Edit Price").check();
        await modal.locator('[name="price"]').fill("7");
        await setAnswers(page, fixture(3));
        // The check finds 3 and asks for the listings again. They answer 4.
        await holdRead(page, countKey);
        await footerButton(page).click();
        const confirm = modal.getByRole("button", { name: /Confirm current amount/ });
        await confirm.focus();
        await page.waitForFunction(() => window.readStarted);
        await setAnswers(page, fixture(4));
        await releaseRead(page);
        await confirm.waitFor({ state: "detached" });
        assert.equal(await page.evaluate(() =>
            Boolean(document.activeElement.closest('[role="dialog"]'))), true);
    } finally {
        await context.close();
    }
});

for (const press of ["Space", "mouse"]) {
    test("held approval belongs to the original account " + press, { skip: !hasBuild }, async () => {
        const { page, context, errors } = await openNft(nftPageAnswers({
            balances: { [TEST_ACCOUNT]: 5, [STRANGER]: 3 },
            approvals: { [TEST_ACCOUNT]: false, [STRANGER]: false },
        }));
        try {
            await walletRead(page, balanceKey);
            await openModal(page, /^List$/);
            const action = footerButton(page);
            await waitForTextMatch(modalBody(page), /Balance: 5/);
            await waitForTextMatch(action, /^Approve Marketplace$/);
            await waitUntil(() => action.isEnabled(), { label: "first approval ready" });
            await holdRead(page, callKey("text", "balanceOf", [STRANGER, 1], [3]));
            await action.focus();
            await action.hover();
            assert.equal(await action.evaluate((button) => document.activeElement === button), true);
            if (press === "Space") await page.keyboard.down("Space");
            else await page.mouse.down();

            await changeAccount(page, STRANGER);
            await page.waitForFunction(() => window.readStarted);
            await waitUntil(() => action.isDisabled(), { label: "ownership pending" });
            await releaseRead(page);
            await waitForTextMatch(modalBody(page), /Balance: 3/);
            await waitForTextMatch(action, /^Approve Marketplace$/);
            await waitUntil(() => action.isEnabled(), { label: "second approval ready" });
            // A native disabled button can lose focus. Release the original
            // gesture without moving keyboard focus to the new account.
            if (press === "Space") {
                await page.keyboard.up("Space");
            } else {
                const { x, y, width, height } = await action.boundingBox();
                await page.mouse.move(x + width / 2, y + height / 2);
                await page.mouse.up();
            }
            await waitForWalletCalls(page, "eth_sendTransaction", 1, { timeout: 750 })
                .catch((error) => { if (error.name !== "TimeoutError") throw error; });
            const requests = await sends(page);
            assert.deepEqual(requests.map((tx) =>
                tx.params[0].from.toLowerCase() === STRANGER.toLowerCase() ? "second account" : "other account"
            ), [], "release after switching sent a request");
            await action.click();
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            const fresh = await sends(page);
            assert.equal(fresh.length, 1);
            assert.equal(fresh[0].params[0].from.toLowerCase(), STRANGER.toLowerCase());
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });
}

async function confirmWithoutSending(page, confirm, edit, press) {
    if (press === "Enter") {
        await confirm.focus();
        await page.keyboard.down("Enter");
        await waitUntil(() => edit.isEnabled(), { label: "confirmed amount" });
        assert.equal(await edit.evaluate((button) => document.activeElement === button), true);
        // Focus has moved to Edit. This keydown is still part of Confirm.
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
    } else {
        await page.waitForFunction(() => window.readStarted);
        if (press === "mouse") {
            await confirm.hover();
            await page.mouse.down();
            await page.mouse.up();
        } else {
            await confirm.focus();
            await page.keyboard.down("Space");
            await page.keyboard.up("Space");
        }
        await confirm.waitFor({ state: "detached" });
        assert.equal(await edit.evaluate((button) => document.activeElement === button), true);
        // Confirmation is complete, but the balance is still pending.
        assert.equal(await edit.isDisabled(), true);
        if (press === "mouse") {
            await edit.hover();
            await page.mouse.down();
        } else await page.keyboard.down("Space");
        await releaseRead(page);
        await waitUntil(() => edit.isEnabled(), { label: "confirmed balance" });
        if (press === "mouse") {
            await edit.hover();
            await page.mouse.up();
        } else await page.keyboard.up("Space");
    }
    await waitForWalletCalls(page, "eth_sendTransaction", 1, { timeout: 1000 })
        .catch((error) => { if (error.name !== "TimeoutError") throw error; });
    assert.equal((await sends(page)).length, 0, "a held press cannot submit the confirmed edit");
}

for (const [during, press] of [
    ["a refresh"], ["the final check"],
    ...["Enter", "Space", "mouse"].map((key) => ["the final check", key]),
]) {
    const title = press
        ? "Edit requires a fresh " + press + " press after confirming the changed amount"
        : "Edit keeps the draft and rechecks a quantity changed during " + during;
    test(title, { skip: !hasBuild }, async () => {
        const fixture = (amount) => nftPageAnswers({
            listings: [{ paymentToken: "wvc", price: "1", seller: TEST_ACCOUNT, amount }],
            // Burning the last free unit would navigate away from the item.
            balances: { [TEST_ACCOUNT]: amount + 2 },
            totalSupply: 6,
            approvals: { [TEST_ACCOUNT]: true },
        });
        const { page, context, errors } = await openNft(fixture(4));
        try {
            await walletRead(page, balanceKey);
            await page.getByText("Not listed: 2", { exact: true }).waitFor();
            const refresh = during === "a refresh";
            if (refresh) {
                await holdRead(page, "eth_getTransactionReceipt");
                await openModal(page, /^Burn$/);
                await modalBody(page).locator('[name="amount"]').fill("1");
                await footerButton(page).click();
                await page.waitForFunction(() => window.readStarted);
            }
            const sent = (await sends(page)).length;
            await openModal(page, /^Edit$/);
            const modal = modalBody(page);
            const edit = footerButton(page);
            await waitForTextMatch(modal, /Current listing: 4 for/);
            await modal.getByLabel("Edit Amount").check();
            await modal.locator('[name="amount"]').fill("2");
            await modal.getByLabel("Edit Price").check();
            await modal.locator('[name="price"]').fill("7");
            await waitUntil(async () => !(await edit.isDisabled()), { label: "valid edit" });
            await setAnswers(page, fixture(3));
            if (refresh) {
                await releaseRead(page);
                await waitForTextMatch(modal, /Balance: 5/);
                await page.getByText("Not listed: 2", { exact: true }).waitFor();
            }
            // Even a direct click cannot send a quantity the seller has
            // not confirmed. In the second case only getListing knows yet.
            if (press && press !== "Enter") await holdRead(page, balanceKey);
            await edit.evaluate((button) => button.click());
            const confirm = modal.getByRole("button", { name: /Confirm current amount/ });
            await waitUntil(async () => (await confirm.count()) || (await sends(page)).length > sent,
                { label: "changed listing check" });
            assert.equal((await sends(page)).length, sent, "no stale edit sent");
            await waitForTextMatch(modal, /Current listing: 3 for/);
            assert.equal(await modal.locator('[name="amount"]').inputValue(), "2");
            assert.equal(await modal.locator('[name="price"]').inputValue(), "7");
            assert.equal(await edit.isDisabled(), true);
            if (press) await confirmWithoutSending(page, confirm, edit, press);
            else await confirm.click();
            if (!press || press === "mouse") await edit.click();
            else await page.keyboard.press(press);
            await waitForWalletCalls(page, "eth_sendTransaction", sent + 1);
            const requests = await sends(page);
            assert.equal(requests.length, sent + 1);
            const tx = requests[sent].params[0];
            assert.equal(tx.from.toLowerCase(), TEST_ACCOUNT.toLowerCase());
            assert.equal(tx.to.toLowerCase(), config.contractAddresses.v1.marketplace.toLowerCase());
            assert.equal(tx.data, marketIface.encodeFunctionData(
                "editListing", [NFT, 1, 0, ethers.utils.parseUnits("7", config.tokens.wvc.decimals), 2, 3]
            ));
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });
}

const editCheckKey = callKey("marketplace", "getListing", [NFT, 1, 0],
    [[config.tokens.usdt.address, 1, TEST_ACCOUNT, 3]]);

async function editDuringRemoval({ smallerCount = false, failedRetry } = {}) {
    const { page, context, errors } = await openNft();
    try {
        await ownerReady(page);
        await holdRead(page, "eth_getTransactionReceipt");
        await listingsRegion(page).getByRole("button", { name: "Delist" }).click();
        await page.waitForFunction(() => window.readStarted);
        await page.evaluate(() => { window.finishReceipt = window.releaseRead; });
        await openModal(page, /^Edit$/);
        const modal = modalBody(page);
        const price = modal.locator('[name="price"]');
        await modal.getByLabel("Edit Price").check();
        await price.fill("7");
        await holdRead(page, editCheckKey);
        const action = footerButton(page);
        await action.click();
        await walletRead(page, editCheckKey);

        const ended = nftPageAnswers({
            balances: { [TEST_ACCOUNT]: 5 },
            listings: smallerCount ? [] : [
                { paymentToken: "usdt", price: "0", seller: ethers.constants.AddressZero, amount: 0 },
            ],
        });
        await setAnswers(page, failedRetry ? { ...ended, [balanceKey]: "0x" } : ended);
        await page.evaluate(() => window.finishReceipt());
        if (failedRetry) {
            await waitForTextMatch(modal, /listing is no longer available/i);
            await waitForTextMatch(modal, /Your balance could not be read/);
        } else {
            await page.getByText("Not listed: 5", { exact: true }).waitFor();
        }
        await releaseRead(page);
        await page.waitForFunction(() =>
            window.__walletCalls.filter((call) => call.method === "eth_sendTransaction").length > 1 ||
            document.querySelector('.modal-card-body input[name="price"]:not([readonly])')
        );
        assert.equal((await sends(page)).length, 1, "only the earlier Delist was sent");
        assert.equal(await price.inputValue(), "7");
        assert.match(await modal.innerText(), /listing is no longer available/i);
        assert.equal(await action.isDisabled(), true);

        if (failedRetry) {
            // Recover the balance but withhold the result for this listing.
            const rowKey = callKey("marketplace", "listings", [NFT, 1, 0],
                [config.tokens.usdt.address, 1, TEST_ACCOUNT, 3]);
            const key = failedRetry === "count" ? countKey : rowKey;
            const state = async () => ({
                disabled: await action.isDisabled(),
                removed: /listing is no longer available/i.test(await modal.innerText()),
            });
            await setAnswers(page, ownerFixture());
            await retryByKeyboard(page, modal, key, "0x");
            const during = await state();
            await page.evaluate(() => window.__finishListing());
            await waitForTextMatch(modal, /Listings could not be read/);
            const after = await state();
            const unavailable = { disabled: true, removed: true };
            assert.deepEqual({ during, after }, { during: unavailable, after: unavailable },
                "an unavailable read cannot reinstate an ended offer");
            assert.equal(await price.inputValue(), "7");
            assert.equal((await sends(page)).length, 1);

            // Only a matching row can confirm the offer again.
            await setAnswers(page, ownerFixture());
            await modal.getByRole("button", { name: /Check again/ }).click();
            await waitForTextMatch(modal, /Current listing: 3 for/);
            await waitUntil(() => action.isEnabled(), { label: "offer confirmed again" });
            assert.equal(await price.inputValue(), "7");
            assert.equal((await sends(page)).length, 1);
        }
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
}

test("a confirmed removal stops a pending price edit and keeps its draft", { skip: !hasBuild },
    () => editDuringRemoval());

for (const [evidence, smallerCount, failedRetry] of [
    ["ended row", false, "count"],
    ["smaller count", true, "count"],
    ["ended row", false, "row"],
]) {
    test("Edit retains a confirmed removal after a failed " + failedRetry + " retry (" + evidence + ")",
        { skip: !hasBuild }, () => editDuringRemoval({ smallerCount, failedRetry }));
}

test("a price-only Edit survives a balance arriving during the final check", { skip: !hasBuild }, async () => {
    const answers = ownerFixture();
    const { page, context } = await openNft({ ...answers, [balanceKey]: "0x" });
    try {
        await walletRead(page, balanceKey);
        await openModal(page, /^Edit$/);
        const modal = modalBody(page);
        await waitForTextMatch(modal, /Your balance could not be read/);
        await retryByKeyboard(page, modal, balanceKey, answers[balanceKey]);
        await holdRead(page, editCheckKey);
        await modal.getByLabel("Edit Price").check();
        await modal.locator('[name="price"]').fill("7");
        const edit = footerButton(page);
        await edit.click();
        await page.waitForFunction(() => window.readStarted);
        await page.evaluate(() => window.__finishListing());
        await page.getByText("Not listed: 2", { exact: true }).waitFor();
        await releaseRead(page);
        await page.waitForFunction(() =>
            window.__walletCalls.some((call) => call.method === "eth_sendTransaction") ||
            document.querySelector('.modal-card-foot button[aria-disabled="false"]')
        );
        assert.deepEqual((await sends(page)).map((tx) => tx.params[0].data), [
            marketIface.encodeFunctionData("editListing", [
                NFT, 1, 0, ethers.utils.parseUnits("7", config.tokens.usdt.decimals), -1, -1,
            ]),
        ], "the balance read did not discard the price edit");
    } finally {
        await context.close();
    }
});

test("a quantity Edit interrupted by a balance change explains why and keeps the draft", { skip: !hasBuild }, async () => {
    const { page, context } = await openNft();
    try {
        await ownerReady(page);
        await holdRead(page, "eth_getTransactionReceipt");
        await openModal(page, /^Burn$/);
        await modalBody(page).locator('[name="amount"]').fill("1");
        await footerButton(page).click();
        await page.waitForFunction(() => window.readStarted);
        await page.evaluate(() => { window.finishReceipt = window.releaseRead; });
        await openModal(page, /^Edit$/);
        const modal = modalBody(page);
        await modal.getByLabel("Edit Amount").check();
        const amount = modal.locator('[name="amount"]');
        await amount.fill("2");
        await holdRead(page, editCheckKey);
        await footerButton(page).click();
        await walletRead(page, editCheckKey);
        await setAnswers(page, nftPageAnswers({ balances: { [TEST_ACCOUNT]: 4 },
            listings: [{ paymentToken: "usdt", price: "1.5", seller: TEST_ACCOUNT, amount: 3 }] }));
        await page.evaluate(() => window.finishReceipt());
        await waitForTextMatch(modal, /Balance: 4/);
        await page.getByText("Not listed: 1", { exact: true }).waitFor();
        await releaseRead(page);
        await waitUntil(async () => !(await modal.isVisible()) || await footerButton(page).isEnabled(),
            { label: "quantity check ended" });
        assert.equal((await sends(page)).length, 1, "only the earlier burn was sent");
        assert.match(await modal.innerText(), /balance.*changed.*try again/i);
        assert.equal(await amount.inputValue(), "2");
        await footerButton(page).click();
        await waitForWalletCalls(page, "eth_sendTransaction", 2);
        assert.equal((await sends(page))[1].params[0].data, marketIface.encodeFunctionData(
            "editListing", [NFT, 1, 0, ethers.utils.parseUnits("1.5", config.tokens.usdt.decimals), 2, 3]
        ));
    } finally {
        await context.close();
    }
});

test("a failed final listing check is explained in Edit, which keeps the draft for another try", { skip: !hasBuild }, async () => {
    const answers = ownerFixture();
    const { page, context, errors } = await openNft(answers);
    try {
        await ownerReady(page);
        await openModal(page, /^Edit$/);
        const modal = modalBody(page);
        await modal.getByLabel("Edit Price").check();
        const price = modal.locator('[name="price"]');
        await price.fill("7");
        await setAnswers(page, { [editCheckKey]: "0x" });
        await footerButton(page).click();
        await waitForTextMatch(
            modal.getByRole("alert"),
            /Could not check the listing before editing: The network gave no usable answer\./
        );
        // The button is back once the whole submission is over, any send included.
        await waitUntil(() => footerButton(page).isEnabled(), {
            label: "the end of the failed check",
        });
        assert.equal(await price.inputValue(), "7");
        assert.deepEqual(await sends(page), []);

        await setAnswers(page, { [editCheckKey]: answers[editCheckKey] });
        await footerButton(page).click();
        await waitForWalletCalls(page, "eth_sendTransaction", 1);
        assert.deepEqual((await sends(page)).map((tx) => tx.params[0].data), [
            marketIface.encodeFunctionData("editListing", [
                NFT, 1, 0, ethers.utils.parseUnits("7", config.tokens.usdt.decimals), -1, -1,
            ]),
        ]);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("closing Edit during the final listing read cancels the submission", { skip: !hasBuild }, async () => {
    const { page, context } = await openNft();
    try {
        await ownerReady(page);
        await holdRead(page, editCheckKey);
        await openModal(page, /^Edit$/);
        await modalBody(page).getByLabel("Edit Price").check();
        await modalBody(page).locator('[name="price"]').fill("7");
        await footerButton(page).click();
        await page.waitForFunction(() => window.readStarted);
        assert.equal(await modalBody(page).isVisible(), true, "can dismiss while checking");
        await page.keyboard.press("Escape");
        await modalBody(page).waitFor({ state: "detached" });
        await releaseRead(page);
        assert.deepEqual(await sends(page), []);
    } finally {
        await context.close();
    }
});

test("a combined edit keeps its quantity until recovery or an explicit untick", { skip: !hasBuild }, async () => {
    const { page, context } = await openNft();
    try {
        await ownerReady(page);
        // Mining an earlier operation refreshes this page while Edit is open.
        await holdRead(page, "eth_getTransactionReceipt");
        await openModal(page, /^Burn$/);
        await modalBody(page).locator('[name="amount"]').fill("1");
        await footerButton(page).click();
        await page.waitForFunction(() => window.readStarted);
        await openModal(page, /^Edit$/);
        const modal = modalBody(page);
        const amount = modal.locator('[name="amount"]');
        const price = modal.locator('[name="price"]');
        await modal.getByLabel("Edit Amount").check();
        await amount.fill("2");
        await modal.getByLabel("Edit Price").check();
        await price.fill("7");
        // Keep the edited row visible even on the old page. Only the
        // second row fails, so dropping the amount is distinct from closing.
        const { answers, second } = twoListings();
        await setAnswers(page, { [countKey]: answers[countKey], [second]: "0x" });
        await releaseRead(page);
        await waitUntil(async () => !(await modal.isVisible()) || /could not be read/i.test(await modal.innerText()),
            { label: "post-transaction refresh" });
        assert.equal(await amount.isVisible(), true, "the quantity stays mounted");
        assert.equal(await amount.inputValue(), "2");
        assert.equal(await price.inputValue(), "7");
        assert.equal(await footerButton(page).isDisabled(), true);
        await modal.getByLabel("Edit Amount").uncheck();
        await waitUntil(async () => !(await footerButton(page).isDisabled()), { label: "explicit price-only edit" });
        assert.equal((await sends(page)).length, 1);
    } finally {
        await context.close();
    }
});

test("retry completion respects focus moved to a typed amount", { skip: !hasBuild }, async () => {
    const { answers, second } = twoListings();
    const { page, context } = await openNft({ ...answers, [second]: "0x" });
    try {
        await walletRead(page, second);
        await openModal(page, /^Gift$/);
        const modal = modalBody(page);
        await retryByKeyboard(page, modal, second, answers[second]);
        const amount = modal.locator('[name="amount"]');
        await amount.fill("3");
        await page.evaluate(() => window.__finishListing());
        await waitForTextMatch(modal, /Available \(not listed\) balance: 0/);
        assert.equal(await amount.evaluate((el) => el === document.activeElement), true);
        assert.equal(await amount.inputValue(), "3");
    } finally {
        await context.close();
    }
});

test("List announces a failed read after mounting and names both retry controls", { skip: !hasBuild }, async () => {
    const { answers, second } = twoListings();
    const approval = callKey("text", "isApprovedForAll", [TEST_ACCOUNT, config.contractAddresses.v1.marketplace], [true]);
    const { page, context } = await openNft({ ...answers, [second]: "0x", [approval]: "0x" });
    try {
        await walletRead(page, second);
        await walletRead(page, approval);
        await page.evaluate(() => {
            new MutationObserver(() => {
                const regions = [...document.querySelectorAll('[role="dialog"] [role="status"]')];
                if (regions.length) window.firstStatuses ??= regions.map((region) => region.textContent);
            }).observe(document.body, { childList: true, subtree: true });
        });
        await openModal(page, /^List$/);
        await waitForTextMatch(footerButton(page), /^Check again$/);
        const dialog = page.getByRole("dialog");
        // One region speaks for the fees, the other for the listings.
        await dialog.getByRole("status").filter({ hasText: /could not be read/i }).waitFor({ state: "attached" });
        assert.deepEqual({
            initial: await page.evaluate(() => window.firstStatuses),
            listings: await dialog.getByRole("button", { name: /Check again.*listings/i }).count(),
            approval: await dialog.getByRole("button", { name: /Check again.*approval/i }).count(),
        }, { initial: ["", ""], listings: 1, approval: 1 });
    } finally {
        await context.close();
    }
});

for (const condition of ["disconnect", "switch"]) {
    test("vault ownership follows a wallet " + condition, { skip: !hasBuild }, async () => {
        const answers = chainAnswers([
            { to: "text", fn: "lastTokenId", returns: [2] },
            { to: "image", fn: "lastTokenId", returns: [0] },
            { to: "text", fn: "authorOf", returns: [TEST_ACCOUNT] },
            { to: "text", fn: "uri", returns: ["data:text/plain,Hello"] },
            ...[TEST_ACCOUNT, STRANGER, RECIPIENT].flatMap((account) =>
                [1, 2].map((id) => ({ to: "text", fn: "balanceOf", args: [account, id],
                    returns: [id === (account === RECIPIENT ? 2 : 1) ? 1 : 0] }))
            ),
        ]);
        const context = await browser.newContext();
        try {
            const page = await context.newPage();
            await installMockWallet(page, { chain: { answers, blockNumber: BLOCK } });
            await routeOffline(page, origin, { rpc: { eth_call: (body) => answerCall(answers, body) } });
            await page.goto(origin + "/vault/", { waitUntil: "domcontentloaded" });
            await connectWallet(page);
            const card = (id) => page.getByRole("link", { name: "View text NFT #" + id });
            await card(1).waitFor();
            if (condition === "disconnect") {
                await changeAccount(page, null);
                await page.locator(".vinunft-wallet__status.is-connected").first().waitFor({ state: "hidden" });
                assert.equal(await card(1).count(), 0);
                assert.match(await bodyText(page), /Connect a wallet to view owned NFTs/);
            } else {
                await holdRead(page, callKey("text", "balanceOf", [STRANGER, 1], [1]));
                await changeAccount(page, STRANGER);
                await page.waitForFunction(() => window.readStarted);
                await changeAccount(page, RECIPIENT);
                await card(2).waitFor();
                await releaseRead(page);
                assert.equal(await card(1).count(), 0);
                assert.equal(await card(2).count(), 1);
            }
        } finally {
            await context.close();
        }
    });
}

for (const action of ["Edit", "Gift", "Burn"]) {
    test(action + " keeps the draft when the same wallet cannot confirm its address", { skip: !hasBuild }, async () => {
        const { answers, second } = twoListings();
        const { page, context } = await openNft({ ...answers, [second]: "0x" });
        try {
            await walletRead(page, second);
            await openModal(page, new RegExp("^" + action + "$"));
            const modal = modalBody(page);
            if (action === "Edit") await modal.getByLabel("Edit Price").check();
            if (action === "Gift") await modal.locator('[name="to"]').fill(RECIPIENT);
            const input = modal.locator(action === "Edit" ? '[name="price"]' : '[name="amount"]');
            await input.fill("2");
            await page.evaluate(() => (window.__walletErrors = { eth_accounts: true }));
            await setAnswers(page, answers);
            const retry = modal.getByRole("button", { name: /Check again/ });
            await retry.click();
            await waitUntil(async () => !await modal.isVisible() ||
                /wallet address could not be read/i.test(await modal.innerText()),
                { label: "wallet lookup failure", timeout: 5000 });
            assert.equal(await modal.isVisible(), true, "draft remains open");
            assert.equal(await input.inputValue(), "2");
            assert.equal(await (action === "Edit" ? modal.getByLabel("Edit Amount") : footerButton(page)).isDisabled(), true);
            await page.evaluate(() => (window.__walletErrors = {}));
            await retry.click();
            await waitForTextMatch(modal, /Available \(not listed\) balance:/);
            assert.equal(await input.inputValue(), "2");
            if (action === "Gift") assert.equal(await modal.locator('[name="to"]').inputValue(), RECIPIENT);
            assert.equal(await footerButton(page).isDisabled(), false);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    });
}

test("a missing owner balance ends loading and can be checked again", { skip: !hasBuild }, async () => {
    const { page, context } = await openNft({ ...ownerFixture(), [balanceKey]: "0x" });
    try {
        await walletRead(page, balanceKey);
        const region = listingsRegion(page);
        await waitForTextMatch(region, /balance could not be read/i);
        assert.match(await bodyText(page), /Owned: unavailable/i);
        await setAnswers(page, ownerFixture());
        await region.getByRole("button", { name: /Check again/ }).click();
        await ownerReady(page);
    } finally {
        await context.close();
    }
});

const vaultMetadataURI = `data:application/json;base64,${Buffer.from(
    JSON.stringify({ name: null, description: null })
).toString("base64")}`;
const vaultCardsSelector =
    '.card a[aria-label^="View text NFT #"], .card a[aria-label^="View image NFT #"]';
const balanceSelector = new ethers.utils.Interface([
    "function balanceOf(address,uint256) view returns (uint256)",
]).getSighash("balanceOf");

function vaultFixture(textOwned, imageOwned) {
    const balances = ["text", "image"].flatMap((type) =>
        Array.from({ length: 60 }, (_, index) => ({
            to: type,
            fn: "balanceOf",
            args: [TEST_ACCOUNT, index + 1],
            returns: [(type === "text" ? textOwned : imageOwned).includes(index + 1) ? 1 : 0],
        }))
    );
    return {
        reads: Object.keys(chainAnswers(balances)),
        answers: chainAnswers([
            { to: "text", fn: "lastTokenId", returns: [60] },
            { to: "image", fn: "lastTokenId", returns: [60] },
            ...["text", "image"].flatMap((type) => [
                { to: type, fn: "authorOf", returns: [TEST_ACCOUNT] },
                { to: type, fn: "uri", returns: [vaultMetadataURI] },
            ]),
            ...balances,
        ]),
    };
}

const vaultCards = (page) =>
    page.locator(vaultCardsSelector).evaluateAll((cards) =>
        cards.map((card) => card.getAttribute("aria-label"))
    );

// The wallet can connect before the reader switches. Count both transports
// so an early public read and its wallet repeat cannot look like a single read.
const vaultReads = async (page, publicCalls) =>
    [...publicCalls, ...(await walletCalls(page))].flatMap((call) => {
        const target = String(call.params?.[0]?.to ?? "").toLowerCase();
        const data = String(call.params?.[0]?.data ?? "").toLowerCase();
        return call.method === "eth_call" && data.startsWith(balanceSelector)
            ? [`${target}:${data}`]
            : [];
    });

async function openVault(page, answers, hold) {
    const publicCalls = [];
    await installMockWallet(page, { chain: { answers, blockNumber: BLOCK } });
    await routeOffline(page, origin, {
        rpc: {
            eth_call: (body) => {
                publicCalls.push(body);
                return answerCall(answers, body);
            },
        },
    });
    await page.goto(origin + "/vault/", { waitUntil: "domcontentloaded" });
    if (hold) await holdRead(page, hold);
    await connectWallet(page);
    return publicCalls;
}

const singleCard = () => ({
    ...nftPageAnswers({ balances: { [TEST_ACCOUNT]: 1, [STRANGER]: 0 } }),
    ...chainAnswers([
        { to: "text", fn: "lastTokenId", returns: [1] },
        { to: "image", fn: "lastTokenId", returns: [0] },
    ]),
});

for (const delayed of [false, true]) {
    test("a fresh card reader restores the preview" + (delayed ? " before an older error arrives" : ""),
        { skip: !hasBuild }, async () => {
            const context = await browser.newContext();
            try {
                // The home grid keeps each card mounted across reader changes.
                const page = await context.newPage();
                const creator = callKey("text", "authorOf", [1], [TEST_ACCOUNT]);
                const otherUri = callKey("text", "uri", [2], [""]);
                const metadata = Buffer.from(JSON.stringify({
                    name: "Reader card", text_uri: "data:text/plain,Recovered preview",
                })).toString("base64");
                const answers = {
                    ...singleCard(),
                    ...chainAnswers([
                        { to: "text", fn: "lastTokenId", returns: [delayed ? 2 : 1] },
                        { to: "text", fn: "uri", args: [1], returns: ["data:application/json;base64," + metadata] },
                        { to: "text", fn: "authorOf", args: [2], returns: [TEST_ACCOUNT] },
                        { to: "text", fn: "uri", args: [2], returns: [vaultMetadataURI] },
                    ]),
                };
                const publicReads = { ...answers, [creator]: "0x" };
                const wallet = { ...publicReads };
                if (delayed) wallet[otherUri] = "0x";
                await installMockWallet(page, { chain: { answers: wallet } });
                await routeOffline(page, origin, { rpc: { eth_call: (body) => answerCall(publicReads, body) } });
                await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
                const card = page.locator(".card", {
                    has: page.getByRole("link", { name: "View Reader card" }),
                });
                const preview = card.getByText("Recovered preview", { exact: true });
                const failure = card.getByText("Creator unavailable, media not checked", { exact: true });
                await failure.waitFor();
                if (delayed) await holdRead(page, creator);
                await connectWallet(page);
                await walletRead(page, creator);
                const banner = page.locator(".standard-error-body");
                await banner.waitFor();
                if (delayed) {
                    await page.waitForFunction(() => window.readStarted);
                    await walletRead(page, otherUri);
                }
                assert.equal(await preview.count(), 0, "no preview before confirming the creator");
                const message = await banner.innerText();
                if (delayed) {
                    publicReads[creator] = answers[creator];
                    await changeAccount(page, null);
                } else {
                    await setAnswers(page, answers);
                    await changeAccount(page, STRANGER);
                }
                await waitForTextMatch(card.locator(".nft-card__author"), /by\s/);
                if (delayed) await releaseRead(page);
                assert.equal(await failure.count(), 0, "the recovered card dropped its creator error");
                await preview.waitFor();
                if (delayed) {
                    assert.equal(await banner.innerText(), message, "another card's URI error stays");
                    await page.locator(".card", {
                        has: page.getByRole("link", { name: "View text NFT #2" }),
                    }).getByText("No media").waitFor();
                } else {
                    assert.equal(await banner.count(), 0, "the recovered creator's own error cleared");
                }
            } finally {
                await context.close();
            }
        });
}

for (const next of ["switch", "disconnect"]) {
    const leaveVaultAccount = async (page) => {
        await changeAccount(page, next === "switch" ? STRANGER : null);
        await page.getByText(next === "switch" ? "That's all folks!" :
            "Connect a wallet to view owned NFTs", { exact: true }).waitFor();
        await page.locator(vaultCardsSelector).first().waitFor({ state: "detached" });
    };

    test("a vault " + next + " clears the previous ownership error", { skip: !hasBuild }, async () => {
        const context = await browser.newContext();
        try {
            const page = await context.newPage();
            await openVault(page, { ...singleCard(), [balanceKey]: "0x" });
            await page.getByRole("button", { name: "Check ownership again" }).waitFor();
            const error = page.locator(".standard-error-body");
            await error.waitFor();
            await leaveVaultAccount(page);
            assert.equal(await error.count(), 0, "the old ownership error is gone");
        } finally {
            await context.close();
        }
    });

    for (const method of ["uri", "authorOf"]) {
        test("a late card " + method + " error after a vault " + next + " is ignored", { skip: !hasBuild }, async () => {
            const context = await browser.newContext();
            try {
                const page = await context.newPage();
                const key = callKey("text", method, [1], [method === "uri" ? "" : TEST_ACCOUNT]);
                await openVault(page, { ...singleCard(), [key]: "0x" }, key);
                await page.waitForFunction(() => window.readStarted);
                await page.getByRole("link", { name: "View text NFT #1" }).waitFor();
                await leaveVaultAccount(page);
                await releaseRead(page);
                const appeared = await page.locator(".standard-error-body").waitFor({ timeout: 750 })
                    .then(() => true, (error) => {
                        if (error.name !== "TimeoutError") throw error;
                        return false;
                    });
                assert.equal(appeared, false, "the removed card published an error");
            } finally {
                await context.close();
            }
        });
    }
}

test("a vault retry and switch leave a newer card error alone", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        const { answers } = vaultFixture([60], []);
        const balance = callKey("text", "balanceOf", [TEST_ACCOUNT, 40], [0]);
        const author = callKey("text", "authorOf", [60], [TEST_ACCOUNT]);
        await openVault(page, { ...answers, [balance]: "0x", [author]: "0x" }, author);
        const retry = page.getByRole("button", { name: "Check ownership again" });
        await retry.waitFor();
        const error = page.locator(".standard-error-body");
        await error.waitFor();
        await page.waitForFunction(() => window.readStarted);
        await page.locator(".message.is-danger .delete").click();
        await error.waitFor({ state: "detached" });
        await releaseRead(page);
        await page.getByText("Creator unavailable, media not checked", { exact: true }).waitFor();
        await error.waitFor();
        const message = await error.innerText();
        await setAnswers(page, answers);
        await retry.click();
        await page.getByText("That's all folks!", { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")),
            "Owned NFTs", "focus stays by the cards when the retry button goes");
        assert.equal(await error.textContent({ timeout: 1500 }).catch(() => null), message);
        await changeAccount(page, null);
        await page.getByText("Connect a wallet to view owned NFTs", { exact: true }).waitFor();
        assert.equal(await error.innerText(), message);
    } finally {
        await context.close();
    }
});

test("scrolling while a sparse vault batch is pending does not restart its reads", { skip: !hasBuild }, async () => {
    // The first twelve cards are enough to scroll, but not enough to stop
    // the automatic scan. The second twelve would stop it without the scroll.
    const owned = [60, 40].flatMap((last) =>
        Array.from({ length: 12 }, (_, i) => last - i)
    );
    const { answers, reads } = vaultFixture([...owned, 1], []);
    const context = await browser.newContext({ viewport: { width: 1280, height: 500 } });
    try {
        const page = await context.newPage();
        const held = callKey("text", "balanceOf", [TEST_ACCOUNT, 40], [1]);
        const publicCalls = await openVault(page, answers, held);
        await page.waitForFunction(() => window.readStarted);
        assert.equal((await vaultCards(page)).length, 12);
        await page.mouse.wheel(0, 100000);
        await page.waitForFunction(() =>
            window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1
        );
        await releaseRead(page);
        await page.getByText("That's all folks!", { exact: true }).waitFor();
        assert.deepEqual(await vaultCards(page), [...owned, 1].map((id) => `View text NFT #${id}`));
        const calls = await vaultReads(page, publicCalls);
        assert.equal(calls.length, reads.length, `${calls.length} reads for ${new Set(calls).size} IDs`);
        assert.deepEqual(calls.sort(), reads.sort());
    } finally {
        await context.close();
    }
});

test("the vault starts once after a delayed wallet network check and returns to the public reader", { skip: !hasBuild }, async () => {
    const all = Array.from({ length: 60 }, (_, i) => i + 1);
    const { answers } = vaultFixture(all, all);
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        const publicCalls = await openVault(page, answers, "eth_chainId");
        await page.waitForFunction(() => window.readStarted);
        // On the old page the public scan can finish before the network
        // check. On the new page the pending state is visible instead.
        const batchReady = () => page.waitForFunction(
            (selector) => document.querySelectorAll(selector).length === 40,
            vaultCardsSelector
        );
        await page.waitForFunction((selector) =>
            document.body.innerText.includes("Checking wallet network") ||
            document.querySelectorAll(selector).length === 40, vaultCardsSelector
        );
        await releaseRead(page);
        await walletRead(page, callKey("text", "balanceOf", [TEST_ACCOUNT, 60], [1]));
        await batchReady();
        const first = await vaultReads(page, publicCalls);
        assert.equal(first.length, 40, `${first.length} reads for ${new Set(first).size} IDs`);
        assert.equal(new Set(first).size, 40);
        assert.equal((await vaultReads(page, [])).length, 40);

        // A later provider whose network cannot be confirmed must use the
        // public reader. Keep the old wallet's ownership out while it waits.
        await page.evaluate(() => {
            const wallet = window.ethereum;
            const request = wallet.request.bind(wallet);
            const held = new Promise((resolve) => (window.resumeNetwork = resolve));
            wallet.request = async (args) => {
                if (["eth_chainId", "net_version"].includes(args.method)) {
                    await held;
                    throw Object.assign(new Error("Network unavailable"), { code: -32603 });
                }
                return request(args);
            };
        });
        await changeAccount(page, TEST_ACCOUNT);
        await page.getByText(/Checking wallet network/).waitFor();
        assert.deepEqual(await vaultCards(page), []);
        await page.evaluate(() => window.resumeNetwork());
        await batchReady();
        assert.equal((await vaultReads(page, [])).length, 40, "no more reads through the old wallet");
        assert.deepEqual((await vaultReads(page, publicCalls)).sort(), [...first, ...first].sort());
    } finally {
        await context.close();
    }
});

test(
    "vault scrolls 40, 80 and 120 cards in order, and scans sparse and empty ownership once",
    { skip: !hasBuild },
    async () => {
        const all = Array.from({ length: 60 }, (_, i) => i + 1);
        for (const [textOwned, imageOwned] of [
            [all, all],
            [[60, 1], [2]],
            [[], []],
        ]) {
            const { answers, reads } = vaultFixture(textOwned, imageOwned);
            const context = await browser.newContext();
            try {
                const page = await context.newPage();
                const publicCalls = await openVault(page, answers);
                const expected = Array.from({ length: 60 }, (_, i) => 60 - i).flatMap((id) => [
                    ...(textOwned.includes(id) ? [`View text NFT #${id}`] : []),
                    ...(imageOwned.includes(id) ? [`View image NFT #${id}`] : []),
                ]);
                if (expected.length === 120) {
                    for (const count of [40, 80, 120]) {
                        await page.waitForFunction(
                            ([target, selector]) => document.querySelectorAll(selector).length >= target,
                            [count, vaultCardsSelector]
                        );
                        assert.deepEqual(await vaultCards(page), expected.slice(0, count));
                        if (count < expected.length) await page.mouse.wheel(0, 100000);
                    }
                }
                await page.getByText("That's all folks!", { exact: true }).waitFor();
                assert.deepEqual(await vaultCards(page), expected);
                const calls = await vaultReads(page, publicCalls);
                assert.equal(calls.length, reads.length,
                    `${calls.length} balance reads for ${new Set(calls).size} distinct IDs`);
                assert.deepEqual(calls.sort(), reads.sort());
            } finally {
                await context.close();
            }
        }
    }
);

test("vault retries a later batch without losing or reading earlier cards again", { skip: !hasBuild }, async () => {
    const answers = chainAnswers([
        { to: "text", fn: "lastTokenId", returns: [21] },
        { to: "image", fn: "lastTokenId", returns: [0] },
        { to: "text", fn: "authorOf", returns: [TEST_ACCOUNT] },
        { to: "text", fn: "uri", returns: ["data:text/plain,Hello"] },
        ...Array.from({ length: 21 }, (_, i) => ({
            to: "text", fn: "balanceOf", args: [TEST_ACCOUNT, i + 1], returns: [i === 0 || i === 20 ? 1 : 0],
        })),
    ]);
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        await installMockWallet(page, { chain: { answers: { ...answers, [balanceKey]: "0x" }, blockNumber: BLOCK } });
        await routeOffline(page, origin, { rpc: { eth_call: (body) => answerCall(answers, body) } });
        await page.goto(origin + "/vault/", { waitUntil: "domcontentloaded" });
        await connectWallet(page);
        await walletRead(page, balanceKey);
        const retry = page.getByRole("button", { name: /Check ownership again/ });
        await retry.waitFor();
        const first = page.getByRole("link", { name: "View text NFT #21" });
        assert.equal(await first.count(), 1, "the earlier card stays visible");
        const data = callKey("text", "balanceOf", [TEST_ACCOUNT, 21], [1]).split(":")[1];
        const earlier = async () => (await walletCalls(page)).filter((call) => call.params?.[0]?.data === data).length;
        const before = await earlier();
        assert.ok(before > 0);
        await setAnswers(page, answers);
        await retry.click();
        await page.getByRole("link", { name: "View text NFT #1" }).waitFor();
        assert.equal(await first.count(), 1);
        assert.equal(await earlier(), before);
    } finally {
        await context.close();
    }
});

test("metadata can finish on the third gateway after two slow bodies", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        const answers = nftPageAnswers({ uri: "ipfs://QmSlowMetadata" });
        await routeOffline(page, origin, { rpc: { eth_call: (body) => answerCall(answers, body) } });
        await page.addInitScript(() => {
            const original = window.fetch;
            const later = window.setTimeout;
            window.gatewayAttempts = 0;
            // Headers arrive immediately. Each body takes 8 of its 10 seconds,
            // scaled down together with the previous outer 20-second timer.
            window.setTimeout = (fn, ms, ...args) =>
                later(fn, window.gatewayAttempts && [10000, 20000].includes(ms) ? ms / 10 : ms, ...args);
            window.fetch = (url, options) => {
                if (!String(url).includes("QmSlowMetadata")) return original(url, options);
                const attempt = ++window.gatewayAttempts;
                const body = new ReadableStream({
                    start(controller) {
                        later(() => {
                            controller.enqueue(new TextEncoder().encode(
                                attempt === 3 ? JSON.stringify({ name: "Third gateway", description: "Recovered" }) : "Invalid JSON"
                            ));
                            controller.close();
                        }, 800);
                    },
                });
                return Promise.resolve(new Response(body, { headers: { "content-type": "application/json" } }));
            };
        });
        await page.goto(origin + "/nft/?type=text&id=1", { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => window.gatewayAttempts === 3);
        await waitForTextMatch(page.locator("h1.title").last(), /Third gateway|Metadata unavailable/);
        assert.match(await bodyText(page), /Third gateway/);
    } finally {
        await context.close();
    }
});

test("a queued history date keeps the public reader's own transport limit", { skip: !hasBuild }, async () => {
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        const answers = ownerFixture();
        const mint = rawLog("text", NFT, "TransferSingle",
            [TEST_ACCOUNT, ethers.constants.AddressZero, TEST_ACCOUNT, 1, 5], Number(BLOCK));
        await routeOffline(page, origin, { rpc: {
            eth_blockNumber: BLOCK,
            eth_call: (body) => answerCall(answers, body),
            eth_getLogs: (body) => answerLogs([mint], body),
            eth_getBlockByNumber: async () => {
                await new Promise((resolve) => setTimeout(resolve, 900));
                return {
                    hash: "0x" + "cd".repeat(32), parentHash: "0x" + "ce".repeat(32),
                    number: BLOCK, timestamp: "0x65000000", nonce: "0x0000000000000000",
                    difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0",
                    miner: ethers.constants.AddressZero, extraData: "0x", transactions: [],
                };
            },
        } });
        await page.goto(origin + "/nft/?type=text&id=1", { waitUntil: "domcontentloaded" });
        await waitForTextMatch(page.locator("body"), /5\s*×/);
        await page.evaluate(() => {
            const later = window.setTimeout;
            window.setTimeout = (fn, ms, ...args) => later(fn, ms === 20000 ? 300 : ms, ...args);
        });
        await page.getByRole("tab", { name: "History" }).click();
        const row = page.locator(".mb-4").filter({ has: page.getByText("MINT", { exact: true }) }).last();
        await waitForTextMatch(row, /AGO|BLOCK \d+/);
        assert.match(await row.innerText(), /AGO/);
    } finally {
        await context.close();
    }
});
