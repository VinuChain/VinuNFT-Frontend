import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import { chromium } from "playwright";
import {
    DEFAULT_BLOCK,
    TEST_ACCOUNT,
    hasBuild,
    hurry,
    startStaticServer,
    routeOffline,
    installMockWallet,
    connectWallet,
    setChainAnswers,
    walletCalls,
    waitUntil,
    waitForTextMatch,
    waitForWalletCalls,
    waitForHydration,
    appConfig,
} from "./helpers/browserHarness.mjs";

/**
 * The one place in this app where a contract address chosen by someone else
 * reaches a signing prompt.
 *
 * Everything else uses contracts from src/config.js. The bridge asks the wallet
 * to approve an ERC-20 whose token AND spender arrive in the WanBridge API
 * response, so the user must be told which spender they are trusting before
 * they sign, not after.
 */

const wanbridge = await import("../src/common/wanbridge.js");
const { buildVinuChainRoutes } = wanbridge.default || wanbridge;

const TOKEN = ethers.utils.getAddress(
    "0x00000000000000000000000000000000000000aa"
);
const SPENDER = ethers.utils.getAddress(
    "0x00000000000000000000000000000000deadbeef"
);
const BRIDGE_TARGET = ethers.utils.getAddress(
    "0x00000000000000000000000000000000000000bb"
);
const AMOUNT_RAW = "5000000";

const ROUTES = buildVinuChainRoutes([
    {
        tokenPairID: "1",
        symbol: "USDT",
        fromChain: { chainType: "VC", chainName: "VinuChain", chainId: 207 },
        fromToken: { symbol: "USDT", decimals: 6, address: TOKEN },
        toChain: { chainType: "BNB", chainName: "BNB Chain", chainId: 56 },
        toToken: {
            symbol: "USDT",
            decimals: 18,
            address: "0x0000000000000000000000000000000000000055",
        },
    },
]);

const quotaBody = (maxQuota) => ({
    success: true,
    data: {
        minQuota: "1000000",
        maxQuota,
        networkFee: { value: "0", isPercent: false },
        operationFee: { value: "0", isPercent: false },
    },
});

/**
 * `quotas` is consumed one entry per request, so a test can make the quota move
 * between the panel the user read and the submit they clicked. The last entry
 * is reused once the list runs out.
 */
const api = (page, origin, createBody, quotas = ["1000000000"]) => {
    const seen = { createTx: 0, quota: 0 };
    page.route(`${origin}/api/**`, (route) => {
        const url = route.request().url();
        const json = (body) =>
            route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify(body),
            });

        if (url.includes("wanbridge-token-pairs")) {
            return json({ routes: ROUTES });
        }
        if (url.includes("wanbridge-quota-and-fee")) {
            const index = Math.min(seen.quota, quotas.length - 1);
            seen.quota += 1;
            return json(quotaBody(quotas[index]));
        }
        if (url.includes("wanbridge-create-tx")) {
            seen.createTx += 1;
            return json(createBody);
        }
        return route.abort();
    });
    return seen;
};

/** The same `document.body.innerText` every assertion below reads. */
const waitForBody = (page, re, label) =>
    waitUntil(
        async () => re.test(await page.evaluate(() => document.body.innerText)),
        { label }
    );

async function runBridge(browser, origin, createBody, options = {}) {
    const page = await browser.newPage();
    await installMockWallet(page, {
        // Default: the transaction mines, so the confirmed state is reachable.
        // `receipt: null` holds every send pending instead, parking the run at
        // the wallet prompt — which is what the disclosure test needs.
        chain: options.chain ?? {},
        chainId: options.walletChainId,
    });
    await routeOffline(page, origin);
    // Registered after routeOffline: Playwright gives the most recently added
    // handler precedence, and routeOffline's `**://**` would otherwise serve
    // these as static 404 HTML.
    page.seen = api(page, origin, createBody, options.quotas);
    const into = options.direction === "into";
    await page.goto(`${origin}/bridge/?direction=${into ? "into" : "out"}`, {
        waitUntil: "domcontentloaded",
    });
    await submitBridge(page, into, options.beforeSubmit);
    // Each caller waits for the outcome it is about to assert on.
    return page;
}

async function submitBridge(page, into, beforeSubmit) {
    await connectWallet(page);
    await page
        .locator("button", {
            hasText: into ? /Into VinuChain/ : /Out of VinuChain/,
        })
        .first()
        .click();
    // The route's live quota is fetched from the API; until it renders there is
    // no route to price an amount against.
    await page.locator(".bridge-metrics").waitFor();
    // First input is the amount; the destination is prefilled with the connected
    // account because the target chain is EVM.
    await page.locator("input").first().fill("5");
    await beforeSubmit?.(page);
    // No wait needed: the fees on this route are flat, so nothing rendered is
    // computed from the amount.
    await page
        .locator("button", { hasText: /Bridge with WanBridge/i })
        .first()
        .click();
}

test(
    "the bridge names the spender it is asking you to approve, before the prompt",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(
                browser,
                origin,
                {
                    success: true,
                    data: {
                        tx: { to: BRIDGE_TARGET, data: "0x", value: "0" },
                        approveCheck: {
                            token: TOKEN,
                            to: SPENDER,
                            amount: AMOUNT_RAW,
                        },
                    },
                },
                // Held pending, so the run parks with the wallet prompt
                // outstanding — exactly the moment the disclosure is for.
                { chain: { receipt: null } }
            );

            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            const sends = (await walletCalls(page)).filter(
                (call) => call.method === "eth_sendTransaction"
            );
            assert.equal(
                sends.length,
                1,
                `exactly the approval should be outstanding, got ${JSON.stringify(
                    sends
                )}`
            );
            assert.equal(
                String(sends[0].params[0].to).toLowerCase(),
                TOKEN.toLowerCase(),
                "the outstanding prompt is the ERC-20 approval"
            );

            const text = await page.evaluate(() => document.body.innerText);
            assert.ok(
                text.includes(SPENDER),
                `the spender must be on screen while the wallet prompt is open: ${text.slice(
                    -600
                )}`
            );
            assert.ok(
                text.includes(TOKEN),
                "the token being approved must be named too"
            );
            assert.match(
                text,
                /cannot verify/i,
                "an address this app cannot vouch for must be described as such"
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

const GOOD_CREATE_TX = {
    success: true,
    data: {
        tx: { to: BRIDGE_TARGET, data: "0x", value: "0" },
        approveCheck: { token: TOKEN, to: SPENDER, amount: AMOUNT_RAW },
    },
};

// The mock wallet hashes by nonce: the approval takes nonce 0, the bridge
// transaction nonce 1.
const BRIDGE_TX_HASH = `0x${"ab".repeat(31)}01`;

test(
    "a confirmed bridge links the source-chain explorer and does not claim delivery",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX);

            const explorerLink = page.locator(
                `a[href="${appConfig.blockExplorer.url}/tx/${BRIDGE_TX_HASH}"]`
            );
            await explorerLink.waitFor();
            assert.equal(
                await explorerLink.count(),
                1,
                "the confirmed hash rendered as bare text with no link anywhere"
            );

            const text = await page.evaluate(() => document.body.innerText);
            // `tx.wait()` resolves on source-chain inclusion. WanBridge has not
            // delivered anything on the destination chain at that point.
            assert.equal(
                text.includes("WanBridge transaction confirmed."),
                false,
                text.slice(-600)
            );
            assert.match(text, /Confirmed on VinuChain/, text.slice(-600));
            assert.match(text, /deliver on BNB Chain/i, text.slice(-600));
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a bridge from another chain still sends, and names that chain",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const token = ROUTES.find((route) => route.direction === "into")
                .fromToken.address;
            const page = await runBridge(
                browser,
                origin,
                {
                    success: true,
                    data: {
                        tx: { to: BRIDGE_TARGET, data: "0x", value: "0x7" },
                        approveCheck: { token, to: SPENDER, amount: AMOUNT_RAW },
                    },
                },
                {
                    direction: "into",
                    walletChainId: "0x38",
                    quotas: [String(10n ** 21n)],
                }
            );
            await waitForBody(page, /Confirmed on BNB/, "the confirmation");
            const sent = (await sendsOf(page)).map(({ params: [tx] }) => ({
                to: tx.to.toLowerCase(),
                value: tx.value,
                chainId: tx.chainId,
            }));
            assert.deepEqual(sent, [
                { to: token.toLowerCase(), value: undefined, chainId: "0x38" },
                {
                    to: BRIDGE_TARGET.toLowerCase(),
                    value: "0x7",
                    chainId: "0x38",
                },
            ]);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

const INTO = {
    direction: "into",
    // At 18 decimals.
    quotas: [String(10n ** 21n)],
};
const INTO_CREATE_TX = {
    success: true,
    data: {
        tx: { to: BRIDGE_TARGET, data: "0x", value: "0x7" },
        approveCheck: {
            token: ROUTES.find((route) => route.direction === "into").fromToken
                .address,
            to: SPENDER,
            amount: AMOUNT_RAW,
        },
    },
};

test(
    "one click switches the wallet to the route's network and bridges, and the form stays",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, INTO_CREATE_TX, {
                ...INTO,
                beforeSubmit: (page) =>
                    page.evaluate(() => {
                        window.__samePage = true;
                        let chain = "0xcf";
                        const request = window.ethereum.request.bind(window.ethereum);
                        window.ethereum.request = async (call) => {
                            if (call.method === "eth_chainId") return chain;
                            if (call.method === "wallet_switchEthereumChain") {
                                chain = call.params[0].chainId;
                                for (const handler of window.ethereum._events.chainChanged) {
                                    handler(chain);
                                }
                                // The page has heard of it before this is answered.
                                await new Promise((resolve) => setTimeout(resolve, 200));
                            }
                            return request(call);
                        };
                    }),
            });
            await waitForBody(page, /Confirmed on BNB/, "the confirmation");
            assert.deepEqual(
                (await sendsOf(page)).map(({ params: [tx] }) => tx.chainId),
                ["0x38", "0x38"]
            );
            assert.equal(await page.evaluate(() => window.__samePage), true);
            assert.equal(await page.locator("input").first().inputValue(), "5");
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a refused network switch sends nothing, and a later one reloads the page again",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, INTO_CREATE_TX, {
                ...INTO,
                beforeSubmit: async (page) => {
                    await holdWallet(page);
                    await page.evaluate(() => {
                        const request = window.ethereum.request;
                        window.ethereum.request = async (call) => {
                            if (call.method === "wallet_switchEthereumChain") {
                                // MetaMask rejects with this, and not with an Error.
                                throw { code: 4001, message: "User rejected the request." };
                            }
                            return request(call);
                        };
                    });
                },
            });
            await waitForBody(
                page,
                /The network was not switched, so nothing was sent\. You rejected the request/,
                "the refusal"
            );
            assert.deepEqual(await sendsOf(page), []);
            assert.equal(page.seen.createTx, 0);
            assert.equal(await reloads(page, () => switchNetwork(page, "0x38")), true);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

for (const [what, sentBefore, hash, allowance] of [
    ["approval", 1, `0x${"ab".repeat(31)}00`],
    ["reset of an old approval", 1, `0x${"ab".repeat(31)}00`, "0x1"],
    ["bridge transaction", 2, BRIDGE_TX_HASH],
]) {
    test(
        `a reload while the ${what} is pending asks first, and keeps its hash`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                    beforeSubmit: async (page) => {
                        if (allowance) {
                            await setChainAnswers(page, {
                                // allowance(address,address)
                                [`${TOKEN.toLowerCase()}:0xdd62ed3e`]: ethers.utils.hexZeroPad(
                                    allowance,
                                    32
                                ),
                            });
                        }
                        await page.evaluate((hash) => {
                            const request = window.ethereum.request.bind(window.ethereum);
                            window.ethereum.request = async (call) =>
                                call.method === "eth_getTransactionReceipt" &&
                                call.params[0] === hash
                                    ? null
                                    : request(call);
                        }, hash);
                    },
                });
                const asked = [];
                page.on("dialog", (dialog) => {
                    asked.push(dialog.type());
                    dialog.accept();
                });
                await waitForWalletCalls(page, "eth_sendTransaction", sentBefore);
                await waitUntil(
                    () =>
                        page.evaluate(
                            (hash) => Object.values(sessionStorage).join().includes(hash),
                            hash
                        ),
                    { label: "the stored hash" }
                );
                await page.reload({ waitUntil: "domcontentloaded" });
                assert.deepEqual(asked, ["beforeunload"]);

                const note = page.locator(".notification", {
                    hasText: `This tab sent ${what === "approval" ? "an" : "a"} ${what} on VinuChain`,
                });
                await note.waitFor();
                const bridgeButton = page.locator(".bridge-primary");
                assert.ok(
                    (await note.boundingBox()).y < (await bridgeButton.boundingBox()).y,
                    "the note comes after the button that it is about"
                );
                const link = `${appConfig.blockExplorer.url}/tx/${hash}`;
                assert.equal(await note.locator("a").getAttribute("href"), link);
                assert.deepEqual(await sendsOf(page), []);

                // A next try that sends nothing does not forget it.
                await submitBridge(page, false, (page) =>
                    page.evaluate(() => {
                        const request = window.ethereum.request.bind(window.ethereum);
                        window.ethereum.request = async (call) => {
                            if (call.method === "eth_sendTransaction") {
                                throw Object.assign(new Error("User denied"), { code: 4001 });
                            }
                            return request(call);
                        };
                    })
                );
                await waitForBody(page, /user rejected|denied/i, "the refusal");
                await page.reload({ waitUntil: "domcontentloaded" });
                await note.waitFor();

                await waitForHydration(page);
                await note.getByRole("button", { name: "Dismiss" }).click();
                await note.waitFor({ state: "detached" });
                assert.equal(
                    await page.evaluate(() => document.activeElement.textContent),
                    "Into VinuChain"
                );
                await page.reload({ waitUntil: "domcontentloaded" });
                await waitForHydration(page);
                await page.waitForTimeout(300);
                assert.equal(await note.count(), 0);
                assert.deepEqual(asked, ["beforeunload"], "it asked with nothing pending");
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

test(
    "a network switch that fails for another reason than a refusal says what to do",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, INTO_CREATE_TX, {
                ...INTO,
                beforeSubmit: (page) =>
                    page.evaluate(() => {
                        window.__failure = {
                            code: -32002,
                            message:
                                "Request of type 'wallet_switchEthereumChain' already pending for origin https://www.vinunft.org. Please wait.",
                        };
                        const request = window.ethereum.request.bind(window.ethereum);
                        window.ethereum.request = async (call) => {
                            if (call.method === "wallet_switchEthereumChain") {
                                throw window.__failure;
                            }
                            return request(call);
                        };
                    }),
            });
            await waitForBody(
                page,
                /nothing was sent\. Your wallet already has a request open\. Answer it there/,
                "the open request"
            );
            await page.evaluate(() => {
                window.__failure = { code: -32603, message: "Internal JSON-RPC error." };
            });
            await page.locator(".bridge-primary").click();
            await waitForBody(
                page,
                /nothing was sent\. Your wallet or the network did not answer\. Check your wallet/,
                "the wallet's own failure"
            );
            assert.deepEqual(await sendsOf(page), []);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a reload before the first transaction does not ask",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                beforeSubmit: (page) =>
                    page.evaluate(() => {
                        const request = window.ethereum.request.bind(window.ethereum);
                        window.ethereum.request = async (call) => {
                            // allowance(address,address)
                            if (
                                call.method === "eth_call" &&
                                call.params[0].data.startsWith("0xdd62ed3e")
                            ) {
                                window.__reading = true;
                                return new Promise(() => {});
                            }
                            return request(call);
                        };
                    }),
            });
            const asked = [];
            page.on("dialog", (dialog) => {
                asked.push(dialog.type());
                dialog.accept();
            });
            await page.waitForFunction(() => window.__reading);
            await waitForBody(page, /Checking bridge allowance/, "the allowance check");
            await page.reload({ waitUntil: "domcontentloaded" });
            assert.deepEqual(asked, []);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "dismissing a note never leaves the focus under the header",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX);
            await waitForBody(page, /Confirmed on VinuChain/, "the bridge");
            const note = { hash: APPROVAL_TX_HASH, chainType: "VC", what: "approval" };
            const hidden = [];
            for (const below of [0, 20, 40, 60, 80, 100, 120]) {
                await page.evaluate(
                    ([key, note]) => sessionStorage.setItem(key, JSON.stringify([note])),
                    ["vinunft-pending-bridge", note]
                );
                await page.reload({ waitUntil: "domcontentloaded" });
                await waitForHydration(page);
                await earlierNote(page).waitFor();
                await page.getByRole("button", { name: "Dismiss" }).evaluate((node, below) => {
                    const { bottom } = document
                        .querySelector(".vinunft-header-shell")
                        .getBoundingClientRect();
                    scrollBy(0, node.getBoundingClientRect().top - bottom - below);
                }, below);
                await page.getByRole("button", { name: "Dismiss" }).click();
                await earlierNote(page).waitFor({ state: "detached" });
                await page.waitForTimeout(300);
                const { text, top, header } = await page.evaluate(() => ({
                    text: document.activeElement.textContent,
                    top: document.activeElement.getBoundingClientRect().top,
                    header: document
                        .querySelector(".vinunft-header-shell")
                        .getBoundingClientRect().bottom,
                }));
                assert.equal(text, "Into VinuChain");
                if (top < header) hidden.push({ below, top, header });
            }
            assert.deepEqual(hidden, []);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

/** Follows a link in the app and comes back, without loading a new page. */
const leaveAndReturn = async (page) => {
    await page.locator('header a[href^="/marketplace"]').first().click();
    // The address changes before the page does.
    await page.locator("main.bridge-page").waitFor({ state: "detached" });
    await page.goBack();
    await page.locator("main.bridge-page").waitFor();
};
const earlierNote = (page) => page.getByText("This tab sent an approval on VinuChain");

test(
    "a run that the user has left sends nothing more, and its note gets its result",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                beforeSubmit: holdWallet,
            });
            await waitForBody(page, new RegExp(`${SPENDER}`), "the prompt's notice");
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            await waitUntil(
                () =>
                    page.evaluate(
                        (hash) => Object.values(sessionStorage).join().includes(hash),
                        APPROVAL_TX_HASH
                    ),
                { label: "the stored hash" }
            );
            assert.equal(await earlierNote(page).count(), 0, "a note about its own run");
            await leaveAndReturn(page);
            await waitForTextMatch(earlierNote(page), /has not seen its result/);
            await page.getByRole("button", { name: "Dismiss" }).click();
            await earlierNote(page).waitFor({ state: "detached" });

            // The result is news, so the note comes back with it.
            await page.evaluate(() => (window.__held = false));
            await waitForTextMatch(earlierNote(page), /it was confirmed/);
            // The run would ask for the bridge transaction right after it.
            await page.waitForTimeout(1500);
            assert.equal((await sendsOf(page)).length, 1);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a transaction accepted in the wallet after the user came back is shown, and so is what replaced it",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                beforeSubmit: async (page) => {
                    await holdWallet(page);
                    await replaceInWallet(
                        APPROVAL_TX_HASH,
                        { to: TEST_ACCOUNT, data: "0x", value: "0x0" },
                        "0x1"
                    )(page);
                    await page.evaluate(() => {
                        const request = window.ethereum.request;
                        window.ethereum.request = async (call) => {
                            if (call.method === "eth_sendTransaction") {
                                await new Promise((resolve) => (window.__accept = resolve));
                            }
                            return request(call);
                        };
                    });
                },
            });
            await page.waitForFunction(() => window.__accept);
            await leaveAndReturn(page);
            assert.equal(await earlierNote(page).count(), 0);

            await page.evaluate(() => window.__accept());
            await waitForTextMatch(earlierNote(page), /has not seen its result/);
            assert.equal(
                await earlierNote(page).locator("a").getAttribute("href"),
                `${appConfig.blockExplorer.url}/tx/${APPROVAL_TX_HASH}`
            );

            await page.evaluate(() => (window.__held = false));
            await waitForTextMatch(earlierNote(page), /it failed, or was cancelled or replaced/);
            assert.equal(
                await earlierNote(page).locator("a").getAttribute("href"),
                `${appConfig.blockExplorer.url}/tx/${MINED_HASH}`
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "after a confirmed bridge a reload does not ask, and shows no old hash",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX);
            await waitForBody(page, /Confirmed on VinuChain/, "the confirmation");
            const asked = [];
            page.on("dialog", (dialog) => {
                asked.push(dialog.type());
                dialog.accept();
            });
            await page.reload({ waitUntil: "domcontentloaded" });
            await waitForHydration(page);
            await page.waitForTimeout(300);
            assert.deepEqual(asked, []);
            assert.equal(await page.getByText("Check it before you bridge again").count(), 0);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a bridge goes on after the wallet's node gave a false head",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                beforeSubmit: async (page) => {
                    // ethers looks every four seconds, and the app every ten.
                    await hurry(page, 4000, 100);
                    await hurry(page, 10000, 300);
                    await page.evaluate((falseHead) => {
                        window.__chainState.blockNumber = falseHead;
                        // Only the first `__mined` transactions have a receipt.
                        window.__mined = 0;
                        const request = window.ethereum.request.bind(window.ethereum);
                        window.ethereum.request = async (call) =>
                            call.method === "eth_getTransactionReceipt" &&
                            parseInt(call.params[0].slice(-2), 16) >= window.__mined
                                ? null
                                : request(call);
                    }, ethers.utils.hexValue(Number(DEFAULT_BLOCK) + 5000));
                },
            });
            const mineNext = (block) =>
                page.evaluate((block) => {
                    window.__chainState.blockNumber = block;
                    window.__mined += 1;
                }, ethers.utils.hexValue(block));

            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            // ethers still looks once at the false head, before this mines.
            await page.waitForTimeout(1000);
            await mineNext(Number(DEFAULT_BLOCK) + 1);
            await waitForWalletCalls(page, "eth_sendTransaction", 2);
            await page.waitForTimeout(1000);
            assert.equal(
                await page.locator(`a[href*="${BRIDGE_TX_HASH}"]`).count(),
                0
            );
            await mineNext(Number(DEFAULT_BLOCK) + 2);
            await page.locator(`a[href*="${BRIDGE_TX_HASH}"]`).first().waitFor();
            await waitForBody(page, /Confirmed on VinuChain/, "the confirmation");
        } finally {
            await browser.close();
            server.close();
        }
    }
);

const APPROVAL_TX_HASH = `0x${"ab".repeat(31)}00`;
const MINED_HASH = `0x${"ef".repeat(32)}`;

/** Mines something else in place of the transaction with the hash `original`. */
const replaceInWallet = (original, changes, status) => async (page) => {
    // The app looks every ten seconds.
    await hurry(page, 10000, 300);
    await page.evaluate(
        ([original, mined, changes, status]) => {
            const request = window.ethereum.request.bind(window.ethereum);
            window.ethereum.request = async (call) => {
                const { sent } = window.__chainState;
                const [first] = call.params ?? [];
                if (sent[original]) {
                    sent[mined] = { ...sent[original], ...changes, hash: mined };
                }
                if (call.method === "eth_getTransactionReceipt") {
                    if (first === original) return null;
                    const receipt = await request(call);
                    return first === mined && receipt ? { ...receipt, status } : receipt;
                }
                if (call.method === "eth_getBlockByNumber") {
                    const { data, gasLimit, ...rest } = sent[mined] ?? {};
                    return {
                        number: first,
                        hash: `0x${"cd".repeat(32)}`,
                        parentHash: `0x${"ce".repeat(32)}`,
                        timestamp: "0x65000000",
                        nonce: "0x0000000000000000",
                        difficulty: "0x0",
                        gasLimit: "0x1c9c380",
                        gasUsed: "0x0",
                        miner: `0x${"00".repeat(20)}`,
                        extraData: "0x",
                        transactions: sent[mined]
                            ? [{ ...rest, input: data, gas: gasLimit }]
                            : [],
                    };
                }
                return request(call);
            };
        },
        [original, MINED_HASH, changes, status]
    );
};

// `linked` is the hash the page ends with, or null if nothing was bridged.
for (const [what, original, changes, status, linked] of [
    ["a sped-up bridge transaction", BRIDGE_TX_HASH, {}, "0x1", MINED_HASH],
    ["a sped-up approval", APPROVAL_TX_HASH, {}, "0x1", BRIDGE_TX_HASH],
    ["a sped-up bridge transaction that reverted", BRIDGE_TX_HASH, {}, "0x0", null],
    [
        "a cancelled bridge transaction",
        BRIDGE_TX_HASH,
        { to: TEST_ACCOUNT, data: "0x", value: "0x0" },
        "0x1",
        null,
    ],
    [
        "a bridge transaction replaced by another",
        BRIDGE_TX_HASH,
        { to: TOKEN, data: "0x1234" },
        "0x1",
        null,
    ],
]) {
    test(
        `${what} is ${linked ? "accepted, and the page links what was mined" : "never shown as bridged"}`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                    beforeSubmit: replaceInWallet(original, changes, status),
                });
                await waitForBody(
                    page,
                    linked ? /Confirmed on VinuChain/ : /transaction was replaced/i,
                    "the outcome"
                );
                const links = await page
                    .locator('a[href*="/tx/"]')
                    .evaluateAll((all) => all.map((a) => a.href.split("/tx/")[1]));
                assert.deepEqual(links, linked ? [linked] : []);
                const text = await page.evaluate(() => document.body.innerText);
                assert.equal(/Confirmed on/.test(text), Boolean(linked));
                assert.equal(/Source chain transaction/i.test(text), Boolean(linked));
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

// The page looks up the transaction first, and then its receipt.
for (const [method, how] of [
    ["eth_getTransactionByHash", "found nothing"],
    ["eth_getTransactionByHash", "failed"],
    ["eth_getTransactionReceipt", "failed"],
]) {
    test(
        `a sent bridge transaction is shown and confirmed although ${method} ${how}`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                    beforeSubmit: async (page) => {
                        await hurry(page, 10000, 300);
                        await page.evaluate(
                            ([method, how, hash]) => {
                                window.__rpcIsBack = false;
                                window.__failedReads = 0;
                                const request = window.ethereum.request.bind(window.ethereum);
                                window.ethereum.request = async (call) => {
                                    if (
                                        call.method === method &&
                                        call.params[0] === hash &&
                                        !window.__rpcIsBack
                                    ) {
                                        window.__failedReads += 1;
                                        if (how === "found nothing") return null;
                                        throw Object.assign(
                                            new Error("Internal JSON-RPC error."),
                                            { code: -32603 }
                                        );
                                    }
                                    return request(call);
                                };
                            },
                            [method, how, BRIDGE_TX_HASH]
                        );
                    },
                });
                // Two failures: the first read, and one of the page's own.
                await waitUntil(() => page.evaluate(() => window.__failedReads > 1), {
                    label: "the page to ask again",
                });
                const text = await page.evaluate(() => document.body.innerText);
                assert.match(text, /Sent on VinuChain, waiting for confirmation/);
                assert.ok(text.includes(BRIDGE_TX_HASH));
                assert.doesNotMatch(text, /Confirmed on/);
                await page.setViewportSize({ width: 375, height: 800 });
                assert.equal(
                    await page.evaluate(
                        () => document.documentElement.scrollWidth <= window.innerWidth
                    ),
                    true,
                    "the hash runs past the edge on a phone"
                );

                await page.evaluate(() => (window.__rpcIsBack = true));
                await waitForBody(page, /Confirmed on VinuChain/, "the confirmation");
                assert.equal(
                    await page.locator(`a[href*="/tx/${BRIDGE_TX_HASH}"]`).count(),
                    1
                );
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

/** Lets a test hold back receipts, and switch the wallet as its user would. */
const holdWallet = async (page) => {
    await hurry(page, 10000, 300);
    await page.evaluate(() => {
        window.__held = true;
        window.__switched = {};
        const request = window.ethereum.request.bind(window.ethereum);
        window.ethereum.request = async (call) => {
            const { chain, account, chainAfterAccounts } = window.__switched;
            if (call.method === "eth_accounts") {
                if (chainAfterAccounts && window.__chainState.nonce > 0) {
                    const chain = chainAfterAccounts;
                    window.__switchWallet({ chain }, "chainChanged", chain);
                }
                if (account) return [account];
            }
            if (call.method === "eth_chainId" && chain) {
                // As long as a wallet takes, so that the page has heard of the switch.
                await new Promise((resolve) => setTimeout(resolve, 50));
                return chain;
            }
            if (call.method === "eth_getTransactionCount" && chain) return "0x63";
            if (call.method === "eth_getTransactionReceipt" && (window.__held || chain)) {
                return null;
            }
            return request(call);
        };
        window.__switchWallet = (to, event, value) => {
            window.__switched = to;
            for (const handler of window.ethereum._events[event] ?? []) handler(value);
        };
    });
};
const sendsOf = async (page) =>
    (await walletCalls(page)).filter((call) => call.method === "eth_sendTransaction");
const switchNetwork = (page, chain) =>
    page.evaluate(
        (chain) =>
            window.__switchWallet(chain === "0xcf" ? {} : { chain }, "chainChanged", chain),
        chain
    );
const WRONG_NETWORK = /please switch to/i;
/** Runs `act`, and says whether the page reloaded within three seconds. */
const reloads = async (page, act) => {
    const reloaded = page
        .waitForEvent("domcontentloaded", { timeout: 3000 })
        .then(() => true, () => false);
    await act();
    return reloaded;
};
const OTHER_ACCOUNT = `0x${"c3".repeat(20)}`;

for (const [what, act] of [
    [
        "account",
        (page) =>
            page.evaluate((account) => {
                window.__switchWallet({ account }, "accountsChanged", [account]);
                window.__held = false;
            }, OTHER_ACCOUNT),
    ],
    [
        "network",
        (page) =>
            page.evaluate(() => {
                window.__switched = { chainAfterAccounts: "0x38" };
                window.__held = false;
            }),
    ],
]) {
    test(
        `nothing is bridged from another ${what} after the approval, and its hash stays`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                    beforeSubmit: holdWallet,
                });
                await waitForWalletCalls(page, "eth_sendTransaction", 1);
                await act(page);
                await waitForBody(
                    page,
                    new RegExp(`on another ${what} now\\. Switch back`),
                    "the refusal"
                );
                const text = await page.evaluate(() => document.body.innerText);
                assert.ok(
                    text.includes(
                        `Your approval was confirmed on VinuChain, but the bridge transaction was not sent. Transaction: ${APPROVAL_TX_HASH}`
                    ),
                    text
                );
                assert.equal((await sendsOf(page)).length, 1);
                if (what === "account") return;

                // The wallet stays there and ignores the page's request to switch. The
                // next try reads that from the provider made after the switch: the old
                // one would say "underlying network changed".
                await page.locator("button", { hasText: /Bridge with WanBridge/i }).first().click();
                await waitForBody(page, /Wallet is on chain 56, expected 207/, "the network");
                assert.equal((await sendsOf(page)).length, 1);
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

test(
    "a bridge goes on once the wallet is back on its network",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                beforeSubmit: holdWallet,
            });
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            await switchNetwork(page, "0x38");
            await page.evaluate(() => (window.__held = false));
            // Several checks go by on the other network.
            await page.waitForTimeout(1500);
            // The page knows about the switch, and has not reloaded.
            await waitForBody(page, WRONG_NETWORK, "the network alert");
            assert.equal((await sendsOf(page)).length, 1);
            assert.doesNotMatch(
                await page.evaluate(() => document.body.innerText),
                /Confirmed on|replaced|failed/
            );

            await switchNetwork(page, "0xcf");
            await waitForBody(page, /Confirmed on VinuChain/, "the confirmation");
            assert.doesNotMatch(
                await page.evaluate(() => document.body.innerText),
                WRONG_NETWORK
            );
            const sends = await sendsOf(page);
            assert.equal(sends.length, 2);
            for (const { params } of sends) {
                assert.equal(params[0].from.toLowerCase(), TEST_ACCOUNT.toLowerCase());
                assert.equal(params[0].chainId, "0xcf");
            }

            // The next one belongs to the account the wallet has by then.
            await page.evaluate(
                (account) =>
                    window.__switchWallet({ account }, "accountsChanged", [account]),
                OTHER_ACCOUNT
            );
            await page.waitForTimeout(500);
            const created = page.waitForRequest(/wanbridge-create-tx/);
            await page.locator("button", { hasText: /Bridge with WanBridge/i }).first().click();
            assert.equal(
                (await created).postDataJSON().fromAccount.toLowerCase(),
                OTHER_ACCOUNT
            );
            await waitForWalletCalls(page, "eth_sendTransaction", 4);
            for (const { params } of (await sendsOf(page)).slice(2)) {
                assert.equal(params[0].from.toLowerCase(), OTHER_ACCOUNT);
                assert.equal(params[0].chainId, "0xcf");
            }
        } finally {
            await browser.close();
            server.close();
        }
    }
);

for (const path of ["/bridge/", "/marketplace/"]) {
    test(
        `a network change still reloads ${path} while no bridge runs`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const page = await browser.newPage();
                await installMockWallet(page, {});
                await routeOffline(page, origin);
                api(page, origin, GOOD_CREATE_TX);
                await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
                await connectWallet(page);
                await waitForBody(page, /Change Wallet/, "the connected wallet");
                await holdWallet(page);
                await page.waitForTimeout(500);
                assert.equal(await reloads(page, () => switchNetwork(page, "0x38")), true);
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

for (const [how, end] of [
    [
        "the user has left the page",
        async (page) => {
            await page.locator('header a[href^="/marketplace"]').first().click();
            await page.waitForURL(/marketplace/);
        },
    ],
    [
        "the bridge is confirmed",
        async (page) => {
            await page.evaluate(() => (window.__held = false));
            await waitForBody(page, /Confirmed on VinuChain/, "the confirmation");
        },
    ],
    [
        "the user has refused in the wallet",
        async (page) => {
            await page.evaluate(() => {
                const request = window.ethereum.request;
                window.ethereum.request = async (call) => {
                    if (call.method === "eth_sendTransaction") {
                        throw Object.assign(new Error("User denied"), { code: 4001 });
                    }
                    return request(call);
                };
                window.__held = false;
            });
            await waitForBody(page, /user rejected|denied/i, "the refusal");
        },
    ],
]) {
    test(
        `a network change reloads the page again once ${how}`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                    beforeSubmit: holdWallet,
                });
                await waitForWalletCalls(page, "eth_sendTransaction", 1);
                assert.equal(await reloads(page, () => switchNetwork(page, "0x38")), false);
                await switchNetwork(page, "0xcf");
                await page.waitForTimeout(500);
                // Still the same page: leaving it does not load a new one either.
                assert.equal(await reloads(page, () => end(page)), false);
                assert.equal(await reloads(page, () => switchNetwork(page, "0x38")), true);
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

test(
    "an allowance that is too low is reset first, then approved, then bridged",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                beforeSubmit: (page) =>
                    setChainAnswers(page, {
                        // allowance(address,address)
                        [`${TOKEN.toLowerCase()}:0xdd62ed3e`]: ethers.utils.hexZeroPad("0x1", 32),
                    }),
            });
            await waitForBody(page, /Confirmed on VinuChain/, "the confirmation");
            const approve = (amount) =>
                new ethers.utils.Interface([
                    "function approve(address,uint256)",
                ]).encodeFunctionData("approve", [SPENDER, amount]);
            assert.deepEqual(
                (await sendsOf(page)).map(({ params: [{ to, data }] }) => [
                    ethers.utils.getAddress(to),
                    data ?? "0x",
                ]),
                [
                    [TOKEN, approve(0)],
                    [TOKEN, approve(AMOUNT_RAW)],
                    [BRIDGE_TARGET, "0x"],
                ]
            );
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "after only the reset, the page does not say that the approval was confirmed",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                beforeSubmit: async (page) => {
                    await holdWallet(page);
                    await setChainAnswers(page, {
                        // allowance(address,address)
                        [`${TOKEN.toLowerCase()}:0xdd62ed3e`]: ethers.utils.hexZeroPad("0x1", 32),
                    });
                },
            });
            await waitForWalletCalls(page, "eth_sendTransaction", 1);
            await page.evaluate((account) => {
                window.__switchWallet({ account }, "accountsChanged", [account]);
                window.__held = false;
            }, OTHER_ACCOUNT);
            await waitForBody(page, /on another account now\. Switch back/, "the refusal");
            const text = await page.evaluate(() => document.body.innerText);
            assert.ok(
                text.includes(
                    `The reset of your old approval was confirmed on VinuChain, but the new approval and the bridge transaction were not sent. Transaction: ${APPROVAL_TX_HASH}`
                ),
                text
            );
            assert.equal((await sendsOf(page)).length, 1);
        } finally {
            await browser.close();
            server.close();
        }
    }
);

for (const [what, hash, before] of [
    ["an approval", APPROVAL_TX_HASH, 1],
    ["a bridge transaction", BRIDGE_TX_HASH, 2],
]) {
    test(
        `after two minutes the page says to look up ${what}, and goes on`,
        { skip: !hasBuild },
        async () => {
            const { server, origin } = await startStaticServer();
            const browser = await chromium.launch();
            try {
                const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                    beforeSubmit: async (page) => {
                        await hurry(page, 120000, 1000);
                        await holdWallet(page);
                        // Holds back only the receipt this test is about.
                        await page.evaluate((hash) => {
                            const request = window.ethereum.request;
                            window.__held = false;
                            window.ethereum.request = async (call) =>
                                window.__waits !== false &&
                                call.method === "eth_getTransactionReceipt" &&
                                call.params[0] === hash
                                    ? null
                                    : request(call);
                        }, hash);
                    },
                });
                await waitForBody(page, /Still not confirmed on VinuChain/, "the advice");
                const text = await page.evaluate(() => document.body.innerText);
                assert.match(text, /in your wallet's activity or on the explorer before you try again/);
                assert.ok(text.includes(hash), text);
                assert.equal((await sendsOf(page)).length, before);
                assert.equal(
                    await page
                        .locator("button", { hasText: /Bridge transaction running/ })
                        .first()
                        .isDisabled(),
                    true
                );

                await page.evaluate(() => (window.__waits = false));
                await waitForBody(page, /Confirmed on VinuChain/, "the confirmation");
                // The advice does not come back.
                await page.waitForTimeout(1200);
                assert.doesNotMatch(
                    await page.evaluate(() => document.body.innerText),
                    /Still not confirmed/
                );
            } finally {
                await browser.close();
                server.close();
            }
        }
    );
}

test(
    "an approval for a token that is not the selected route's is never signed",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            const page = await runBridge(browser, origin, {
                success: true,
                data: {
                    tx: { to: BRIDGE_TARGET, data: "0x", value: "0" },
                    approveCheck: {
                        // Not the USDT the route sends.
                        token: ethers.utils.getAddress(
                            "0x000000000000000000000000000000000000c0de"
                        ),
                        to: SPENDER,
                        amount: AMOUNT_RAW,
                    },
                },
            });

            // The refusal names the token it refused, and it is what says the
            // check has run — "nothing was signed" is true before it does.
            await waitForBody(page, /0x0*c0de/i, "the refused token");
            const sends = (await walletCalls(page)).filter(
                (call) => call.method === "eth_sendTransaction"
            );
            assert.deepEqual(
                sends,
                [],
                `nothing may be signed against an unvetted token: ${JSON.stringify(
                    sends
                )}`
            );
            // Positive assertion: without it the empty-sends check passes for
            // any unrelated reason the click did nothing.
            const text = await page.evaluate(() => document.body.innerText);
            assert.match(text, /0x0*c0de/i, text.slice(-600));
        } finally {
            await browser.close();
            server.close();
        }
    }
);

test(
    "a quota that moved since it was displayed is not silently spendable",
    { skip: !hasBuild },
    async () => {
        const { server, origin } = await startStaticServer();
        const browser = await chromium.launch();
        try {
            // Call 1 fills the panel the user reads; call 2 is the re-check at
            // submit, by which point 5 USDT is over the maximum.
            const page = await runBridge(browser, origin, GOOD_CREATE_TX, {
                quotas: ["1000000000", "1"],
            });

            await waitForBody(
                page,
                /quota for this route changed/i,
                "the stale-quota refusal"
            );
            assert.equal(
                page.seen.createTx,
                0,
                "no transaction may be created against a quota that no longer holds"
            );
            const sends = (await walletCalls(page)).filter(
                (call) => call.method === "eth_sendTransaction"
            );
            assert.deepEqual(sends, []);
            const text = await page.evaluate(() => document.body.innerText);
            assert.match(text, /quota for this route changed/i, text.slice(-600));
        } finally {
            await browser.close();
            server.close();
        }
    }
);
