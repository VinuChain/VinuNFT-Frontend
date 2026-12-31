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
    pickInjectedWallet,
    waitUntil,
    waitForWalletCalls,
    walletCalls,
    sends,
    bodyText,
    footerButton,
    openModal,
    BLOCK,
    RECEIPT_BLOCK,
    chainReceipt,
    chainAnswers,
    nftPageAnswers,
    walletChainRpc,
    TEST_ACCOUNT,
} from "./helpers/browserHarness.mjs";

/**
 * Every action that sends a transaction, with the wallet on another network or
 * another account. Our addresses are not ours there.
 */

const SELLER = "0x00000000000000000000000000000000000d1ea5";
const OTHER_ACCOUNT = `0x${"c3".repeat(20)}`;
const PLENTY = ethers.utils.parseUnits("1000", 18).toString();
const ELSEWHERE = "0x38";

const listed = (seller, approved = true) =>
    nftPageAnswers({
        listings: [{ paymentToken: "wvc", price: "1.5", seller, amount: 3 }],
        balances: { [seller]: 5, [TEST_ACCOUNT]: seller === TEST_ACCOUNT ? 5 : 0 },
        approvals: { [seller]: approved },
        allowance: PLENTY,
    });
const owned = () => listed(TEST_ACCOUNT);

const field = (page, name) => page.locator(`.modal-card-body input[name="${name}"]`);
const clickFooter = async (page) => {
    await waitUntil(() => footerButton(page).isEnabled(), { label: "the footer button" });
    await footerButton(page).click();
};

/** `fill` gets the page to its last click, and `click` is that click. */
const ACTIONS = {
    mint: {
        path: "/mint/",
        answers: () => ({}),
        fill: async (page) => {
            await page.locator("select#content").selectOption("text/plain");
            await page.locator('input[name="title"]').fill("Hello");
            await page.locator('input[name="description"]').fill("A test");
            await page.locator('input[name="editionSize"]').fill("1");
            await page.locator("textarea.textarea").fill("Hello world");
            // It asks for an estimate too.
            await page.getByText("Estimated network fee").waitFor();
        },
        click: (page) => page.locator("button", { hasText: /^Mint$/ }).click(),
    },
    buy: {
        answers: () => ({
            ...listed(SELLER),
            ...chainAnswers([
                { to: "wvc", fn: "balanceOf", args: [TEST_ACCOUNT], returns: [PLENTY] },
            ]),
        }),
        fill: (page) => openModal(page, /^Buy$/),
        click: clickFooter,
    },
    list: {
        answers: owned,
        fill: async (page) => {
            await openModal(page, /^List$/);
            await page.locator(".modal-card-body select").selectOption("usdt");
            await field(page, "amount").fill("1");
            await field(page, "price").fill("2.5");
        },
        click: clickFooter,
    },
    "approve the marketplace": {
        answers: () => listed(TEST_ACCOUNT, false),
        fill: (page) => openModal(page, /^List$/),
        click: clickFooter,
    },
    edit: {
        answers: owned,
        fill: async (page) => {
            await openModal(page, /^Edit$/);
            await page
                .locator(".modal-card-body label", { hasText: "Edit Price" })
                .locator("input[type=checkbox]")
                .check();
            await field(page, "price").fill("4.25");
        },
        click: clickFooter,
    },
    delist: {
        answers: owned,
        fill: (page) => page.locator("button", { hasText: /^Delist$/ }).waitFor(),
        click: (page) => page.locator("button", { hasText: /^Delist$/ }).click(),
    },
    burn: {
        answers: owned,
        fill: async (page) => {
            await openModal(page, /^Burn$/);
            await field(page, "amount").fill("1");
        },
        click: clickFooter,
    },
    transfer: {
        answers: owned,
        fill: async (page) => {
            await openModal(page, /^Gift$/);
            await field(page, "amount").fill("1");
            await field(page, "to").fill(ethers.utils.getAddress(SELLER));
        },
        click: clickFooter,
    },
};

useBrowser();

async function open({ path = "/nft/?type=text&id=1", answers }, chainId = "0xcf") {
    const context = await browser.newContext();
    const page = await context.newPage();
    await installMockWallet(page, {
        chainId,
        chain: {
            answers: answers(),
            blockNumber: BLOCK,
            receipt: chainReceipt({ blockNumber: RECEIPT_BLOCK }),
        },
    });
    await routeOffline(page, origin, { rpc: walletChainRpc(page) });
    await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
    await connectWallet(page);
    await page.evaluate((connected) => {
        window.__wallet = {};
        const request = window.ethereum.request.bind(window.ethereum);
        window.ethereum.request = async (call) => {
            const { chain, account, afterEstimate } = window.__wallet;
            if (call.method === "eth_chainId" && chain) return chain;
            if (call.method === "eth_accounts" && account) return [account];
            // Our contracts are not there.
            if (call.method === "eth_call" && (chain ?? connected) !== "0xcf") return "0x";
            const answer = await request(call);
            if (call.method === "eth_estimateGas" && afterEstimate) {
                window.__wallet = afterEstimate;
            }
            return answer;
        };
    }, chainId);
    return { page, context };
}
/** The wallet moves without telling the page, as some do. */
const moveWallet = (page, to) => page.evaluate((to) => (window.__wallet = to), to);

const estimates = async (page) =>
    (await walletCalls(page)).filter(({ method }) => method === "eth_estimateGas").length;

const assertRefused = async (page, why) => {
    await waitUntil(async () => why.test(await bodyText(page)), { label: `${why}` });
    assert.deepEqual(await sends(page), []);
    assert.equal(await page.locator('.Toastify__toast a[href*="/tx/"]').count(), 0);
};

for (const [how, change] of [
    [
        "in the wallet",
        (page) => page.evaluate((account) => window.__report([account]), OTHER_ACCOUNT),
    ],
    [
        "in the wallet, followed by a network event,",
        (page) =>
            page.evaluate((account) => {
                window.__report([account]);
                // The same network, or the page would reload.
                for (const handler of window.ethereum._events.chainChanged) handler("0xcf");
            }, OTHER_ACCOUNT),
    ],
    [
        "through Change Wallet",
        async (page) => {
            await page.evaluate((account) => {
                const request = window.ethereum.request;
                window.ethereum.request = async (call) => {
                    if (call.method === "wallet_requestPermissions") window.__report([account]);
                    return request(call);
                };
            }, OTHER_ACCOUNT);
            await page.locator("button", { hasText: /change wallet/i }).first().click();
            await pickInjectedWallet(page);
            await waitForWalletCalls(page, "wallet_requestPermissions", 1);
        },
    ],
]) {
    test(
        `an account switch ${how} works although reads still give the old account at first`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(ACTIONS.mint);
            try {
                await page.evaluate(() => {
                    window.__report = (accounts) => {
                        for (const handler of window.ethereum._events.accountsChanged) {
                            handler(accounts);
                        }
                    };
                });
                await change(page);
                // The page's own reads after it still give the old account.
                await page.waitForTimeout(500);
                await moveWallet(page, { account: OTHER_ACCOUNT });
                await ACTIONS.mint.fill(page);
                await ACTIONS.mint.click(page);
                await waitForWalletCalls(page, "eth_sendTransaction", 1);
                assert.equal((await sends(page))[0].params[0].from, OTHER_ACCOUNT);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "an account that the wallet reports as text instead of a list is read from the wallet",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await open(ACTIONS.mint);
        try {
            await moveWallet(page, { account: OTHER_ACCOUNT });
            await page.evaluate((account) => {
                for (const handler of window.ethereum._events.accountsChanged) handler(account);
            }, OTHER_ACCOUNT);
            await ACTIONS.mint.fill(page);
            await ACTIONS.mint.click(page);
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            assert.equal((await sends(page))[0].params[0].from, OTHER_ACCOUNT);
        } finally {
            await context.close();
        }
    }
);

const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const IMAGE = {
    path: "/mint/",
    answers: () => ({}),
    fill: async (page) => {
        await page.locator("input.file-input").setInputFiles({
            name: "art.png",
            mimeType: "image/png",
            buffer: Buffer.from(PNG, "base64"),
        });
        await page.locator('input[name="title"]').fill("Hello");
        await page.locator('input[name="description"]').fill("A test");
        await page.locator('input[name="editionSize"]').fill("1");
        await page.locator('img[src^="blob:"]').first().waitFor();
    },
    click: (page) => page.locator("button", { hasText: /Mint|Upload/ }).click(),
};

for (const [where, chainId, to, why] of [
    ["another network", ELSEWHERE, {}, /on another network, so nothing was sent\. Switch it to VinuChain and try again/],
    ["another account", "0xcf", { account: OTHER_ACCOUNT }, /on another account/],
]) {
    test(
        `an image mint asks a wallet on ${where} for no upload signature`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(IMAGE, chainId);
            try {
                await IMAGE.fill(page);
                await moveWallet(page, to);
                await IMAGE.click(page);
                await assertRefused(page, why);
                const asked = (await walletCalls(page)).map(({ method }) => method);
                assert.ok(!asked.includes("personal_sign"), `${asked}`);
            } finally {
                await context.close();
            }
        }
    );
}

for (const [name, action] of Object.entries(ACTIONS)) {
    test(
        `${name}: a wallet connected on another network is never asked to send`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(action, ELSEWHERE);
            try {
                await action.fill(page);
                const before = await estimates(page);
                await action.click(page);
                await assertRefused(page, /on another network, so nothing was sent\. Switch it to VinuChain and try again/);
                // An estimate there fails for reasons that mislead.
                assert.equal(await estimates(page), before);
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${name}: a network switch during the gas estimate stops it, and the next try works`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(action);
            try {
                await action.fill(page);
                await moveWallet(page, { afterEstimate: { chain: ELSEWHERE } });
                await action.click(page);
                await assertRefused(page, /on another network, so nothing was sent\. Switch it to VinuChain and try again/);

                await moveWallet(page, {});
                // Some dialogs close on the click, and some stay open.
                if (!(await page.locator(".modal.is-active").count())) await action.fill(page);
                await action.click(page);
                await waitForWalletCalls(page, "eth_sendTransaction", 1);
                const [{ from, chainId }] = (await sends(page))[0].params;
                assert.equal(from.toLowerCase(), TEST_ACCOUNT.toLowerCase());
                assert.equal(chainId, "0xcf");
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${name}: a wallet that moved to another account is never asked to send`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(action);
            try {
                await action.fill(page);
                const before = await estimates(page);
                await moveWallet(page, { account: OTHER_ACCOUNT });
                await action.click(page);
                await assertRefused(page, /on another account, so nothing was sent/);
                assert.equal(await estimates(page), before);
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${name}: a wallet that moves to another account during the gas estimate is never asked to send`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(action);
            try {
                await action.fill(page);
                await moveWallet(page, { afterEstimate: { account: OTHER_ACCOUNT } });
                await action.click(page);
                await assertRefused(page, /on another account, so nothing was sent/);
            } finally {
                await context.close();
            }
        }
    );
}
