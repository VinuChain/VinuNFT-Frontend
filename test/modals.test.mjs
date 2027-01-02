import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
    sends,
    waitUntil,
    chainReceipt,
    answerCall,
    ifaces,
    nftPageAnswers,
    chainAnswers,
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

/**
 * Take buttons, links and checkboxes out of the dialog's tab order. Safari
 * skips them by default.
 */
const skipControls = (page) =>
    activeCard(page).evaluate((card) => {
        for (const node of card.querySelectorAll(
            'a, button, [type="checkbox"]'
        ))
            node.tabIndex = -1;
    });

/** The focused element, if it is on the page behind the dialog. */
const focusBehind = (page) =>
    page.evaluate(() => {
        const node = document.activeElement;
        return node === document.body || node.closest(".modal.is-active")
            ? null
            : node.outerHTML.slice(0, 120);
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
                const loseFocus = () =>
                    page.evaluate(() => document.activeElement.blur());
                for (const [key, control] of [
                    ["Shift+Tab", "last"],
                    ["Tab", "first"],
                ]) {
                    await title.click();
                    assert.equal(await focusedControl(page), "card");
                    await page.keyboard.press(key);
                    assert.equal(
                        await focusedControl(page),
                        control,
                        `${key} from the card must go to the ${control} control`
                    );

                    await loseFocus();
                    await page.keyboard.press(key);
                    assert.equal(
                        await focusedControl(page),
                        control,
                        `${key} with nothing focused must go into the dialog`
                    );
                }

                await skipControls(page);
                for (const key of ["Tab", "Shift+Tab"]) {
                    for (let i = 0; i < 6; i++) {
                        await page.keyboard.press(key);
                        assert.equal(
                            await focusBehind(page),
                            null,
                            `${key} reached the page behind the dialog`
                        );
                    }
                }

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
    "nothing behind a dialog can take focus until it closes",
    { skip: !hasBuild },
    async () => {
        // The page shows HTML in a frame, which can take focus of its own.
        const metadata = {
            name: "Framed",
            description: "d",
            text_uri: "data:text/html,<p>In a frame</p>",
        };
        const { page, context } = await openRoute({
            route: "/nft/?type=text&id=1",
            answers: () =>
                nftPageAnswers({
                    balances: { [TEST_ACCOUNT]: 5 },
                    uri:
                        "data:application/json;base64," +
                        Buffer.from(JSON.stringify(metadata)).toString(
                            "base64"
                        ),
                }),
        });
        try {
            // The connected indicator can precede the switch from RPC to
            // wallet reads. That switch clears the first frame. Wait for the
            // wallet to request this token's URI, then for its visible frame.
            await page.waitForFunction(
                (uri) =>
                    window.__walletCalls.some(
                        ({ method, params }) =>
                            method === "eth_call" && params[0].data === uri
                    ),
                ifaces.text.encodeFunctionData("uri", [1])
            );
            await page.locator("iframe").waitFor();
            // Try to focus everything outside the dialog and the toasts, and
            // say what accepts it.
            const focusable = () =>
                page.evaluate(() =>
                    [
                        ...document.querySelectorAll(
                            'a[href], button, input, iframe, [tabindex="0"]'
                        ),
                    ]
                        .filter((node) => !node.closest(".modal, .Toastify"))
                        .filter((node) => {
                            node.focus();
                            return document.activeElement === node;
                        })
                        .map((node) => node.tagName)
                );
            assert.ok((await focusable()).includes("IFRAME"));

            await openModal(page, /^Gift$/);
            assert.deepEqual(await focusable(), []);

            // The page can still add to itself while the dialog is open.
            await page.evaluate(() => {
                const late = document.createElement("input");
                document.querySelector(".modal").after(late);
            });
            assert.deepEqual(await focusable(), []);

            assert.equal(
                await page.locator(".Toastify").evaluate((node) => node.inert),
                false,
                "toasts must stay usable"
            );

            await page.keyboard.press("Escape");
            await page
                .locator(".modal.is-active")
                .waitFor({ state: "detached" });
            assert.equal(await page.locator("[inert]").count(), 0);

            // React can remove a dialog before the hook cleans up, for example
            // when the listing it belongs to disappears.
            await openModal(page, /^Gift$/);
            const errors = await page.evaluate(async () => {
                const seen = [];
                addEventListener("error", ({ message }) => seen.push(message));
                document.querySelector(".modal").remove();
                await new Promise((resolve) => setTimeout(resolve));
                return seen;
            });
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    }
);

// --- the form schema, which each dialog fetches when it opens ---------------

// A sentence only the schemas' script holds.
const SCHEMA_MARKER = "without an exponent";

/** Serve, hold or fail the scripts of the schema, and count the requests. */
async function gateSchema(page) {
    const gate = {
        mode: "pass",
        requests: 0,
        held: [],
        release(mode = "pass") {
            gate.mode = mode;
            for (const go of gate.held.splice(0)) go();
        },
    };
    await page.route(
        (url) =>
            url.origin === origin &&
            url.pathname.endsWith(".js") &&
            readFileSync(join("public", url.pathname), "utf8").includes(
                SCHEMA_MARKER
            ),
        async (route) => {
            gate.requests += 1;
            if (gate.mode === "hold") {
                await new Promise((go) => gate.held.push(go));
            }
            if (gate.mode === "fail") return route.abort();
            return route.fallback();
        }
    );
    return gate;
}

// Each dialog, and input it accepts, so that only a missing schema can be what
// keeps its button off.
const FORMS = {
    List: { answers: listedAnswers, open: /^List$/ },
    "Edit listing": {
        answers: listedAnswers,
        open: /^Edit$/,
        fill: async (card) => {
            await card.getByLabel("Edit Price").check();
            await card.locator('input[name="price"]').fill("2");
        },
    },
    Burn: { answers: ownerAnswers, open: /^Burn$/ },
    Gift: {
        answers: ownerAnswers,
        open: /^Gift$/,
        fill: (card) => card.locator('input[name="to"]').fill(OTHER_SELLER),
    },
    // With WVC to pay with, so that its button can come on.
    Buy: {
        answers: () => ({
            ...sellerAnswers(),
            ...chainAnswers([
                {
                    to: "wvc",
                    fn: "balanceOf",
                    returns: [ethers.utils.parseEther("100")],
                },
            ]),
        }),
        open: /^Buy$/,
    },
};

async function openForm({ answers, open, fill }, mode) {
    const context = await browser.newContext();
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
    const gate = await gateSchema(page);
    await page.goto(`${origin}/nft/?type=text&id=1`, {
        waitUntil: "domcontentloaded",
    });
    await connectWallet(page);
    await page.locator("button", { hasText: open }).first().waitFor();
    assert.equal(gate.requests, 0, "a closed dialog fetched the schema");
    gate.mode = mode;
    await openModal(page, open);
    const card = activeCard(page);
    await fill?.(card);
    const button = card.locator(".modal-card-foot button").last();
    return { page, context, card, button, gate };
}

// Press it whatever state it is in, and see that nothing reaches the wallet.
async function pressAndExpectNothing(page, card, button) {
    assert.equal(await button.isDisabled(), true);
    await button.click({ force: true });
    await button.focus().catch(() => {});
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    assert.deepEqual(await sends(page), []);
    assert.equal(await card.count(), 1, "the dialog closed");
}

for (const [label, form] of Object.entries(FORMS)) {
    test(
        `${label}: nothing can be sent while the form is loading`,
        { skip: !hasBuild },
        async () => {
            const { page, context, card, button, gate } = await openForm(
                form,
                "hold"
            );
            try {
                await card.getByText("Loading the form...").waitFor();
                await card
                    .getByRole("status")
                    .filter({ hasText: "The form is loading." })
                    .waitFor({ state: "attached" });
                await waitUntil(() => gate.held.length > 0, {
                    label: "the schema request",
                });
                await pressAndExpectNothing(page, card, button);
                gate.release();
                await card
                    .getByText("Loading the form...")
                    .waitFor({ state: "detached" });
                await waitUntil(async () => !(await button.isDisabled()), {
                    label: `${label}'s button`,
                });
                // List and Buy go on to say how the fees stand.
                await card
                    .getByRole("status")
                    .filter({
                        hasText: ["List", "Buy"].includes(label)
                            ? /are loaded/
                            : "The form is ready.",
                    })
                    .waitFor({ state: "attached" });
            } finally {
                gate.release();
                await context.close();
            }
        }
    );

    test(
        `${label}: a form that fails to load says so and can be retried`,
        { skip: !hasBuild },
        async () => {
            const { page, context, card, button, gate } = await openForm(
                form,
                "fail"
            );
            try {
                const failure = card
                    .getByRole("alert")
                    .filter({ hasText: "We couldn't load this form." });
                await failure.waitFor();
                await pressAndExpectNothing(page, card, button);
                assert.match(await failure.textContent(), /reload the page/);
                // Nothing beside the error may sound like success, also once
                // the fees that List and Buy read have arrived.
                if (label === "List") {
                    await card
                        .locator(".modal-card-foot button", {
                            hasText: /^List$/,
                        })
                        .waitFor();
                }
                if (label === "Buy") {
                    await waitUntil(
                        async () =>
                            !(await card.textContent()).includes(
                                "Checking the platform fee"
                            ) &&
                            !(await card.textContent()).includes(
                                "Checking fees"
                            ),
                        { label: "the fees" }
                    );
                }
                // The status region speaks a moment after its text changes.
                await page.waitForTimeout(500);
                assert.equal(
                    await card
                        .getByRole("status")
                        .filter({ hasText: /loaded|ready/ })
                        .count(),
                    0
                );
                // A script that stays gone: the retry asks again and the
                // notice comes back. Held until the old notice has gone, so
                // that it is not taken for the new one.
                gate.mode = "hold";
                await failure
                    .getByRole("button", { name: "Try again" })
                    .click();
                await waitUntil(() => gate.held.length > 0, {
                    label: "the second request",
                });
                await failure.waitFor({ state: "detached" });
                gate.release("fail");
                await failure.waitFor();
                gate.mode = "pass";
                await failure
                    .getByRole("button", { name: "Try again" })
                    .press("Enter");
                await failure.waitFor({ state: "detached" });
                assert.ok(
                    await focusIsInDialog(page),
                    "the retry took the focus out of the dialog"
                );
                await waitUntil(async () => !(await button.isDisabled()), {
                    label: `${label}'s button`,
                });
            } finally {
                gate.release();
                await context.close();
            }
        }
    );
}

test(
    "what was typed while the form loaded is checked once it has",
    { skip: !hasBuild },
    async () => {
        const { context, card, button, gate } = await openForm(
            {
                ...FORMS.Burn,
                fill: (card) =>
                    card.locator('input[name="amount"]').fill("1e3"),
            },
            "hold"
        );
        try {
            await waitUntil(() => gate.held.length > 0, {
                label: "the schema request",
            });
            gate.release();
            await card
                .getByText(
                    '"Amount" must be a whole number, without an exponent'
                )
                .waitFor();
            assert.equal(await button.isDisabled(), true);
        } finally {
            gate.release();
            await context.close();
        }
    }
);

test(
    "after a failed load, typing fetches nothing and leaves the notice",
    { skip: !hasBuild },
    async () => {
        const { context, card, button, gate } = await openForm(
            FORMS.Burn,
            "fail"
        );
        try {
            const failure = card.getByText("We couldn't load this form.");
            await failure.waitFor();
            const asked = gate.requests;
            gate.mode = "pass";
            await card.locator('input[name="amount"]').fill("2");
            await card.page().waitForTimeout(500);
            assert.equal(gate.requests, asked);
            assert.equal(await failure.count(), 1);
            assert.equal(await button.isDisabled(), true);
        } finally {
            await context.close();
        }
    }
);

test(
    "a dialog closed while its form loads works when reopened",
    { skip: !hasBuild },
    async () => {
        const { page, context, card, button, gate } = await openForm(
            FORMS.Burn,
            "hold"
        );
        try {
            await waitUntil(() => gate.held.length > 0, {
                label: "the schema request",
            });
            await card.getByRole("button", { name: "Close" }).click();
            await card.waitFor({ state: "detached" });
            await openModal(page, /^Burn$/);
            assert.equal(await button.isDisabled(), true);
            gate.release();
            await waitUntil(async () => !(await button.isDisabled()), {
                label: "the Burn button",
            });
        } finally {
            gate.release();
            await context.close();
        }
    }
);

test(
    "a dialog reopened after its form failed does not show the old failure",
    { skip: !hasBuild },
    async () => {
        const { page, context, card, button, gate } = await openForm(
            FORMS.Burn,
            "fail"
        );
        try {
            await card.getByText("We couldn't load this form.").waitFor();
            await card.getByRole("button", { name: "Close" }).click();
            await card.waitFor({ state: "detached" });
            gate.mode = "hold";
            // Every alert the dialog shows from here on, however briefly.
            await page.evaluate(() => {
                window.alerts = [];
                new MutationObserver(() => {
                    const alert = document.querySelector(
                        '.modal.is-active [role="alert"]'
                    );
                    if (alert) window.alerts.push(alert.textContent);
                }).observe(document.body, { childList: true, subtree: true });
            });
            await openModal(page, /^Burn$/);
            await card.getByText("Loading the form...").waitFor();
            assert.deepEqual(await page.evaluate(() => window.alerts), []);
            gate.release();
            await waitUntil(async () => !(await button.isDisabled()), {
                label: "the Burn button",
            });
        } finally {
            gate.release();
            await context.close();
        }
    }
);

test(
    "List shows no payout for a price the form has not checked",
    { skip: !hasBuild },
    async () => {
        const { page, context, card, gate } = await openForm(
            FORMS.List,
            "hold"
        );
        try {
            const proceeds = page.getByTestId("listing-proceeds");
            await card.locator('input[name="price"]').fill("-5");
            // The button is named List once the fees have been read.
            await card
                .locator(".modal-card-foot button", { hasText: /^List$/ })
                .waitFor();
            assert.equal(await proceeds.count(), 0);
            // Every payout the dialog shows from here on, however briefly.
            await card.evaluate((node) => {
                window.payouts = [];
                new MutationObserver(() => {
                    const shown = node.querySelector(
                        '[data-testid="listing-proceeds"]'
                    );
                    if (shown) window.payouts.push(shown.textContent);
                }).observe(node, { childList: true, subtree: true });
            });
            gate.release();
            await card.locator(".help.is-danger").waitFor();
            assert.deepEqual(await page.evaluate(() => window.payouts), []);
            await card.locator('input[name="price"]').fill("2");
            await proceeds.waitFor();
        } finally {
            gate.release();
            await context.close();
        }
    }
);
