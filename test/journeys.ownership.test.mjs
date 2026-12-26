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
    nftPageAnswers,
    appConfig as config,
    TEST_ACCOUNT,
} from "./helpers/browserHarness.mjs";

const NFT = config.contractAddresses.v1.text;
const nftIface = new ethers.utils.Interface([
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

// Amounts are uint256: from 2^53 up `toNumber()` throws, a BigInt mixed with a
// Number throws, and React renders a bare BigInt as nothing.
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
            if (["List", "Edit"].includes(action)) cases.push(["1.5", "3"]);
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
                        if (quantity === "1.5") {
                            await waitForTextMatch(
                                page.locator(".Toastify__toast").first(),
                                /failed/i
                            );
                            assert.deepEqual(await estimates(), []);
                        } else {
                            await waitForWalletCalls(
                                page,
                                "eth_estimateGas",
                                1,
                                { timeout: 8000 }
                            );
                            const n =
                                quantity === limit ? limit : Number(quantity);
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
                        }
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
    "the owners and history tabs show a mint of more than 2^53 exactly",
    { skip: !hasBuild },
    async () => {
        const iface = new ethers.utils.Interface([
            "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
        ]);
        const mint = {
            address: NFT,
            ...iface.encodeEventLog(iface.getEvent("TransferSingle"), [
                TEST_ACCOUNT,
                ethers.constants.AddressZero,
                TEST_ACCOUNT,
                1,
                LARGE,
            ]),
            blockNumber: "0x2218e8",
            blockHash: `0x${"1".repeat(64)}`,
            transactionHash: `0x${"2".repeat(64)}`,
            transactionIndex: "0x0",
            logIndex: "0x0",
            removed: false,
        };
        // A node returns only what the filter asked for. Answering every query
        // with this log would count the mint once per query.
        const getLogs = ({ params: [filter] }) => {
            const wanted = (filter.topics ?? []).every(
                (topic, i) =>
                    topic === null ||
                    [topic]
                        .flat()
                        .some(
                            (t) =>
                                t.toLowerCase() ===
                                mint.topics[i]?.toLowerCase()
                        )
            );
            const inRange =
                Number(filter.fromBlock) <= Number(mint.blockNumber) &&
                Number(mint.blockNumber) <= Number(filter.toBlock);
            return filter.address.toLowerCase() === NFT.toLowerCase() &&
                wanted &&
                inRange
                ? [mint]
                : [];
        };

        const answers = nftPageAnswers({ totalSupply: LARGE });
        const context = await browser.newContext();
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        try {
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_getLogs: getLogs,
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
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);
