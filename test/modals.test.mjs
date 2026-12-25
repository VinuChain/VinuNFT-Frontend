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
    openModal,
    footerButton,
    waitForTextMatch,
    chainReceipt,
    answerCall,
    nftPageAnswers,
    BLOCK,
    TEST_ACCOUNT,
} from "./helpers/browserHarness.mjs";

/**
 * The six modals, as a keyboard and a screen reader meet them, and at the
 * width most owners will meet them.
 *
 * A modal is the only place in this product where a signature is authorised, so
 * "the dialog is announced, focus goes in, stays in, and comes back" is not
 * decoration. Driven through the real openers rather than by injecting markup:
 * a shell that is never mounted proves nothing.
 */
const PHONE = { width: 375, height: 667 };

useBrowser();

const ownerAnswers = () =>
    nftPageAnswers({
        balances: { [TEST_ACCOUNT]: 5 },
        approvals: { [TEST_ACCOUNT]: true },
    });

// Five owned, three of them on the account's own listing: enough state for
// List and Edit to both be offered on the one page.
const listedAnswers = () =>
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

// A stranger's listing: Listings.js splits on seller === walletAddress, so
// nobody is offered Buy on their own listing.
const OTHER_SELLER = ethers.utils.getAddress(
    "0x00000000000000000000000000000000000d1ea5"
);
const sellerAnswers = () =>
    nftPageAnswers({
        listings: [
            {
                paymentToken: "wvc",
                price: "3.125",
                seller: OTHER_SELLER,
                amount: 4,
            },
        ],
        balances: { [OTHER_SELLER]: 10, [TEST_ACCOUNT]: 0 },
        approvals: { [OTHER_SELLER]: true },
    });

/**
 * Every modal opens the same way: click the one control that offers it.
 * Returns that control, because focus return is asserted against it.
 */
const byButton = (label) => async (page) => {
    const trigger = page.locator("button", { hasText: label }).first();
    await trigger.click();
    return trigger;
};

const MODALS = [
    {
        label: "Mint confirmation",
        route: "/mint/",
        answers: () => ({}),
        open: byButton(/^Mint$/),
    },
    {
        label: "Gift",
        route: "/nft/?type=text&id=1",
        answers: ownerAnswers,
        open: byButton(/^Gift$/),
    },
    {
        label: "Burn",
        route: "/nft/?type=text&id=1",
        answers: ownerAnswers,
        open: byButton(/^Burn$/),
    },
    {
        label: "List",
        route: "/nft/?type=text&id=1",
        answers: listedAnswers,
        open: byButton(/^List$/),
    },
    {
        label: "Buy",
        route: "/nft/?type=text&id=1",
        // A listing by someone else: nobody is offered their own listing.
        answers: sellerAnswers,
        open: byButton(/^Buy$/),
    },
    {
        label: "Edit listing",
        route: "/nft/?type=text&id=1",
        answers: listedAnswers,
        open: byButton(/^Edit$/),
    },
];

async function openRoute({ route, answers }, viewport) {
    const context = await browser.newContext(
        viewport ? { viewport, hasTouch: true, isMobile: true } : {}
    );
    const page = await context.newPage();
    const table = answers();
    await installMockWallet(page, {
        chain: {
            answers: table,
            blockNumber: BLOCK,
            receipt: chainReceipt({ blockNumber: BLOCK }),
        },
    });
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: BLOCK,
            eth_call: (body) => answerCall(table, body),
        },
    });
    await page.goto(`${origin}${route}`, { waitUntil: "domcontentloaded" });
    await connectWallet(page);
    return { page, context };
}

const activeCard = (page) => page.locator(".modal.is-active .modal-card");

/** True while the focused element is inside the open dialog. */
const focusIsInDialog = (page) =>
    page.evaluate(() => {
        const card = document.querySelector(".modal.is-active .modal-card");
        return Boolean(
            card &&
                document.activeElement &&
                card.contains(document.activeElement)
        );
    });

/** Where focus is among the open dialog's enabled controls, or "card". */
const focusedControl = (page) =>
    activeCard(page).evaluate((card) => {
        if (document.activeElement === card) return "card";
        const controls = [
            ...card.querySelectorAll(
                "a[href], button:enabled, input:enabled, select:enabled, textarea:enabled"
            ),
        ];
        const at = controls.indexOf(document.activeElement);
        if (at === 0) return "first";
        return at === controls.length - 1 ? "last" : at;
    });

for (const modal of MODALS) {
    test(
        `${modal.label}: the dialog is announced and takes focus`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openRoute(modal);
            try {
                await modal.open(page);
                // Anti-vacuity: every assertion below is trivially satisfiable on a
                // page with no modal, so prove one was actually mounted first.
                await activeCard(page).waitFor({ state: "visible" });

                assert.equal(
                    await activeCard(page).getAttribute("role"),
                    "dialog"
                );
                assert.equal(
                    await activeCard(page).getAttribute("aria-modal"),
                    "true"
                );

                const labelledBy = await activeCard(page).getAttribute(
                    "aria-labelledby"
                );
                assert.ok(
                    labelledBy,
                    "the dialog must name itself from its own title"
                );
                assert.ok(
                    (
                        await page.locator(`[id="${labelledBy}"]`).textContent()
                    )?.trim(),
                    "aria-labelledby must point at non-empty text"
                );

                assert.ok(
                    await focusIsInDialog(page),
                    "focus must move into the dialog"
                );

                // Every amount, address and price field lives in a dialog, and
                // ValidatedInput used to render its <label> as a bare sibling,
                // so a screen reader announced "edit, blank" for all of them.
                const unnamed = await page.$$eval(
                    ".modal.is-active input:not([type=hidden]), .modal.is-active select, .modal.is-active textarea",
                    (nodes) =>
                        nodes
                            .filter((node) => {
                                const name =
                                    node.labels?.[0]?.textContent?.trim() ||
                                    node.getAttribute("aria-label") ||
                                    node.getAttribute("title");
                                return !name;
                            })
                            .map((node) => node.outerHTML.slice(0, 120))
                );
                assert.deepEqual(
                    unnamed,
                    [],
                    "dialog fields a screen reader cannot name"
                );
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${modal.label}: focus is trapped, Escape closes, focus returns`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openRoute(modal);
            try {
                const trigger = await modal.open(page);
                await activeCard(page).waitFor({ state: "visible" });

                for (let i = 0; i < 12; i++) {
                    await page.keyboard.press("Tab");
                    assert.ok(
                        await focusIsInDialog(page),
                        `focus escaped the dialog after ${i + 1} Tab presses`
                    );
                }
                for (let i = 0; i < 3; i++) {
                    await page.keyboard.press("Shift+Tab");
                    assert.ok(
                        await focusIsInDialog(page),
                        "focus escaped the dialog backwards"
                    );
                }

                // Clicking plain text focuses the card itself, which is not one
                // of its own controls.
                const title = activeCard(page).locator(".modal-card-title");
                await title.click();
                assert.equal(await focusedControl(page), "card");
                await page.keyboard.press("Shift+Tab");
                assert.equal(
                    await focusedControl(page),
                    "last",
                    "Shift+Tab from the card must go to the last control"
                );

                // Chromium goes to the first control by itself and Safari may
                // not, so check that the page handled the key.
                await page.evaluate(() =>
                    document.addEventListener("keydown", (event) => {
                        window.tabHandled = event.defaultPrevented;
                    })
                );
                await title.click();
                await page.keyboard.press("Tab");
                assert.equal(await focusedControl(page), "first");
                assert.equal(
                    await page.evaluate(() => window.tabHandled),
                    true,
                    "Tab from the card must not be left to the browser"
                );

                // Focus that still lands behind the dialog is brought back.
                await trigger.evaluate((node) => node.focus());
                assert.equal(await focusedControl(page), "card");

                await page.keyboard.press("Escape");
                // Escape must close the dialog. It was open a moment ago, so
                // this is a transition to wait for rather than an absence to
                // poll.
                await page
                    .locator(".modal.is-active")
                    .waitFor({ state: "detached" });

                // Returning focus to the opener is what makes a dialog usable
                // without a pointer: otherwise the next Tab starts from the top.
                assert.ok(
                    await trigger.evaluate(
                        (node) => node === document.activeElement
                    ),
                    "focus must return to the control that opened the dialog"
                );
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${modal.label}: closes from the keyboard via its own close control`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openRoute(modal);
            try {
                await modal.open(page);
                await activeCard(page).waitFor({ state: "visible" });

                // Clicking the backdrop is a pointer-only dismissal, so without a
                // close control a keyboard user cannot leave the dialog at all.
                const close = page.getByRole("button", { name: /close/i });
                assert.equal(
                    await close.count(),
                    1,
                    "the dialog needs one close control"
                );
                await close.press("Enter");
                await page
                    .locator(".modal.is-active")
                    .waitFor({ state: "detached" });
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${modal.label}: fits a 375px phone`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openRoute(modal, PHONE);
            try {
                await modal.open(page);
                await activeCard(page).waitFor({ state: "visible" });

                const overflow = await page.evaluate(
                    () =>
                        document.documentElement.scrollWidth -
                        document.documentElement.clientWidth
                );
                assert.ok(
                    overflow <= 2,
                    `the open dialog overflows by ${overflow}px`
                );

                const small = await page.$$eval(
                    ".modal.is-active button, .modal.is-active a[href], .modal.is-active input, .modal.is-active select",
                    (nodes) =>
                        nodes
                            .filter((node) => {
                                const cs = getComputedStyle(node);
                                if (
                                    cs.display === "none" ||
                                    cs.visibility === "hidden"
                                )
                                    return false;
                                const r = node.getBoundingClientRect();
                                if (r.width === 0 || r.height === 0)
                                    return false;
                                return r.width < 24 || r.height < 24;
                            })
                            .map((node) => {
                                const r = node.getBoundingClientRect();
                                return `${node.tagName} '${(
                                    node.textContent ?? ""
                                )
                                    .trim()
                                    .slice(0, 24)}' ${Math.round(
                                    r.width
                                )}x${Math.round(r.height)}`;
                            })
                );
                assert.deepEqual(
                    [...new Set(small)],
                    [],
                    "dialog targets under 24x24"
                );
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "a toast can be used with the mouse while a dialog is open",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openRoute({
            route: "/nft/?type=text&id=1",
            // Not approved yet, so List asks for the approval first.
            answers: () => nftPageAnswers({ balances: { [TEST_ACCOUNT]: 5 } }),
        });
        try {
            await page.evaluate(() => {
                window.__chainState.receipt.status = "0x0";
            });
            await openModal(page, /^List$/);
            await waitForTextMatch(footerButton(page), /Approve Marketplace/);
            await footerButton(page).click();

            const toast = page.locator(".Toastify__toast");
            await waitForTextMatch(toast, /Transaction failed/);
            const link = toast.locator("a");
            const href = await link.getAttribute("href");
            await context.route(href, (route) => route.fulfill({ body: "" }));

            // Focus goes back to the dialog as the mouse goes down. The click
            // has to survive that.
            const [opened] = await Promise.all([
                context.waitForEvent("page"),
                link.click(),
            ]);
            await opened.waitForURL(href);
            await opened.close();

            await toast.getByLabel("Dismiss notification").click();
            await toast.waitFor({ state: "detached" });
            assert.equal(
                await focusedControl(page),
                "card",
                "using the toast must leave the dialog open and focused"
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "a second dialog opened from behind the first one can be used",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openRoute({
            route: "/nft/?type=text&id=1",
            answers: ownerAnswers,
        });
        try {
            const gift = page.locator("button", { hasText: /^Gift$/ }).first();
            await openModal(page, /^List$/);
            // The backdrop stops a mouse here, but not a screen reader's click.
            await gift.evaluate((node) => node.click());

            const recipient = page.locator('.modal input[name="to"]');
            await recipient.focus();
            const focusedName = () =>
                page.evaluate(() => document.activeElement.name);
            assert.equal(await focusedName(), "to");
            await page.keyboard.press("Shift+Tab");
            assert.equal(await focusedName(), "amount");
            await page.keyboard.press("Tab");
            assert.equal(
                await focusedName(),
                "to",
                "the first dialog must not move focus in the second"
            );
        } finally {
            await context.close();
        }
    }
);
