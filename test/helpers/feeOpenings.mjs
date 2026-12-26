import assert from "node:assert/strict";
import {
    appConfig as config,
    footerButton,
    ifaces,
    sends,
    TEST_ACCOUNT,
    waitForQuiet,
    waitForTextMatch,
    waitForWalletCalls,
    waitUntil,
    walletCalls,
} from "./browserHarness.mjs";

const FEE = ifaces.marketplace.getSighash("platformFeePercentage");
const ROYALTY = ifaces.text.getSighash("royaltyInfo");

/** The calls that the dialogs must make, for text NFT 1. */
const FEE_CALL = {
    to: config.contractAddresses.v1.marketplace.toLowerCase(),
    data: ifaces.marketplace.encodeFunctionData("platformFeePercentage"),
};
const ROYALTY_CALL = {
    to: config.contractAddresses.v1.text.toLowerCase(),
    data: ifaces.text.encodeFunctionData("royaltyInfo", [1, 10000]),
};

/**
 * `eth_call` with the reads a sale is split by left open, for the test to
 * `answer` or `fail` in any order: `fees` for the platform's and `royalties`
 * for the creator's. Royalty reads from before the first fee read are the item
 * page's own, so they are answered and only counted, in `pageRoyalties()`. The
 * wallet's reads are not held: `walletReads` counts them.
 */
export function holdFees(eth_call) {
    const { marketplace, text } = ifaces;
    const fees = [];
    const royalties = [];
    let pageRoyalties = 0;
    const hold = (reads, body, encode) =>
        new Promise((resolve, reject) =>
            reads.push({
                body,
                answer: (bps) => resolve(encode(bps)),
                fail: () => reject(new Error("node is down")),
            })
        );
    return {
        fees,
        royalties,
        pageRoyalties: () => pageRoyalties,
        eth_call: (body) => {
            const { data } = body.params[0];
            if (data.startsWith(FEE)) {
                return hold(fees, body, (bps) =>
                    marketplace.encodeFunctionResult("platformFeePercentage", [
                        bps,
                    ])
                );
            }
            if (!data.startsWith(ROYALTY)) {
                return eth_call(body);
            }
            if (fees.length === 0) {
                pageRoyalties++;
                return eth_call(body);
            }
            return hold(royalties, body, (bps) =>
                text.encodeFunctionResult("royaltyInfo", [TEST_ACCOUNT, bps])
            );
        },
    };
}

const walletReads = async (page, selector) =>
    (await walletCalls(page)).filter(
        ({ method, params }) =>
            method === "eth_call" && params[0].data.startsWith(selector)
    ).length;

/** Every royalty read so far, through the public node or the wallet. */
const royaltyReads = async (page, held) =>
    held.pageRoyalties() + (await walletReads(page, ROYALTY));

/**
 * How often the item page itself reads the royalty. `open` opens one without a
 * listing or a holding, so no dialog is there to read it.
 */
export async function ownRoyaltyReads(open) {
    const { page, context, held } = await open();
    try {
        await waitForQuiet(page);
        const openers = page.locator("button", { hasText: /^(Buy|List)$/ });
        assert.equal(await openers.count(), 0);
        const reads = await royaltyReads(page, held);
        assert.ok(reads > 0, "the page never read the royalty");
        return reads;
    } finally {
        await context.close();
    }
}

/** Wait until the page has drawn what it knows by now. */
const drawn = (page) =>
    page.evaluate(
        () =>
            new Promise((done) =>
                requestAnimationFrame(() => requestAnimationFrame(done))
            )
    );

/** The `count`th of the held `reads`, which must be `call`. */
async function readNumber(reads, count, call, label) {
    await waitUntil(() => reads.length === count, { label });
    const read = reads[count - 1];
    const { to, data } = read.body.params[0];
    assert.deepEqual({ to: to.toLowerCase(), data }, call, label);
    return read;
}
const feeRead = ({ fees }, count) =>
    readNumber(fees, count, FEE_CALL, "the platform fee read");
const royaltyRead = ({ royalties }, count) =>
    readNumber(royalties, count, ROYALTY_CALL, "the royalty read");

/** Let go of a held read, and wait until the page has its answer and is done. */
async function deliver(page, read, letGo) {
    const arrived = page.waitForResponse(
        (response) => response.request().postData() === JSON.stringify(read.body)
    );
    letGo();
    await (await arrived).finished();
    await waitForQuiet(page);
    await drawn(page);
}

/**
 * Open a dialog several times and answer its fee reads out of order. It must
 * offer the sale only on both rates read since it was last opened.
 *
 * `openLabel` is the page button's and `waitingLabel` the footer's while the
 * rates are missing. `open` ends when nothing but the rates is missing, `ready`
 * when the sale is on offer, and `retry` checks the failure and tries again.
 * `ownReads` is what `ownRoyaltyReads` counted.
 */
export async function checkFeesPerOpening(
    page,
    held,
    { ownReads, breakdown, openLabel, waitingLabel, open, ready, retry }
) {
    const { fees, royalties } = held;
    const status = page.locator('.modal-card [role="status"]');
    const alerts = page.locator('.modal-card-body [role="alert"]');
    const close = () => page.getByRole("button", { name: "Close" }).click();
    const waiting = async () => {
        await waitForTextMatch(footerButton(page), waitingLabel);
        await waitForTextMatch(status, /^Checking the platform fee/);
        assert.equal(await footerButton(page).isDisabled(), true);
        assert.equal(await breakdown.count(), 0);
    };
    const openWithoutFees = async () => {
        const count = fees.length + 1;
        await open();
        const fee = await feeRead(held, count);
        await waiting();
        return fee;
    };
    /** Answer the fee alone, which must not be enough to offer the sale. */
    const answerFee = async (fee, bps) => {
        const count = royalties.length + 1;
        fee.answer(bps);
        // The dialog asks for the royalty in the turn that it has the fee.
        const royalty = await royaltyRead(held, count);
        await drawn(page);
        await waiting();
        return royalty;
    };
    const shows = async (platform, royalty) => {
        await waitForTextMatch(
            breakdown,
            new RegExp(`Platform fee \\(${platform}%\\)`)
        );
        assert.match(
            await breakdown.textContent(),
            new RegExp(`Creator royalty \\(${royalty}%\\)`)
        );
        await waitForTextMatch(status, /are loaded\.$/);
        assert.equal(await alerts.count(), 0);
        await ready();
        assert.equal(await footerButton(page).isDisabled(), false);
    };

    await waitForQuiet(page);
    assert.equal(
        await royaltyReads(page, held),
        ownReads,
        "a closed dialog read the royalty"
    );
    assert.equal(fees.length + (await walletReads(page, FEE)), 0);

    const first = await openWithoutFees();
    await close();
    const second = await openWithoutFees();
    (await answerFee(second, 500)).answer(700);
    await shows(5, 7);
    // The first opening's fee arrives last and changes nothing.
    await deliver(page, first, () => first.answer(100));
    await shows(5, 7);
    assert.equal(royalties.length, 1);

    // Reopened before anything else runs, the dialog must not show the rates it
    // was closed with. React draws the change of a click in a microtask.
    const reopened = await page.evaluate(async (label) => {
        const opener = [...document.querySelectorAll("button")].find(
            (button) => button.textContent === label
        );
        document.querySelector('.modal-card [aria-label="Close"]').click();
        await null;
        const isClosed = !document.querySelector(".modal-card");
        opener.click();
        await null;
        const card = document.querySelector(".modal-card");
        return {
            isClosed,
            text: card.innerText,
            spoken: card.querySelector('[role="status"]').textContent,
        };
    }, openLabel);
    assert.equal(reopened.isClosed, true);
    // A screen reader hears only what changes in a region that is there.
    assert.equal(reopened.spoken, "", "the status was not empty at first");
    assert.doesNotMatch(reopened.text, /Platform fee \(/);
    const third = await feeRead(held, 3);
    await waiting();
    third.fail();
    await waitForTextMatch(alerts, /couldn't read the platform fee/);
    await waitForTextMatch(status, /^$/);
    await retry();
    const retried = await feeRead(held, 4);
    await waiting();
    assert.equal(await alerts.count(), 0);
    (await answerFee(retried, 200)).answer(600);
    await shows(2, 6);

    // Closed between the two reads: the old royalty comes last.
    await close();
    const late = await answerFee(await openWithoutFees(), 100);
    await close();
    (await answerFee(await openWithoutFees(), 400)).answer(800);
    await shows(4, 8);
    await deliver(page, late, () => late.answer(900));
    await shows(4, 8);

    // An earlier opening's failure changes nothing either.
    await close();
    const failing = await openWithoutFees();
    await close();
    (await answerFee(await openWithoutFees(), 300)).answer(500);
    await shows(3, 5);
    await deliver(page, failing, () => failing.fail());
    await shows(3, 5);
}

/**
 * Press the dialog's button while the fees are still being read, and let go
 * once it offers the sale. That must not start the sale: the button said
 * something else when it was pressed. `open` and `ready` are as above.
 */
export async function checkHeldPresses(page, held, { open, ready }) {
    const { keyboard, mouse } = page;
    const presses = {
        Space: [() => keyboard.down("Space"), () => keyboard.up("Space")],
        Enter: [
            () => keyboard.down("Enter"),
            async () => {
                // Held down, the key repeats.
                await keyboard.down("Enter");
                await keyboard.up("Enter");
            },
        ],
        "the mouse": [() => mouse.down(), () => mouse.up()],
    };
    const button = footerButton(page);
    await waitForQuiet(page);
    for (const [name, [press, letGo]] of Object.entries(presses)) {
        const count = held.fees.length + 1;
        await open();
        const fee = await feeRead(held, count);
        assert.equal(await button.isDisabled(), true);
        await button.focus();
        await button.hover();
        await press();
        fee.answer(250);
        (await royaltyRead(held, count)).answer(1000);
        await ready();
        assert.equal(await button.isDisabled(), false);
        // The labels differ in width, so the mouse may be beside it by now.
        const { x, y, width, height } = await button.boundingBox();
        await mouse.move(x + width / 2, y + height / 2);
        await letGo();
        await page.waitForTimeout(500);
        assert.equal((await sends(page)).length, 0, `${name} sent a request`);
        await ready();
        if (name !== "the mouse") {
            await page.getByRole("button", { name: "Close" }).click();
        }
    }
    await button.press("Enter");
    await waitForWalletCalls(page, "eth_sendTransaction", 1);
    assert.equal((await sends(page)).length, 1);
}
