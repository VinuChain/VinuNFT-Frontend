import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import {
    appConfig as config,
    hasBuild,
    useBrowser,
    browser,
    origin,
    routeOffline,
    installMockWallet,
    connectWallet,
    holdNetwork,
    addSafePal,
    bodyText,
    walletCalls,
    waitUntil,
    waitForHydration,
    waitForQuiet,
    waitForWalletCalls,
    walletsInReach,
    coveredBy,
    TEST_ACCOUNT,
    BLOCK,
    ifaces,
    rawLog,
    answerLogs,
    chainAnswers,
    walletChainRpc,
    nftPageAnswers,
    openModal,
    footerButton,
    setChainAnswers,
    png,
    sends,
} from "./helpers/browserHarness.mjs";

useBrowser();

async function openPage(path = "/", walletOptions = {}, rpc = {}, options = {}) {
    const context = await browser.newContext(options);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // Null for a browser without a wallet.
    if (walletOptions) await installMockWallet(page, walletOptions);
    await routeOffline(page, origin, { rpc: typeof rpc === "function" ? rpc(page) : rpc });
    await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    return { page, context, errors };
}

/**
 * `connectWallet` returns when the provider reports itself connected; the
 * header that reads off that provider lands a render later, and every
 * assertion below reads the header. This is that arrival.
 */
const waitForConnectedHeader = (page) =>
    waitUntil(async () => (await bodyText(page)).includes("Change Wallet"), {
        label: "the header to show the connected state",
    });

const waitForUnconnectedHeader = (page) =>
    waitUntil(async () => (await bodyText(page)).includes("Connect Wallet"), {
        label: "the header to return to its unconnected state",
    });

test("before connecting, the app offers to connect and hides wallet-only navigation", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage();
    try {
        assert.equal(
            await page.locator("button", { hasText: /connect wallet/i }).count(),
            1
        );
        assert.ok(!(await bodyText(page)).includes("Vault"), "Vault is wallet-only");
    } finally {
        await context.close();
    }
});

test("connecting reflects the connected state in the UI", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);

        const text = await bodyText(page);
        assert.ok(text.includes("Vault"), "wallet-only navigation must appear once connected");

        // Waited for, not snapshotted: the chain read is issued by the provider
        // hook, not by the header, so it is not ordered against the render this
        // test waited on. Reading the list at that moment failed roughly one run
        // in three.
        await waitForWalletCalls(page, "eth_requestAccounts", 1);
        await waitForWalletCalls(page, "eth_chainId", 1);
        assert.deepEqual(errors, [], "connecting raised uncaught errors");
    } finally {
        await context.close();
    }
});

test("a wallet on the wrong chain is reported rather than silently used", { skip: !hasBuild }, async () => {
    // 0x1 is Ethereum mainnet; VinuChain is 0xcf (207). Transacting here would
    // broadcast to the wrong network.
    const { page, context, errors } = await openPage("/", { chainId: "0x1" });
    try {
        await connectWallet(page);

        // Assert the specific alert element, not a substring: "VinuChain" is in
        // the header on every page, so a text match would pass vacuously.
        const alert = page.locator(".vinunft-header__network-alert");
        // The alert is rendered off the chain id the provider reports, which
        // lands a render after the wallet itself connects.
        await alert.waitFor();
        assert.match(await alert.textContent(), /please switch to/i);
        assert.deepEqual(errors, [], "wrong network must not crash the page");
    } finally {
        await context.close();
    }
});

test("the wrong-network alert offers a working switch, not just an instruction", { skip: !hasBuild }, async () => {
    // VinuChain is not preconfigured in MetaMask, so "please switch" on its own
    // is a dead end for a first-time visitor.
    const { page, context, errors } = await openPage("/", { chainId: "0x1" });
    try {
        await connectWallet(page);
        const button = page
            .locator(".vinunft-header__network-alert button", { hasText: /switch to/i })
            .first();
        // Same render as the alert above: it is driven by the chain id, which
        // arrives after the wallet reports itself connected.
        await button.waitFor();

        await button.click();
        await waitForWalletCalls(page, "wallet_switchEthereumChain", 1);
        const { params } = (await walletCalls(page)).find(
            (c) => c.method === "wallet_switchEthereumChain"
        );
        assert.deepEqual(params, [{ chainId: "0xcf" }]);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("the wrong-network alert stays hidden on the correct chain", { skip: !hasBuild }, async () => {
    // The counterpart to the test above: an alert that is always present would
    // make that one meaningless.
    const { page, context } = await openPage("/", { chainId: "0xcf" });
    try {
        await connectWallet(page);
        // Bounded on purpose: the correct chain renders nothing at all, so
        // there is no arrival that proves the chain check has run and the
        // alert would already be on screen if it were coming.
        await page.waitForTimeout(600);
        assert.equal(
            await page.locator(".vinunft-header__network-alert").count(),
            0,
            "no network alert may show when the wallet is on VinuChain"
        );
    } finally {
        await context.close();
    }
});

/**
 * Connect, then press the marketplace's own Refresh so a scan definitely starts
 * AFTER the wallet is connected: the first load is already in flight when the
 * wallet arrives, and `loadIndex` hands concurrent callers that same promise.
 * `eth_blockNumber` is the tell — only the index refresh asks for it, and it
 * asks the READ provider.
 */
async function refreshAfterConnect(page) {
    await connectWallet(page);
    await waitForWalletCalls(page, "eth_chainId", 1);
    const refresh = page.locator("button", { hasText: /^Refresh$/ }).first();
    await refresh.waitFor();
    await waitUntil(() => refresh.isEnabled(), {
        label: "the marketplace to finish its first load",
    });
    await refresh.click();
}

/** Press Refresh once the marketplace is idle: the wallet must not be read. */
async function assertRefreshSkipsWallet(page, message) {
    const refresh = page.locator("button", { hasText: /^Refresh$/ }).first();
    await waitUntil(() => refresh.isEnabled(), {
        label: "the marketplace to finish its load",
    });
    const blockReads = async () =>
        (await walletCalls(page)).filter((c) => c.method === "eth_blockNumber").length;
    const before = await blockReads();
    await refresh.click();
    // Bounded: the correct behaviour is a call that never arrives.
    await page.waitForTimeout(1500);

    assert.equal(await blockReads(), before, message);
}

test("a wallet on the wrong chain is never used as the read provider", { skip: !hasBuild }, async () => {
    // The read path is a whole-history fold cached per contract address and
    // block height. Pointed at another chain it continues a VinuChain fold up
    // to a foreign head, and the mixed events and impossible lastIndexedBlock
    // outlive the disconnect.
    const { page, context, errors } = await openPage("/marketplace/", {
        chainId: "0x1",
    });
    try {
        await refreshAfterConnect(page);
        // Bounded: the correct behaviour is a call that never arrives.
        await page.waitForTimeout(1500);

        const methods = (await walletCalls(page)).map((c) => c.method);
        assert.equal(
            methods.includes("eth_blockNumber"),
            false,
            `the wrong chain must not be read from, saw ${methods.join(", ")}`
        );
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a wallet on VinuChain does become the read provider", { skip: !hasBuild }, async () => {
    // The counterpart, and the anti-vacuity check for the test above: reads DO
    // move to a wallet that is on the right chain, so "no eth_blockNumber"
    // there is a decision and not an absence of any read at all.
    const { page, context } = await openPage("/marketplace/", {
        chainId: "0xcf",
    });
    try {
        await refreshAfterConnect(page);
        await waitForWalletCalls(page, "eth_blockNumber", 1);
    } finally {
        await context.close();
    }
});

test("declining the connection leaves the app usable and still offering to connect", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage("/", { reject: ["eth_requestAccounts"] });
    try {
        await page.locator("button", { hasText: /connect wallet/i }).first().click();
        // The refusal the app has to survive is the answer to this request.
        await waitForWalletCalls(page, "eth_requestAccounts", 1);

        // A refused connection is a normal outcome, not a broken page.
        assert.equal(
            await page.locator("button", { hasText: /connect wallet/i }).count(),
            1,
            "the connect control must remain available after a refusal"
        );
        assert.deepEqual(errors, [], "a declined connection must not raise an uncaught error");
    } finally {
        await context.close();
    }
});

test("the mint page requires a wallet before it will submit", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage("/mint/");
    try {
        // The form's own notice: the header says "Connect Wallet" on every page.
        await page.getByText("Connect a wallet to mint").waitFor();
        assert.equal(
            await page.locator("button", { hasText: /^Mint$/ }).count(),
            0,
            "an unconnected visitor must not be offered a submit"
        );
    } finally {
        await context.close();
    }
});

test("the connected account is used for chain reads, not a hard-coded address", { skip: !hasBuild }, async () => {
    const other = "0x000000000000000000000000000000000000BEEF";
    const { page, context } = await openPage("/", { account: other });
    try {
        await connectWallet(page);
        // Anchors the negative below: the header has to have rendered from the
        // connected account before "the built-in test address is absent" says
        // anything about which account was used.
        await waitForConnectedHeader(page);
        const accounts = (await walletCalls(page)).filter(
            (c) => c.method === "eth_requestAccounts"
        );
        assert.ok(accounts.length >= 1);
        assert.ok(!(await bodyText(page)).includes(TEST_ACCOUNT.slice(0, 10)));
    } finally {
        await context.close();
    }
});

// --- lifecycle events the wallet can raise after connecting -----------------

/** Fire an EIP-1193 event the way a wallet extension does. */
const emit = (page, event, ...args) =>
    page.evaluate(
        ([event, args]) => {
            for (const handler of window.ethereum._events?.[event] ?? []) {
                handler(...args);
            }
        },
        [event, args]
    );

test("a disconnect from the wallet returns the app to its unconnected state", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);

        await emit(page, "disconnect");
        await waitForUnconnectedHeader(page);

        assert.ok(
            !(await bodyText(page)).includes("Vault"),
            "wallet-only navigation must disappear"
        );
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("clearing the selected account is treated as a disconnection", { skip: !hasBuild }, async () => {
    // MetaMask reports locking the wallet as accountsChanged with no accounts.
    // Continuing to show a connected UI would misrepresent who is signed in.
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await emit(page, "accountsChanged", []);
        await waitForUnconnectedHeader(page);

        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("switching to another account keeps the session connected", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        // The session has to be visibly connected before an event can be shown
        // not to have ended it.
        await waitForConnectedHeader(page);
        // The mock wallet has no selectedAddress, like most EIP-1193 wallets:
        // the account list the event carries is all the app gets.
        const next = "0x000000000000000000000000000000000000BEEF";
        await emit(page, "accountsChanged", [next]);
        // Bounded on purpose: a switch that keeps the session changes nothing
        // this page renders, so the only honest test is to give the handler
        // room to break it and then look.
        await page.waitForTimeout(600);

        assert.ok(
            (await bodyText(page)).includes("Change Wallet"),
            "an account switch is not a disconnection"
        );
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a chain change from the wallet keeps the session connected", { skip: !hasBuild }, async () => {
    // chainChanged used to share the account handler, which disconnected any
    // wallet without selectedAddress on every network switch.
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        await emit(page, "chainChanged", "0xcf");
        // Bounded for the same reason as the account switch above.
        await page.waitForTimeout(600);

        assert.ok(
            (await bodyText(page)).includes("Change Wallet"),
            "a chain change is not a disconnection"
        );
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

// --- Change Wallet ----------------------------------------------------------

/** Press Change Wallet, which picks the injected wallet again: it is the only one. */
const changeToSameWallet = (page) =>
    page.locator("button", { hasText: /change wallet/i }).first().click();

const permissionRequests = async (page) =>
    (await walletCalls(page)).filter((c) => c.method === "wallet_requestPermissions");

test("Change Wallet on the connected wallet opens its account picker", { skip: !hasBuild }, async () => {
    // Picking the same wallet again used to re-send only eth_requestAccounts,
    // which a wallet that already trusts the site answers silently with the
    // same account: Change Wallet did nothing at all.
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        assert.equal(
            (await permissionRequests(page)).length,
            0,
            "a first connection has already prompted and must not prompt twice"
        );

        await changeToSameWallet(page);
        await waitForWalletCalls(page, "wallet_requestPermissions", 1);

        const [request] = await permissionRequests(page);
        assert.deepEqual(request.params, [{ eth_accounts: {} }]);
        assert.ok((await bodyText(page)).includes("Change Wallet"));
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("closing the account picker keeps the current account connected", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage("/", {
        reject: ["wallet_requestPermissions"],
    });
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        await changeToSameWallet(page);
        await waitForWalletCalls(page, "wallet_requestPermissions", 1);
        // Bounded: staying connected is the absence of a change.
        await page.waitForTimeout(600);

        assert.ok(
            (await bodyText(page)).includes("Change Wallet"),
            "a closed picker is not a disconnection"
        );
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("removing the site's access from the account picker disconnects", { skip: !hasBuild }, async () => {
    // The picker can end the connection itself. The flow used to restore the
    // wallet provider once the picker closed, leaving the page connected to a
    // wallet that had just revoked it.
    const { page, context, errors } = await openPage("/", { revokeOnPermissions: true });
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        await changeToSameWallet(page);
        await waitForWalletCalls(page, "wallet_requestPermissions", 1);
        await waitForUnconnectedHeader(page);
        // Bounded: an overwrite after the picker would flip it straight back.
        await page.waitForTimeout(600);

        assert.ok(
            (await bodyText(page)).includes("Connect Wallet"),
            "a revoked site must not be shown as connected"
        );
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("pressing Change Wallet repeatedly keeps a single picker container", { skip: !hasBuild }, async () => {
    // Each Web3Modal appended a container but rendered into the first, so every
    // press used to leave another empty one in the page.
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        for (let press = 1; press <= 3; press++) {
            await changeToSameWallet(page);
            await waitForWalletCalls(page, "wallet_requestPermissions", press);
        }

        assert.equal(await page.locator('[id="WEB3_CONNECT_MODAL_ID"]').count(), 1);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("Change Wallet on a wallet without request() keeps it connected", { skip: !hasBuild }, async () => {
    // Web3Modal still hands back window.web3.currentProvider from wallets that
    // predate EIP-1193, which answer sendAsync only. The account picker is
    // unsupported there, and re-reading the accounts through request() threw.
    const { page, context, errors } = await openPage("/", { legacy: true });
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        const reads = (await walletCalls(page)).filter((c) => c.method === "eth_accounts").length;

        await changeToSameWallet(page);
        await waitForWalletCalls(page, "eth_accounts", reads + 1);
        // Bounded: staying connected is the absence of a change.
        await page.waitForTimeout(600);

        assert.ok((await bodyText(page)).includes("Change Wallet"));
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

// --- Late answers -------------------------------------------------------------

/** Hold the wallet's answers to `method` back by `ms` from now on. */
const delayWallet = (page, method, ms) =>
    page.evaluate(
        ([m, t]) => {
            window.__walletDelays = { ...window.__walletDelays, [m]: t };
        },
        [method, ms]
    );

test("a chain lookup that lands after a disconnect leaves no wrong-network alert", { skip: !hasBuild }, async () => {
    // The header cleared its chain id on disconnect, but a lookup started while
    // the wallet was still there wrote the old chain back when it landed,
    // bringing back an alert whose Switch button had no wallet to act on.
    const { page, context, errors } = await openPage("/", { chainId: "0x1" });
    try {
        await delayWallet(page, "eth_chainId", 600);
        await connectWallet(page);
        await emit(page, "disconnect");
        await waitForUnconnectedHeader(page);
        // Bounded: past the held-back answers, which are what would restore
        // it. ethers' getNetwork asks for the chain twice, so the last one
        // lands about two delays after the lookup starts.
        await page.waitForTimeout(3000);

        assert.equal(await page.locator(".vinunft-header__network-alert").count(), 0);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a chain change still resolving at a disconnect does not take reads back", { skip: !hasBuild }, async () => {
    // The chain handler waits on the network before choosing the read
    // provider. A disconnect in that window restored the default one, and the
    // lookup then landed and pointed reads back at the wallet that had gone.
    const { page, context, errors } = await openPage("/marketplace/", { chainId: "0xcf" });
    try {
        await refreshAfterConnect(page);
        // The wallet really was the read provider before it went.
        await waitForWalletCalls(page, "eth_blockNumber", 1);

        await delayWallet(page, "eth_chainId", 600);
        await emit(page, "chainChanged", "0xcf");
        await emit(page, "disconnect");
        await waitForUnconnectedHeader(page);
        // Bounded: past the held-back answers, which are what would restore
        // it. ethers' getNetwork asks for the chain twice, so the last one
        // lands about two delays after the lookup starts.
        await page.waitForTimeout(3000);

        await assertRefreshSkipsWallet(page, "a disconnected wallet must not be read from");
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("an account read still pending at a disconnect does not reconnect", { skip: !hasBuild }, async () => {
    // An accountsChanged without a list sends the handler to read the accounts
    // itself. A disconnect while that read was out was overwritten by its
    // answer, reconnecting a wallet that had just gone.
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        await delayWallet(page, "eth_accounts", 600);
        await emit(page, "accountsChanged");
        await emit(page, "disconnect");
        await waitForUnconnectedHeader(page);
        // Bounded: past the held-back answer, which is what would reconnect.
        await page.waitForTimeout(2000);

        assert.ok((await bodyText(page)).includes("Connect Wallet"));
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a chain change whose network lookup fails stops reading through the wallet", { skip: !hasBuild }, async () => {
    // The read provider was only replaced after a successful lookup. A wallet
    // that moved chains and then failed the lookup kept serving reads, from
    // whatever chain it had moved to.
    const { page, context, errors } = await openPage("/marketplace/", { chainId: "0xcf" });
    try {
        await refreshAfterConnect(page);
        // The wallet really was the read provider before the change.
        await waitForWalletCalls(page, "eth_blockNumber", 1);

        // ethers falls back from eth_chainId to net_version, so both fail.
        await page.evaluate(() => {
            window.__walletErrors = { eth_chainId: true, net_version: true };
        });
        await emit(page, "chainChanged", "0x1");
        // Bounded: the failed lookup settles within a few ticks.
        await page.waitForTimeout(1500);

        await assertRefreshSkipsWallet(page, "a wallet of unknown chain must not be read from");
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a chain change after the wallet drops its accounts does not reconnect", { skip: !hasBuild }, async () => {
    // A locked wallet reports accountsChanged([]) and may still report a chain
    // change. The chain handler rebuilt the provider regardless, restoring a
    // connected header with no account behind it.
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        await emit(page, "accountsChanged", []);
        await waitForUnconnectedHeader(page);
        await emit(page, "chainChanged", "0xcf");
        // Bounded: staying disconnected is the absence of a change.
        await page.waitForTimeout(600);

        assert.ok((await bodyText(page)).includes("Connect Wallet"));
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("an account read that fails after the picker keeps the session", { skip: !hasBuild }, async () => {
    // Only an empty account list says the site lost access. A failed read says
    // nothing, and used to be taken as an empty list and disconnect.
    const { page, context, errors } = await openPage();
    try {
        await connectWallet(page);
        await waitForConnectedHeader(page);
        const reads = (await walletCalls(page)).filter((c) => c.method === "eth_accounts").length;
        await page.evaluate(() => {
            window.__walletErrors = { eth_accounts: true };
        });

        await changeToSameWallet(page);
        await waitForWalletCalls(page, "eth_accounts", reads + 1);
        // Bounded: staying connected is the absence of a change.
        await page.waitForTimeout(600);

        assert.ok((await bodyText(page)).includes("Change Wallet"));
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

for (const [focus, selector, at] of [
    // Gatsby gives it the focus on each new page.
    ["the whole page", "#gatsby-focus-wrapper", -300],
    ["a tall part of it", ".bridge-panel", 300],
    ["a control scrolled under the header", ".bridge-direction button", 20],
]) {
    test(`a wrong-network alert that comes late does not scroll a page with the focus on ${focus}`, { skip: !hasBuild }, async () => {
        const { page, context, errors } = await openPage("/", { chainId: "0x1" });
        try {
            await connectWallet(page);
            const alert = page.locator(".vinunft-header__network-alert");
            await alert.waitFor();
            const answerNetwork = await holdNetwork(page);
            // The first page is gone by the time its answer comes.
            for (const name of ["Mint", "Bridge"]) {
                await page.locator(".vinunft-header__menu a", { hasText: name }).click();
                await page.waitForURL(`**/${name.toLowerCase()}/`);
            }
            await page.locator(".bridge-primary").waitFor();
            await waitForQuiet(page);
            const place = await page.locator(selector).first().evaluate((node, to) => {
                if (node.tabIndex < 0) node.tabIndex = -1;
                node.focus({ preventScroll: true });
                scrollBy(0, node.getBoundingClientRect().top - to);
                return node.getBoundingClientRect().top;
            }, at);
            assert.ok(Math.abs(place - at) < 2, `it starts at ${place} px`);
            const content = page.locator(".bridge-grid");
            const top = () => content.evaluate((node) => node.getBoundingClientRect().top);
            const before = await top();
            assert.equal(await alert.count(), 0);
            await answerNetwork();
            await alert.waitFor();
            // Past the time in which the page keeps the focus in view.
            await page.waitForTimeout(500);
            // The alert pushes the page down, unless the browser makes up for it.
            const { height } = await alert.boundingBox();
            const moved = (await top()) - before;
            assert.ok(moved > -2 && moved < height + 30, `it moved ${moved} px from ${before}`);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });
}

const pickerOptions = (page) => page.locator(".web3modal-provider-wrapper");
const walletButton = (page) =>
    page
        .locator(".vinunft-header button", { hasText: /(connect|change) wallet/i })
        .first();
const menuButton = (page) => page.locator(".vinunft-header__burger");

/**
 * A page that offers MetaMask and SafePal, with a page error open if
 * asked. `chainId` is the network of both injected wallets.
 */
async function openWithPicker(viewport, { path = "/", error, chainId } = {}) {
    const refuse = () => {
        throw new Error("the node is down");
    };
    const opened = await openPage(
        path,
        chainId ? { chainId } : {},
        error ? { eth_call: refuse } : {},
        { viewport }
    );
    const { page } = opened;
    await addSafePal(page);
    await page.evaluate(() => {
        // The key listeners the document has now.
        const listeners = [];
        window.__keyListeners = () => listeners.length;
        const capture = (options) => Boolean(options?.capture ?? options);
        const find = (type, listener, options) =>
            listeners.findIndex(
                (one) =>
                    one.type === type &&
                    one.listener === listener &&
                    one.capture === capture(options)
            );
        const { addEventListener, removeEventListener } = document;
        document.addEventListener = function (type, listener, options) {
            if (/^key/.test(type) && find(type, listener, options) < 0) {
                listeners.push({ type, listener, capture: capture(options) });
            }
            return addEventListener.call(this, type, listener, options);
        };
        document.removeEventListener = function (type, listener, options) {
            const at = find(type, listener, options);
            if (at >= 0) listeners.splice(at, 1);
            return removeEventListener.call(this, type, listener, options);
        };
    });
    if (error) await page.locator(".standard-error-body").waitFor();
    return opened;
}

/** Press the wallet button, from the menu where the page has one. */
async function openPicker(page, { key } = {}) {
    if (await menuButton(page).isVisible()) await menuButton(page).click();
    const button = walletButton(page);
    if (key) {
        await button.focus();
        await page.keyboard.press(key);
    } else {
        await button.click();
    }
    await pickerOptions(page).nth(1).waitFor();
}

const pageError = (page) => page.locator(".standard-error-body");

const pickerClosed = (page) =>
    pickerOptions(page).first().waitFor({ state: "hidden", timeout: 5000 });

const isConnected = (page) =>
    walletButton(page)
        .filter({ hasText: "Change Wallet" })
        .waitFor({ state: "attached" });

/** The place of the focused control in the picker, or what has the focus. */
const focusedControl = (page) =>
    page.evaluate(() => {
        const { activeElement: node } = document;
        const at = [
            ...document.querySelectorAll(
                ".web3modal-provider-wrapper, .wallet-picker__close"
            ),
        ].indexOf(node);
        return at >= 0 ? at : node.outerHTML.slice(0, 120);
    });

const focusIsOn = (page, expected, label) =>
    waitUntil(async () => (await focusedControl(page)) === expected, {
        timeout: 5000,
        label,
    }).catch(async (cause) => {
        const actual = await focusedControl(page);
        throw new Error(`${label}: it is on ${actual}`, { cause });
    });

const hasFocus = (locator) =>
    waitUntil(
        () => locator.evaluate((node) => node === document.activeElement),
        { timeout: 5000, label: `the focus to be on ${locator}` }
    );

/** The focus is where the visitor can see it, and the menu opens again. */
async function focusIsBack(page) {
    const inMenu = await menuButton(page).isVisible();
    const expected = inMenu ? menuButton(page) : walletButton(page);
    await hasFocus(expected);
    assert.equal(await page.locator("[inert]").count(), 0);
    if (!inMenu) return;
    assert.equal(await expected.getAttribute("aria-expanded"), "false");
    await expected.click();
    await walletButton(page).waitFor();
    await expected.click();
    await walletButton(page).waitFor({ state: "hidden" });
}

/** Run a check on a page with the two wallets, and close it. */
const pickerTest = (name, viewport, options, check) =>
    test(name, { skip: !hasBuild }, async () => {
        const { page, context, errors } = await openWithPicker(viewport, options);
        try {
            await check(page);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });

const PHONE = { width: 375, height: 667 };
const DESKTOP = { width: 1280, height: 800 };
const IPHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

for (const [viewport, options = {}] of [
    [PHONE],
    [PHONE, { error: true }],
    [{ width: 375, height: 812 }],
    [{ width: 375, height: 812 }, { error: true }],
    [{ width: 667, height: 375 }],
    [DESKTOP],
    [DESKTOP, { error: true }],
    // On another network the header is taller, by an alert.
    [PHONE, { chainId: "0x1" }],
    [{ width: 1280, height: 650 }, { chainId: "0x1" }],
]) {
    const where = `at ${viewport.width}x${viewport.height}${
        options.error ? " with a page error" : ""
    }${options.chainId ? " on another network" : ""}`;

    pickerTest(`nothing covers a wallet in the picker ${where}`, viewport, options, async (page) => {
        for (const label of ["Connect Wallet", "Change Wallet"]) {
            assert.match(await walletButton(page).textContent(), new RegExp(label));
            await openPicker(page);
            await walletsInReach(page);
            // Closed by a click beside it.
            await page.mouse.click(5, viewport.height - 5);
            await pickerClosed(page);

            await openPicker(page);
            await pickerOptions(page).first().click();
            await isConnected(page);
            await pickerClosed(page);
            if (options.chainId) {
                await page.locator(".vinunft-header__network-alert").waitFor();
            }
        }
    });
}

for (const viewport of [PHONE, DESKTOP]) {
    pickerTest(`a closed wallet picker leaves the focus in sight at ${viewport.width} px`, viewport, {}, async (page) => {
        for (const close of [
            () => page.mouse.click(5, viewport.height - 5),
            () => page.getByRole("button", { name: "Close", exact: true }).click(),
            () => pickerOptions(page).first().click(),
        ]) {
            await openPicker(page);
            await close();
            await pickerClosed(page);
            await focusIsBack(page);
            // Changing one's mind is not an error.
            assert.equal(await pageError(page).count(), 0);
        }
    });
}

test("the phone menu is closed on the next page", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage("/", {}, {}, { viewport: PHONE });
    try {
        await menuButton(page).click();
        await page.locator(".vinunft-header__menu a", { hasText: "Mint" }).click();
        await page.waitForURL("**/mint/");
        await page.locator("h1", { hasText: /mint/i }).first().waitFor();
        assert.equal(await menuButton(page).getAttribute("aria-expanded"), "false");
        await walletButton(page).waitFor({ state: "hidden" });
    } finally {
        await context.close();
    }
});

/** The next key takes away what waits for a held one to be released. */
async function listenersAfterKey(page) {
    await page.keyboard.press("Shift");
    return page.evaluate(() => window.__keyListeners());
}

const KEYBOARD = {
    "takes the focus when it opens": async (page) => {
        if (await menuButton(page).isVisible()) await menuButton(page).click();
        await walletButton(page).focus();
        await page.keyboard.down("Enter");
        await focusIsOn(page, 0, "the focus to move into the picker");
        // Still held down, the key that opened it chooses nothing.
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await focusIsOn(page, 0, "the focus to stay in the picker");
        assert.equal((await walletCalls(page)).length, 0);
    },
    "keeps Tab on its controls, with a focus ring": async (page) => {
        await openPicker(page, { key: "Enter" });
        for (const [key, order] of [
            ["Tab", [1, 2, 0, 1]],
            ["Shift+Tab", [0, 2, 1, 0]],
        ]) {
            for (const at of order) {
                await page.keyboard.press(key);
                await focusIsOn(page, at, `${key} to reach control ${at + 1}`);
                const ring = await page.evaluate(() => {
                    const { outlineStyle, outlineWidth } = getComputedStyle(
                        document.activeElement
                    );
                    return `${outlineStyle} ${outlineWidth}`;
                });
                assert.equal(ring, "solid 3px");
            }
        }
    },
    "chooses with Enter and with Space": async (page) => {
        const calls = () => page.evaluate(() => window.__safePalCalls);
        const choices = async () =>
            (await walletCalls(page)).filter((c) => c.method === "eth_requestAccounts").length;
        const listeners = await listenersAfterKey(page);
        for (const key of ["Enter", "Space"]) {
            await openPicker(page, { key });
            const before = await calls();
            const chosen = await choices();
            await pickerOptions(page).filter({ hasText: "SafePal" }).focus();
            assert.equal(await calls(), before);
            assert.equal(await choices(), chosen);
            await page.keyboard.press(key);
            await waitUntil(async () => (await calls()) > before, {
                timeout: 5000,
                label: `${key} to choose SafePal`,
            });
            await pickerClosed(page);
            await focusIsBack(page);
            await isConnected(page);
            assert.equal(await listenersAfterKey(page), listeners);
        }
    },
    "closes with its Close button": async (page) => {
        for (const key of ["Enter", "Space"]) {
            await openPicker(page, { key: "Enter" });
            await page.getByRole("button", { name: "Close", exact: true }).focus({ timeout: 5000 });
            await page.keyboard.press(key);
            await pickerClosed(page);
            await focusIsBack(page);
            assert.equal(await pickerOptions(page).first().isVisible(), false);
            assert.equal((await walletCalls(page)).length, 0);
        }
    },
    "closes with Escape": async (page) => {
        const before = await listenersAfterKey(page);
        const message = page.locator(".standard-error-body");
        const texts = await message.allTextContents();
        for (let i = 0; i < 3; i++) {
            await openPicker(page, { key: "Enter" });
            await page.keyboard.press("Escape");
            await pickerClosed(page);
            await focusIsBack(page);
            assert.equal(await listenersAfterKey(page), before);
            assert.deepEqual(await message.allTextContents(), texts);
            assert.equal((await walletCalls(page)).length, 0);
        }
    },
    "is a dialog of buttons with the wallets' names": async (page) => {
        await openPicker(page);
        const dialog = page.getByRole("dialog", { name: "Choose a wallet" });
        await dialog.waitFor({ timeout: 5000 });
        assert.equal(await dialog.getAttribute("aria-modal"), "true");
        for (const name of [
            "MetaMask Connect to your MetaMask Wallet",
            "SafePal Connect to your SafePal Wallet",
            "Close",
        ]) {
            await dialog
                .getByRole("button", { name, exact: true })
                .waitFor({ timeout: 5000 });
        }
        // The page behind is out of reach, but not its toasts.
        const isInert = (selector) =>
            page
                .locator(selector)
                .first()
                .evaluate((node) => Boolean(node.closest("[inert]")));
        assert.equal(await isInert("main, h1"), true);
        assert.equal(await isInert(".Toastify"), false);
        await axeFindsNothing(page);
    },
};

async function axeFindsNothing(page) {
    await page.evaluate(
        readFileSync(createRequire(import.meta.url).resolve("axe-core"), "utf8")
    );
    const found = await page.evaluate(async () => {
        const { violations } = await window.axe.run("#WEB3_CONNECT_MODAL_ID");
        return violations.map(({ id, nodes }) => [
            id,
            nodes.map((node) => node.failureSummary),
        ]);
    });
    assert.deepEqual(found, []);
}

for (const viewport of [PHONE, DESKTOP]) {
    for (const error of [false, true]) {
        const where = `at ${viewport.width} px${error ? " with a page error" : ""}`;
        for (const [part, check] of Object.entries(KEYBOARD)) {
            pickerTest(`the wallet picker ${part} ${where}`, viewport, { error }, check);
        }
    }
}

for (const key of ["Enter", "Space"]) {
    pickerTest(`${key} held on a wallet does not open the picker again`, DESKTOP, {}, async (page) => {
        await openPicker(page, { key: "Enter" });
        await page.keyboard.down(key);
        await pickerClosed(page);
        await hasFocus(walletButton(page));
        for (let i = 0; i < 3; i++) await page.keyboard.down(key);
        await page.keyboard.up(key);
        await isConnected(page);
        assert.equal(await pickerOptions(page).first().isVisible(), false);
        // The next press works.
        await page.keyboard.press(key);
        await pickerOptions(page).nth(1).waitFor();
    });
}

pickerTest("a wallet that refuses closes the picker, says so and connects nothing", PHONE, {}, async (page) => {
    await page.evaluate(() => {
        window.ethereum.request = async () => {
            throw Object.assign(new Error("User rejected"), { code: 4001 });
        };
    });
    await openPicker(page, { key: "Enter" });
    await page.keyboard.press("Enter");
    await pickerClosed(page);
    await focusIsBack(page);
    await saysNotConnected(page);
});

test("Enter held on Connect Wallet leaves the menu closed when no picker opens", { skip: !hasBuild }, async () => {
    // On a phone an injected wallet connects without the picker.
    const { page, context } = await openPage("/", {}, {}, {
        viewport: PHONE,
        userAgent: IPHONE,
    });
    try {
        await menuButton(page).click();
        await walletButton(page).focus();
        for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
        assert.equal(await menuButton(page).getAttribute("aria-expanded"), "false");
        await page.keyboard.up("Enter");
        await isConnected(page);
        assert.equal(await pickerOptions(page).first().isVisible(), false);
        await hasFocus(menuButton(page));
        await page.keyboard.press("Enter");
        assert.equal(await menuButton(page).getAttribute("aria-expanded"), "true");
    } finally {
        await context.close();
    }
});

pickerTest("Enter held on a wallet presses nothing when Shift+Tab is let go", DESKTOP, {}, async (page) => {
    await openPicker(page, { key: "Enter" });
    await page.keyboard.press("Tab");
    await focusIsOn(page, 1, "Tab to reach SafePal");
    await page.keyboard.down("Shift");
    await page.keyboard.down("Tab");
    await focusIsOn(page, 0, "Shift+Tab to reach MetaMask");
    await page.keyboard.down("Enter");
    await pickerClosed(page);
    await focusIsBack(page);
    await page.keyboard.up("Tab");
    await page.keyboard.up("Shift");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    assert.equal(await pickerOptions(page).first().isVisible(), false);
    // Let go, it works again.
    await page.keyboard.press("Enter");
    await pickerOptions(page).nth(1).waitFor();
});

for (const viewport of [PHONE, DESKTOP]) {
    pickerTest(`a double click on the wallet button leaves the picker open at ${viewport.width} px`, viewport, {}, async (page) => {
        if (await menuButton(page).isVisible()) await menuButton(page).click();
        await walletButton(page).dblclick();
        // Longer than the picker takes to fade out.
        await page.waitForTimeout(500);
        assert.equal(await pickerOptions(page).first().isVisible(), true);
        assert.equal((await walletCalls(page)).length, 0);
        await pickerOptions(page).first().click();
        await pickerClosed(page);
        await isConnected(page);
    });
}

/** Choose SafePal, which then shows its own prompt on the page and waits. */
async function askSafePal(page) {
    await page.evaluate(() => {
        window.__safePalWaits = new Promise((done) => (window.__answer = done));
    });
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await focusIsOn(page, 1, "Shift+Tab to reach SafePal");
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
        const prompt = document.createElement("button");
        prompt.id = "prompt";
        prompt.textContent = "Allow";
        prompt.onclick = () => window.__answer();
        // Beside the body, where an extension can put it.
        document.documentElement.append(prompt);
    });
}

const removePrompt = (page) =>
    page.locator("#prompt").evaluate((node) => node.remove());

pickerTest("a wallet's own prompt can be used while the picker waits for it", DESKTOP, {}, async (page) => {
    await openPicker(page, { key: "Enter" });
    await askSafePal(page);
    assert.equal(await page.locator("[aria-modal]").count(), 0);
    // Past the picker's own Close button.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await hasFocus(page.locator("#prompt"));
    await page.keyboard.press("Escape");
    assert.equal(await pickerOptions(page).first().isVisible(), true);
    await removePrompt(page);
    await page.evaluate(() => window.__answer());
    await pickerClosed(page);
    await isConnected(page);
    await focusIsBack(page);
});

for (const [path, change] of [
    ["/", "is removed"],
    ["/", "is hidden"],
    ["/bridge/", "is removed"],
    ["/bridge/", "is hidden"],
]) {
    pickerTest(`the focus comes back from a wallet's prompt that ${change} late on ${path}`, { width: 667, height: 375 }, { path }, async (page) => {
        const inline = page.locator(".bridge-wallet-inline button");
        if (path === "/") await openPicker(page, { key: "Enter" });
        else {
            await waitForQuiet(page);
            await inline.focus();
            await page.keyboard.press("Enter");
            await focusIsOn(page, 0, "the focus to move into the picker");
        }
        await askSafePal(page);
        await page.locator("#prompt").focus();
        await page.keyboard.down("Enter");
        await pickerClosed(page);
        await isConnected(page);
        await hasFocus(page.locator("#prompt"));
        if (change === "is removed") await removePrompt(page);
        else await page.locator("#prompt").evaluate((node) => (node.hidden = true));
        const target = path === "/" ? menuButton(page) : bridgeStatus(page);
        await hasFocus(target);
        await waitUntil(async () => (await coveredBy(target)) === null, {
            timeout: 5000,
            label: "the focus to be in sight",
        });
        // Still held down, the key presses nothing.
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        assert.equal(await menuButton(page).getAttribute("aria-expanded"), "false");
        assert.equal(await pickerOptions(page).first().isVisible(), false);
    });
}

for (const viewport of [
    { width: 667, height: 375 },
    { width: 320, height: 256 },
]) {
    pickerTest(`Close and the focused wallet are in view at ${viewport.width}x${viewport.height}`, viewport, {}, async (page) => {
        await openPicker(page);
        const close = page.getByRole("button", { name: "Close", exact: true });
        for (let at = 0; at < 2; at++) {
            await focusIsOn(page, at, `the focus to reach wallet ${at + 1}`);
            assert.equal(await coveredBy(close), null);
            const card = await page.locator(".web3modal-modal-card").boundingBox();
            const wallet = await pickerOptions(page).nth(at).boundingBox();
            const { y, height } = await close.boundingBox();
            assert.ok(y + height <= viewport.height, "Close is below the window");
            assert.ok(wallet.y >= card.y - 1, `wallet ${at + 1} is cut off above`);
            assert.ok(wallet.y + wallet.height <= y + 1, `wallet ${at + 1} is under Close`);
            await page.keyboard.press("Tab");
        }
    });
}

pickerTest("the focus is in sight when the window narrows under the picker", DESKTOP, {}, async (page) => {
    await openPicker(page, { key: "Enter" });
    await page.setViewportSize(PHONE);
    await page.keyboard.press("Escape");
    await pickerClosed(page);
    await focusIsBack(page);
});

pickerTest("going back closes the picker and leaves a page that works", PHONE, {}, async (page) => {
    await menuButton(page).click();
    await page.locator(".vinunft-header__menu a", { hasText: "Mint" }).click();
    await page.waitForURL("**/mint/");
    await page.locator("h1", { hasText: /mint/i }).first().waitFor();
    await openPicker(page, { key: "Enter" });
    await page.goBack();
    await pickerClosed(page);
    await page.locator("h1", { hasText: "Latest NFTs" }).waitFor();
    assert.equal(await page.locator("[inert]").count(), 0);
    assert.equal(await page.evaluate(() => document.body.style.overflow), "");
    await openPicker(page, { key: "Enter" });
    await focusIsOn(page, 0, "the focus to move into the picker");
    await page.keyboard.press("Escape");
    await pickerClosed(page);
    await focusIsBack(page);
});

pickerTest("a wallet that was asked can answer after going back a page", PHONE, {}, async (page) => {
    await menuButton(page).click();
    await page.locator(".vinunft-header__menu a", { hasText: "Mint" }).click();
    await page.waitForURL("**/mint/");
    await page.locator("h1", { hasText: /mint/i }).first().waitFor();
    await openPicker(page, { key: "Enter" });
    await askSafePal(page);
    await page.goBack();
    await page.locator("h1", { hasText: "Latest NFTs" }).waitFor();
    assert.equal(await pickerOptions(page).first().isVisible(), true);
    await removePrompt(page);
    await page.evaluate(() => window.__answer());
    await pickerClosed(page);
    await isConnected(page);
    await focusIsBack(page);
});

test("going back from one address to another closes the picker", { skip: !hasBuild }, async () => {
    const address = (digit) => `/address/?address=0x${digit.repeat(40)}`;
    const { page, context } = await openWithPicker(DESKTOP, { path: address("1") });
    try {
        // The page has no link to another address.
        await page.evaluate((to) => window.___navigate(to), address("2"));
        await page.waitForURL(`**${address("2")}`);
        await walletButton(page).click();
        await pickerOptions(page).nth(1).waitFor();
        await page.goBack();
        await pickerClosed(page);
        assert.equal(await page.locator("[inert]").count(), 0);
    } finally {
        await context.close();
    }
});

/** What the bridge page says about the route, above its wallet button. */
const bridgeStatus = (page) =>
    page.locator(".bridge-primary").locator("xpath=preceding-sibling::p[1]");

/** After the bridge page's button has gone, the visitor is still beside it. */
async function isBesideBridgeButton(page) {
    const status = bridgeStatus(page);
    await hasFocus(status);
    assert.match(await status.textContent(), /^Wallet connected\. /);
    await waitUntil(async () => (await coveredBy(status, 0.1)) === null, {
        timeout: 5000,
        label: "nothing to cover the focus",
    });
}

for (const viewport of [PHONE, { width: 667, height: 375 }, DESKTOP]) {
    for (const chainId of [undefined, "0x1"]) {
        const where = `at ${viewport.width}x${viewport.height}${
            chainId ? " on another network" : ""
        }`;
        pickerTest(`the bridge page's own button opens the picker ${where}`, viewport, { path: "/bridge/", chainId }, async (page) => {
            const button = page.locator(".bridge-wallet-inline button");
            // The form moves until the page has given up on its list of routes.
            await waitForQuiet(page);
            if (await menuButton(page).isVisible()) await menuButton(page).click();
            await button.click();
            assert.equal(await menuButton(page).getAttribute("aria-expanded"), "false");
            await walletsInReach(page);
            await page.keyboard.press("Escape");
            await pickerClosed(page);
            await hasFocus(button);

            // Just under the header, which then covers the text above it.
            await button.evaluate((node) => {
                const header = document.querySelector(".vinunft-header-shell");
                const isSticky = getComputedStyle(header).position === "sticky";
                const under = isSticky ? header.offsetHeight : 0;
                scrollBy(0, node.getBoundingClientRect().top - under - 8);
            });
            await page.keyboard.press("Enter");
            await focusIsOn(page, 0, "the focus to move into the picker");
            // The header grows once it knows the network, after the focus moved.
            await delayWallet(page, "eth_chainId", 600);
            await page.keyboard.press("Enter");
            await button.waitFor({ state: "detached" });
            if (chainId) await page.locator(".vinunft-header__network-alert").waitFor();
            await isBesideBridgeButton(page);
            const ring = await bridgeStatus(page).evaluate(
                (node) => getComputedStyle(node).outlineStyle
            );
            assert.notEqual(ring, "none");
            await page.keyboard.press("Tab");
            await hasFocus(page.locator(".bridge-official-link"));
        });
    }
}

test("the bridge page's own button passes the focus on where a click does not focus it", { skip: !hasBuild }, async () => {
    // On a phone an injected wallet connects without the picker.
    const { page, context } = await openPage("/", {}, {}, {
        viewport: PHONE,
        userAgent: IPHONE,
    });
    try {
        await menuButton(page).click();
        await page.locator(".vinunft-header__menu a", { hasText: "Bridge" }).click();
        const button = page.locator(".bridge-wallet-inline button");
        await button.waitFor();
        await waitForQuiet(page);
        // Gatsby focuses this around each new page. Safari does too when a
        // button inside it is clicked, instead of focusing the button.
        await hasFocus(page.locator("#gatsby-focus-wrapper"));
        await button.evaluate((node) =>
            node.addEventListener("mousedown", (event) => {
                event.preventDefault();
                document.getElementById("gatsby-focus-wrapper").focus();
            })
        );
        await button.click();
        await button.waitFor({ state: "detached" });
        await isBesideBridgeButton(page);
    } finally {
        await context.close();
    }
});

/** The pages that say themselves that they could not read, and where. */
const OWN_ERRORS = {
    "/activity/": ".nft-scan-error",
    "/marketplace/": ".notification.is-danger",
    [`/address/?address=${TEST_ACCOUNT}`]: ".notification.is-danger",
};

for (const [from, path] of [
    ...Object.keys(OWN_ERRORS).map((path) => ["/", path]),
    ["/nft/?type=image&id=1", "/activity/"],
]) {
    const own = OWN_ERRORS[path];
    test(`an outage is shown once on ${path.split("?")[0]} after ${from.split("?")[0]}`, { skip: !hasBuild }, async () => {
        const { page, context } = await openPage("/media/", null, {}, { viewport: DESKTOP });
        try {
            await page.route("https://rpc.vinuchain.org/**", (route) => route.abort());
            await page.evaluate((to) => window.___navigate(to), from);
            await pageError(page).waitFor();
            await page.evaluate((to) => window.___navigate(to), path);
            await page.locator(own).waitFor();
            assert.equal(await pageError(page).count(), 0);

            // Another error is still shown there.
            await pressConnect(page);
            await pageError(page).filter({ hasText: /^No wallet found/ }).waitFor();
            assert.equal(await page.locator(own).count(), 1);
        } finally {
            await context.close();
        }
    });
}

/** Fail the wallet's calls of one contract function from now on. */
const failCalls = (page, which, fn) =>
    page.evaluate((selector) => {
        const { request } = window.ethereum;
        window.ethereum.request = async (call) => {
            if (call.method === "eth_call" && call.params[0].data.startsWith(selector)) {
                window.__failed = (window.__failed ?? 0) + 1;
                throw Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 });
            }
            return request(call);
        };
    }, ifaces[which].getSighash(fn));

const SELLER = "0x00000000000000000000000000000000000d1ea5";

const buy = async (page) => {
    await openModal(page, /^Buy$/);
    await waitUntil(() => footerButton(page).isEnabled(), { label: "the buy button" });
    await footerButton(page).click();
};

for (const [what, seller, act, message] of [
    [
        "the marketplace's approval",
        TEST_ACCOUNT,
        (page) => failCalls(page, "text", "isApprovedForAll").then(() => connectWallet(page)),
        /^VinuChain's public RPC is busy or unreachable/,
    ],
    [
        "a listing that cannot be read",
        SELLER,
        async (page) => {
            await connectWallet(page);
            await failCalls(page, "marketplace", "getListing");
            await buy(page);
        },
        /^Could not check the listing before buying/,
    ],
    [
        "a listing that was sold",
        SELLER,
        async (page) => {
            await connectWallet(page);
            const nft = config.contractAddresses.v1.text;
            const none = `0x${"0".repeat(40)}`;
            await setChainAnswers(
                page,
                chainAnswers([{ to: "marketplace", fn: "getListing", args: [nft, 1, 0], returns: [[none, 0, none, 0]] }])
            );
            await buy(page);
        },
        /^This listing is no longer available/,
    ],
]) {
    for (const next of ["/media/", "/nft/?type=text&id=2"]) {
        test(`an error about ${what} is gone on ${next.split("?")[0]}`, { skip: !hasBuild }, async () => {
            const plenty = `1${"0".repeat(21)}`;
            const answers = {
                ...nftPageAnswers({ id: 2 }),
                ...nftPageAnswers({
                    listings: [{ paymentToken: "wvc", price: "1.5", seller, amount: 3 }],
                    balances: { [seller]: 5 },
                    approvals: { [seller]: true },
                    allowance: plenty,
                }),
                ...chainAnswers([{ to: "wvc", fn: "balanceOf", args: [TEST_ACCOUNT], returns: [plenty] }]),
            };
            const { page, context } = await openPage(
                "/nft/?type=text&id=1",
                { chain: { answers, blockNumber: BLOCK } },
                walletChainRpc,
                { viewport: DESKTOP }
            );
            try {
                await act(page);
                await pageError(page).filter({ hasText: message }).waitFor();
                await page.evaluate((to) => window.___navigate(to), next);
                await page.waitForURL(`**${next}`);
                await pageError(page).waitFor({ state: "detached", timeout: 5000 });
            } finally {
                await context.close();
            }
        });
    }
}

for (const read of ["uri", "authorOf"]) {
    test(`an error reading ${read} of one address's cards is gone on the next address`, { skip: !hasBuild }, async () => {
        const other = `0x${"2".repeat(40)}`;
        const logs = [
            rawLog("text", config.contractAddresses.v1.text, "TransferSingle", [TEST_ACCOUNT, `0x${"0".repeat(40)}`, TEST_ACCOUNT, 1, 1], config.firstBlocks.v1.text + 1),
        ];
        const { page, context } = await openPage(
            `/address/?address=${TEST_ACCOUNT}`,
            null,
            {
                eth_blockNumber: BLOCK,
                eth_getLogs: (body) => answerLogs(logs, body),
                eth_call: (body) => {
                    if (body.params[0].data.startsWith(ifaces.text.getSighash(read))) throw new Error("the node is down");
                    return `0x${"0".repeat(64)}`;
                },
            },
            { viewport: DESKTOP }
        );
        try {
            await pageError(page).waitFor();
            await page.evaluate((to) => window.___navigate(to), `/address/?address=${other}`);
            await page.waitForURL(`**${other}`);
            await pageError(page).waitFor({ state: "detached", timeout: 5000 });
        } finally {
            await context.close();
        }
    });
}

test("a read that fails after the visitor left says nothing on the next page", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage("/media/", null, {}, { viewport: DESKTOP });
    try {
        const held = [];
        await page.route("https://rpc.vinuchain.org/**", (route) => held.push(route));
        await page.locator(".vinunft-header__home").click();
        await waitUntil(() => held.length > 0, { label: "the home page to read" });
        await page.evaluate(() => window.___navigate("/media/"));
        await page.locator(".media-kit-page").waitFor();
        await page.unroute("https://rpc.vinuchain.org/**");
        await page.route("https://rpc.vinuchain.org/**", (route) => route.abort());
        for (const route of held) await route.abort();
        // It tries again, and then gives up.
        await waitForQuiet(page);
        await page.waitForTimeout(300);
        assert.equal(await pageError(page).count(), 0);
    } finally {
        await context.close();
    }
});

for (const [from, message] of [
    ["/", /./],
    ["/vault/", /^Could not check ownership/],
]) {
    test(`the read error of ${from} is not put on the next page, even for a moment`, { skip: !hasBuild }, async () => {
        const { page, context } = await openPage("/media/", {}, {}, { viewport: DESKTOP });
        try {
            if (from === "/vault/") {
                await pressConnect(page);
                await isConnected(page);
                await page.evaluate(() => {
                    window.__walletErrors = { eth_call: true };
                });
            }
            await page.route("https://rpc.vinuchain.org/**", (route) => route.abort());
            await page.evaluate((to) => window.___navigate(to), from);
            await pageError(page).filter({ hasText: message }).waitFor();
            await page.evaluate(() => {
                // From the moment that the page is gone.
                const strip = document.querySelector(".message.is-danger");
                window.__again = 0;
                new MutationObserver((changes) => {
                    for (const { addedNodes } of changes) {
                        for (const node of addedNodes) {
                            const has = node.querySelector?.(".standard-error-body") ?? node.matches?.(".standard-error-body");
                            if (has && !strip.isConnected) window.__again++;
                        }
                    }
                }).observe(document, { subtree: true, childList: true });
                window.___navigate("/media/");
            });
            await page.locator(".media-kit-page").waitFor();
            await page.waitForTimeout(300);
            assert.equal(await page.evaluate(() => window.__again), 0);
            assert.equal(await pageError(page).count(), 0);
        } finally {
            await context.close();
        }
    });
}

async function mintText(page) {
    await page.locator("select#content").selectOption("text/plain");
    await page.locator('input[name="title"]').fill("Hello");
    await page.locator('input[name="description"]').fill("A test");
    await page.locator("textarea.textarea").fill("Hello world");
    await page.locator("button", { hasText: /^Mint$/ }).click();
}

test("a mint that stops before its transaction says so on the next page too", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage("/mint/", {}, {}, { viewport: DESKTOP });
    try {
        await pressConnect(page);
        await isConnected(page);
        await page.locator('input[name="title"]').fill("Art");
        await page.locator('input[name="description"]').fill("An image");
        // There is no upload service here.
        await page.locator("input.file-input").setInputFiles({ name: "art.png", mimeType: "image/png", buffer: png() });
        await page.locator('img[src^="blob:"]').first().waitFor();
        await page.locator("button", { hasText: /^Mint$/ }).click();
        await pageError(page).waitFor();
        const message = await pageError(page).textContent();
        assert.equal((await sends(page)).length, 0);
        await page.evaluate(() => window.___navigate("/media/"));
        await page.locator(".media-kit-page").waitFor();
        await page.waitForTimeout(300);
        assert.equal(await pageError(page).textContent({ timeout: 1000 }), message);
    } finally {
        await context.close();
    }
});

for (const [what, path, which, fn] of [
    ["a card's address", "/", "text", "uri"],
    ["a card's creator", "/", "text", "authorOf"],
    ["the vault", "/vault/", "text", "lastTokenId"],
    ["the marketplace's approval", "/nft/?type=text&id=1", "text", "isApprovedForAll"],
]) {
    test(`an error that came along is not replaced when ${what} cannot be read`, { skip: !hasBuild }, async () => {
        const answers = {
            ...nftPageAnswers({
                listings: [{ paymentToken: "wvc", price: "1.5", seller: TEST_ACCOUNT, amount: 3 }],
                balances: { [TEST_ACCOUNT]: 5 },
            }),
            ...chainAnswers([{ to: "text", fn: "lastTokenId", returns: [1] }]),
        };
        const { page, context } = await openPage("/media/", { chain: { answers, blockNumber: BLOCK } }, walletChainRpc, { viewport: DESKTOP });
        try {
            await connectWallet(page);
            await addSafePal(page);
            await page.evaluate(() => {
                window.safepalProvider.request = async () => {
                    throw Object.assign(new Error("User rejected"), { code: 4001 });
                };
            });
            await openPicker(page);
            await pickerOptions(page).filter({ hasText: "SafePal" }).click();
            const error = pageError(page).filter({ hasText: /did not connect/ });
            await error.waitFor();
            await failCalls(page, which, fn);
            await page.evaluate((to) => window.___navigate(to), path);
            await waitUntil(() => page.evaluate(() => window.__failed > 0), { label: "the read to fail" });
            await page.waitForTimeout(300);
            assert.equal(await error.count(), 1);
        } finally {
            await context.close();
        }
    });
}

test("an error about a transaction stays, with the words of a read error too", { skip: !hasBuild }, async () => {
    const chain = { answers: nftPageAnswers(), blockNumber: BLOCK };
    const { page, context } = await openPage("/media/", { chain }, {}, { viewport: DESKTOP });
    const failing = (method) =>
        page.evaluate((method) => {
            window.__walletErrors = { [method]: true };
        }, method);
    try {
        await pressConnect(page);
        await isConnected(page);
        await failing("eth_call");
        await page.locator(".vinunft-header__home").click();
        await pageError(page).waitFor();
        const message = await pageError(page).textContent();
        await page.getByRole("button", { name: "Close the error" }).click();

        await failing("eth_sendTransaction");
        await page.locator(".vinunft-header__menu a", { hasText: "Mint" }).click();
        await mintText(page);
        await pageError(page).waitFor();
        assert.equal(await pageError(page).textContent(), message);
        for (const path of ["/media/", "/nft/?type=text&id=1"]) {
            await page.evaluate((to) => window.___navigate(to), path);
            await page.waitForURL(`**${path}`);
            await waitForQuiet(page);
            assert.equal(await pageError(page).textContent(), message, path);
        }

        // Closed, its words are again only those of a read error.
        await page.getByRole("button", { name: "Close the error" }).click();
        await failing("eth_call");
        await page.locator(".vinunft-header__home").click();
        await pageError(page).waitFor();
        assert.equal(await pageError(page).textContent(), message);
        await page.evaluate(() => window.___navigate("/media/"));
        await pageError(page).waitFor({ state: "detached", timeout: 5000 });
    } finally {
        await context.close();
    }
});

for (const presses of [1, 2]) {
    for (const [path, isRead] of [
        ["/activity/", (page) => page.locator("h1", { hasText: "Recent Activity" }).waitFor()],
        ["/", waitForQuiet],
        ["/nft/?type=image&id=1", waitForQuiet],
        [`/address/?address=${TEST_ACCOUNT}`, (page) => page.locator(".notification.is-danger").waitFor()],
    ]) {
        test(`a wallet error comes along to ${path.split("?")[0]}, once, after ${presses} presses, and what cannot be read there does not replace it`, { skip: !hasBuild }, async () => {
            const { page, context } = await openPage("/media/", null, {}, { viewport: DESKTOP });
            try {
                await pressConnect(page);
                const message = await pageError(page).textContent();
                if (presses > 1) await pressAgainSaysSo(page);
                await page.route("https://rpc.vinuchain.org/**", (route) => route.abort());
                await page.evaluate(() => {
                    window.__inserted = 0;
                    new MutationObserver((changes) => {
                        for (const { addedNodes } of changes) {
                            for (const node of addedNodes) {
                                if (node.querySelector?.(".standard-error-body")) window.__inserted++;
                            }
                        }
                    }).observe(document, { subtree: true, childList: true });
                });
                await page.evaluate((to) => window.___navigate(to), path);
                await page.waitForURL(`**${path}`);
                await isRead(page);
                assert.equal(await pageError(page).textContent(), message);
                assert.equal(await page.evaluate(() => window.__inserted), 1);
            } finally {
                await context.close();
            }
        });
    }
}

test("the focus stays with the message when the button for the rest of it goes", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage("/media/", null, {}, { viewport: { width: 568, height: 320 } });
    try {
        await pressConnect(page);
        await pageError(page).waitFor();
        const toggle = page.locator(".page-error__toggle");
        assert.equal(await toggle.count(), 0);
        // A toast takes its room.
        await page.evaluate(() => {
            const toast = document.createElement("div");
            toast.className = "Toastify__toast";
            document.body.append(toast);
        });
        await toggle.focus();
        await page.evaluate(() => document.querySelector(".Toastify__toast").remove());
        await toggle.waitFor({ state: "detached" });
        await hasFocus(page.locator(".message-body"));
    } finally {
        await context.close();
    }
});

test("a browser without :has() leaves room for toasts at all times", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage("/media/", null, {}, { viewport: DESKTOP });
    try {
        await pressConnect(page);
        await pageError(page).waitFor();
        const right = () =>
            page.locator(".message.is-danger").evaluate((node) => getComputedStyle(node).right);
        assert.equal(await right(), "12px");
        // Such a browser skips every rule that needs it.
        await page.evaluate(() => {
            const drop = (parent) => {
                for (let i = parent.cssRules.length - 1; i >= 0; i--) {
                    const rule = parent.cssRules[i];
                    if ((rule.selectorText ?? rule.conditionText ?? "").includes(":has(")) parent.deleteRule(i);
                    else if (rule.cssRules && !rule.selectorText) drop(rule);
                }
            };
            for (const sheet of document.styleSheets) drop(sheet);
        });
        assert.equal(await right(), "352px");
    } finally {
        await context.close();
    }
});

// --- No wallet, or one that does not connect ----------------------------------

const VISITORS = {
    "on a phone": { viewport: PHONE, userAgent: IPHONE },
    "in a narrow window": { viewport: PHONE },
    // Where the message has the least room to be shown whole.
    "at 320 px": { viewport: { width: 320, height: 568 }, userAgent: IPHONE },
    "at 360 px": { viewport: { width: 360, height: 640 }, userAgent: IPHONE },
    // The error leaves room beside it for toasts, but only if there are any.
    "on a phone on its side": { viewport: { width: 568, height: 320 }, userAgent: IPHONE },
    "on a computer": { viewport: DESKTOP },
};

const ALL_PAGES = [
    "/",
    "/activity/",
    `/address/?address=${TEST_ACCOUNT}`,
    "/bridge/",
    "/marketplace/",
    "/media/",
    "/mint/",
    "/nft/?type=image&id=1",
    "/vault/",
];

const pressConnect = async (page) => {
    if (await menuButton(page).isVisible()) await menuButton(page).click();
    await walletButton(page).click();
};

/** The page shows this error, and does not look connected. */
async function saysError(page, message) {
    await pageError(page).filter({ hasText: message }).waitFor({ timeout: 5000 });
    const alert = page.getByRole("alert").filter({ has: pageError(page) });
    assert.equal(await alert.count(), 1);
    assert.equal(await coveredBy(page.locator(".message-body", { has: alert })), null);
    // All of it, without a button to show the rest.
    assert.equal(await page.locator(".page-error__toggle").count(), 0);
    // Bounded: staying disconnected is the absence of a change.
    await page.waitForTimeout(300);
    assert.equal(await walletButton(page).textContent(), "Connect Wallet");
    assert.equal(await page.locator(".is-connected").count(), 0);
    assert.equal(await page.locator(".Toastify__toast").count(), 0);
}

/** The same message again is a new alert, which a screen reader announces. */
async function pressAgainSaysSo(page) {
    const message = await pageError(page).textContent();
    await pageError(page).evaluate((node) => {
        node.closest("[role=alert]").dataset.old = "";
    });
    await pressConnect(page);
    await page
        .locator("[role=alert]:not([data-old])", { hasText: message })
        .waitFor({ timeout: 5000 });
}

const saysNotConnected = (page) => saysError(page, /^That wallet did not connect\. /);

for (const [who, options] of Object.entries(VISITORS)) {
    const isMain = ["on a phone", "on a computer"].includes(who);
    for (const path of isMain ? ALL_PAGES : ["/"]) {
        test(`without a wallet, ${path.split("?")[0]} says how to get one ${who}`, { skip: !hasBuild }, async () => {
            const { page, context, errors } = await openPage(path, null, {}, options);
            try {
                // These two can still put up an error of their own.
                if (/^\/(nft|$)/.test(path)) await waitForQuiet(page);
                await pressConnect(page);
                await saysError(page, /^No wallet found\. .*metamask\.io.*safepal\.com.*On a phone/);
                assert.equal(await pickerOptions(page).count(), 0);
                await pressAgainSaysSo(page);
                assert.deepEqual(errors, []);
            } finally {
                await context.close();
            }
        });
    }

    for (const [problem, answers] of Object.entries({
        "refuses to connect": { eth_requestAccounts: "refuse" },
        "answers without an account": { eth_requestAccounts: [], eth_accounts: [] },
        "cannot give its accounts": { eth_accounts: "refuse" },
    })) {
        test(`a wallet that ${problem} leaves an error and no connection ${who}`, { skip: !hasBuild }, async () => {
            const { page, context, errors } = await openPage("/", {}, {}, options);
            try {
                await page.evaluate((answers) => {
                    const { request } = window.ethereum;
                    window.__recover = () => (window.ethereum.request = request);
                    window.ethereum.request = async (call) => {
                        const answer = answers[call.method];
                        if (answer === "refuse") {
                            throw Object.assign(new Error("User rejected"), { code: 4001 });
                        }
                        return answer ?? request(call);
                    };
                }, answers);
                await pressConnect(page);
                await saysNotConnected(page);
                await pressAgainSaysSo(page);
                // It listens to nothing the wallet says later.
                await emit(page, "chainChanged", "0xcf");
                await emit(page, "accountsChanged", [TEST_ACCOUNT]);
                await saysNotConnected(page);

                await page.evaluate(() => window.__recover());
                await pressConnect(page);
                await isConnected(page);
                await pageError(page).waitFor({ state: "detached" });
                assert.deepEqual(errors, []);
            } finally {
                await context.close();
            }
        });
    }

    test(`a page that connects without a picker says so ${who}`, { skip: !hasBuild }, async () => {
        const { page, context, errors } = await openPage("/", {}, {}, options);
        try {
            const isNarrow = await menuButton(page).isVisible();
            await pressConnect(page);
            await isConnected(page);
            const toast = page.getByRole("alert").filter({ hasText: "Wallet connected" });
            if (isNarrow) {
                await toast.waitFor({ timeout: 5000 });
                await waitUntil(async () => (await coveredBy(toast)) === null, {
                    timeout: 5000,
                    label: "the message to be in sight",
                });
                assert.equal(await coveredBy(menuButton(page)), null);
                assert.equal(await menuButton(page).getAttribute("aria-expanded"), "false");
            } else {
                // The button is in sight, and says it.
                assert.equal(await coveredBy(walletButton(page)), null);
                await page.waitForTimeout(300);
                assert.equal(await toast.count(), 0);
            }
            assert.equal(await pickerOptions(page).first().isVisible(), false);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });

    test(`Frame's extension connects like any other wallet ${who}`, { skip: !hasBuild }, async () => {
        // A stand-in for it: an injected wallet with Frame's flag.
        const { page, context, errors } = await openPage("/", {}, {}, options);
        try {
            await page.evaluate(() => {
                delete window.ethereum.isMetaMask;
                window.ethereum.isFrame = true;
            });
            await pressConnect(page);
            await isConnected(page);
            assert.equal(await page.locator(".vinunft-wallet__status.is-connected").count(), 1);
            assert.equal(await pageError(page).count(), 0);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });
}

for (const viewport of [PHONE, DESKTOP]) {
    pickerTest(`a second wallet that refuses leaves the first one connected at ${viewport.width} px`, viewport, {}, async (page) => {
        await openPicker(page);
        await pickerOptions(page).first().click();
        await isConnected(page);
        await page.evaluate(() => {
            window.safepalProvider.request = async () => {
                throw Object.assign(new Error("User rejected"), { code: 4001 });
            };
        });
        await openPicker(page);
        await pickerOptions(page).filter({ hasText: "SafePal" }).click();
        await pickerClosed(page);
        await pageError(page).filter({ hasText: /did not connect/ }).waitFor({ timeout: 5000 });
        assert.equal(await walletButton(page).textContent(), "Change Wallet");
        // Another account of the first wallet says nothing about the second.
        await emit(page, "accountsChanged", [TEST_ACCOUNT]);
        await page.waitForTimeout(300);
        assert.equal(await pageError(page).count(), 1);
        // The page still follows the first wallet.
        await emit(page, "accountsChanged", []);
        await waitForUnconnectedHeader(page);
        assert.equal(await page.locator(".is-connected").count(), 0);
    });
}

/** Report the account just before answering, as MetaMask does after a lock. */
const reportsAccountFirst = (page) =>
    page.evaluate((account) => {
        const { request } = window.ethereum;
        window.ethereum.request = async (call) => {
            const answer = await request(call);
            if (call.method === "eth_requestAccounts") {
                for (const handler of window.ethereum._events.accountsChanged) handler([account]);
            }
            return answer;
        };
    }, TEST_ACCOUNT);

/** Answer SafePal's account requests with `answer`, once the test lets it. */
const holdSafePal = (page, answer) =>
    page.evaluate((answer) => {
        const { request } = window.safepalProvider;
        const held = new Promise((done) => (window.__answer = done));
        window.__isAsked = false;
        window.safepalProvider.request = async (call) => {
            if (call.method !== "eth_accounts") return request(call);
            window.__isAsked = true;
            await held;
            return answer;
        };
    }, answer);

/** Ask SafePal, which does not answer yet, and connect the other wallet. */
async function connectPastSafePal(page) {
    await openPicker(page);
    await pickerOptions(page).filter({ hasText: "SafePal" }).click();
    await waitUntil(() => page.evaluate(() => window.__isAsked), { label: "SafePal to be asked" });
    await pickerClosed(page);
    await openPicker(page);
    await pickerOptions(page).first().click();
    await isConnected(page);
}

pickerTest("a wallet that answers late connects if the newer one has left", DESKTOP, {}, async (page) => {
    await holdSafePal(page, [TEST_ACCOUNT]);
    await connectPastSafePal(page);
    await emit(page, "accountsChanged", []);
    await waitForUnconnectedHeader(page);
    await page.evaluate(() => window.__answer());
    await isConnected(page);
});

for (const answer of [[TEST_ACCOUNT], []]) {
    pickerTest(`a wallet that answers late with ${answer.length} accounts does not replace a newer one`, DESKTOP, {}, async (page) => {
        await holdSafePal(page, answer);
        await connectPastSafePal(page);
        await page.evaluate(() => window.__answer());
        // Bounded: staying on the first wallet is the absence of a change.
        await page.waitForTimeout(600);
        assert.equal(await pageError(page).count(), 0);
        // The page still follows the first one.
        await emit(page, "accountsChanged", []);
        await waitForUnconnectedHeader(page);
    });
}

pickerTest("the first wallet, chosen again after another one took its place, is asked once", DESKTOP, {}, async (page) => {
    await openPicker(page);
    await pickerOptions(page).first().click();
    await isConnected(page);
    await holdSafePal(page, [TEST_ACCOUNT]);
    await openPicker(page);
    await pickerOptions(page).filter({ hasText: "SafePal" }).click();
    await waitUntil(() => page.evaluate(() => window.__isAsked), { label: "SafePal to be asked" });
    await pickerClosed(page);
    await page.evaluate(() => {
        const { request } = window.ethereum;
        window.ethereum.request = async (call) => {
            if (call.method === "eth_requestAccounts") {
                await new Promise((done) => (window.__approve = done));
            }
            return request(call);
        };
    });
    await openPicker(page);
    await pickerOptions(page).first().click();
    await waitUntil(() => page.evaluate(() => !!window.__approve), { label: "the first wallet to be asked" });
    await page.evaluate(() => window.__answer());
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__approve());
    await page.waitForTimeout(600);
    assert.equal((await permissionRequests(page)).length, 0);
    assert.equal(await walletButton(page).textContent(), "Change Wallet");
});

pickerTest("a wallet that dropped out behind the picker can be chosen again", DESKTOP, {}, async (page) => {
    await openPicker(page);
    await pickerOptions(page).first().click();
    await isConnected(page);
    await openPicker(page);
    await emit(page, "accountsChanged", []);
    await waitForUnconnectedHeader(page);
    await pickerOptions(page).first().click();
    await pickerClosed(page);
    await isConnected(page);
});

pickerTest("a wallet that locked behind the picker and is unlocked from it is asked once", DESKTOP, {}, async (page) => {
    await openPicker(page);
    await pickerOptions(page).first().click();
    await isConnected(page);
    await openPicker(page);
    await emit(page, "accountsChanged", []);
    await waitForUnconnectedHeader(page);
    await reportsAccountFirst(page);
    await pickerOptions(page).first().click();
    await pickerClosed(page);
    await isConnected(page);
    await page.waitForTimeout(300);
    assert.equal((await permissionRequests(page)).length, 0);
});

pickerTest("a second wallet that refuses says so after a slow first one connected", DESKTOP, {}, async (page) => {
    await page.evaluate(() => {
        const { ethereum, safepalProvider } = window;
        const { request } = ethereum;
        const hold = (name) => new Promise((done) => (window[name] = done));
        const [slow, declined] = [hold("__answer"), hold("__decline")];
        window.__asked = [];
        ethereum.request = async (call) => {
            if (call.method === "eth_accounts") {
                window.__asked.push("first");
                await slow;
            }
            return request(call);
        };
        safepalProvider.request = async (call) => {
            if (call.method !== "eth_requestAccounts") return request(call);
            window.__asked.push("second");
            await declined;
            throw Object.assign(new Error("User rejected"), { code: 4001 });
        };
    });
    const isAsked = (who) =>
        waitUntil(() => page.evaluate((who) => window.__asked.includes(who), who), { label: `the ${who} wallet to be asked` });
    await openPicker(page);
    await pickerOptions(page).first().click();
    await isAsked("first");
    await pickerClosed(page);
    await openPicker(page);
    await pickerOptions(page).filter({ hasText: "SafePal" }).click();
    await isAsked("second");
    await page.evaluate(() => window.__answer());
    await isConnected(page);
    await page.evaluate(() => window.__decline());
    await pageError(page).filter({ hasText: /did not connect/ }).waitFor({ timeout: 5000 });
    assert.equal(await walletButton(page).textContent(), "Change Wallet");
});

test("a wallet that connects takes away an error about reading", { skip: !hasBuild }, async () => {
    const down = () => {
        throw new Error("the node is down");
    };
    const { page, context } = await openPage("/", {}, { eth_call: down }, { viewport: DESKTOP });
    try {
        await pageError(page).waitFor();
        await pressConnect(page);
        await isConnected(page);
        await pageError(page).waitFor({ state: "detached", timeout: 5000 });
    } finally {
        await context.close();
    }
});

test("a wallet that connects again by itself takes the error away", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage("/", {}, {}, { viewport: DESKTOP });
    try {
        await pressConnect(page);
        await isConnected(page);
        await emit(page, "accountsChanged", []);
        await waitForUnconnectedHeader(page);
        await page.evaluate(() => {
            window.__walletErrors = { eth_requestAccounts: true };
        });
        await pressConnect(page);
        await saysNotConnected(page);
        await emit(page, "accountsChanged", [TEST_ACCOUNT]);
        await isConnected(page);
        await pageError(page).waitFor({ state: "detached" });
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a wallet that changes its network while it connects is not stuck on the old one", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage("/", {}, {}, { viewport: DESKTOP });
    try {
        await page.evaluate(() => {
            const { request } = window.ethereum;
            let chainId = "0xcf";
            let networkWasRead;
            const read = new Promise((done) => (networkWasRead = done));
            window.ethereum.request = async (call) => {
                if (call.method === "eth_chainId") {
                    // Once this answer has arrived.
                    setTimeout(networkWasRead, 50);
                    return chainId;
                }
                if (call.method === "net_version") return String(parseInt(chainId, 16));
                if (call.method === "eth_accounts" && chainId === "0xcf") {
                    await read;
                    chainId = "0x1";
                }
                return request(call);
            };
        });
        await pressConnect(page);
        await isConnected(page);
        await page.locator(".vinunft-header__network-alert").waitFor({ timeout: 5000 });
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("a wallet that cannot report changes still connects", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage("/", {}, {}, { viewport: DESKTOP });
    try {
        await page.evaluate(() => {
            delete window.ethereum.on;
            delete window.ethereum.removeListener;
        });
        await pressConnect(page);
        await isConnected(page);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

for (const who of ["on a phone", "on a computer"]) {
    test(`a wallet that the bridge page asked can answer on the next page ${who}`, { skip: !hasBuild }, async () => {
        const { page, context, errors } = await openPage("/bridge/", {}, {}, VISITORS[who]);
        try {
            await page.evaluate(() => {
                const { request } = window.ethereum;
                const held = new Promise((done) => (window.__answer = done));
                window.ethereum.request = async (call) => {
                    if (call.method === "eth_accounts") await held;
                    return request(call);
                };
            });
            await waitForQuiet(page);
            await page.locator(".bridge-wallet-inline button").click();
            await page.evaluate(() => window.___navigate("/media/"));
            await page.locator(".media-kit-page").waitFor();
            assert.equal(await walletButton(page).textContent(), "Connect Wallet");
            await page.evaluate(() => window.__answer());
            await isConnected(page);
            const toast = page.getByRole("alert").filter({ hasText: "Wallet connected" });
            if (await menuButton(page).isVisible()) await toast.waitFor({ timeout: 5000 });
            else {
                await page.waitForTimeout(300);
                assert.equal(await toast.count(), 0);
            }
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });
}

test("the error does not cover the bridge page's own button", { skip: !hasBuild }, async () => {
    const { page, context } = await openPage("/bridge/", null, {}, { viewport: PHONE });
    try {
        await waitForQuiet(page);
        const button = page.locator(".bridge-wallet-inline button");
        // At the bottom of the window, where the error goes.
        await button.evaluate((node) => {
            node.focus({ preventScroll: true });
            scrollBy(0, node.getBoundingClientRect().bottom - innerHeight + 10);
        });
        await page.keyboard.press("Enter");
        await pageError(page).waitFor();
        await waitUntil(
            async () => {
                const { y, height } = await button.boundingBox();
                const strip = await page.locator(".message.is-danger").boundingBox();
                return y + height <= strip.y;
            },
            { timeout: 5000, label: "the button to be clear of the error" }
        );
        await hasFocus(button);
    } finally {
        await context.close();
    }
});

for (const who of ["on a phone", "on a computer"]) {
    test(`a wallet that reports its account just before it answers is asked once ${who}`, { skip: !hasBuild }, async () => {
        // MetaMask does, when it was locked or the site was removed from it.
        const { page, context, errors } = await openPage("/", {}, {}, VISITORS[who]);
        try {
            await pressConnect(page);
            await isConnected(page);
            const toast = page.getByRole("alert").filter({ hasText: "Wallet connected" });
            const isNarrow = await menuButton(page).isVisible();
            if (isNarrow) {
                await toast.waitFor();
                await page.locator(".Toastify__toast").getByRole("button", { name: "close" }).click();
                await toast.waitFor({ state: "detached" });
            }
            await emit(page, "accountsChanged", []);
            await waitForUnconnectedHeader(page);
            await reportsAccountFirst(page);
            await pressConnect(page);
            await isConnected(page);
            if (isNarrow) await toast.waitFor({ timeout: 5000 });
            await page.waitForTimeout(300);
            assert.equal((await permissionRequests(page)).length, 0);
            assert.deepEqual(errors, []);
        } finally {
            await context.close();
        }
    });
}

test("pressed twice, a request that fails after the other connected shows no error", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage("/", {}, {}, { viewport: DESKTOP });
    try {
        await page.evaluate(() => {
            const { request } = window.ethereum;
            let asked = 0;
            window.ethereum.request = async (call) => {
                if (call.method === "eth_requestAccounts" && ++asked === 2) {
                    await new Promise((done) => (window.__decline = done));
                    throw Object.assign(new Error("User rejected"), { code: 4001 });
                }
                if (call.method === "eth_requestAccounts") {
                    await new Promise((done) => (window.__approve = done));
                }
                return request(call);
            };
        });
        await pressConnect(page);
        await pressConnect(page);
        await page.evaluate(() => window.__approve());
        await isConnected(page);
        await page.evaluate(() => window.__decline());
        // Bounded: no error is the absence of a change.
        await page.waitForTimeout(600);
        assert.equal(await pageError(page).count(), 0);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});

test("pressed twice on a phone, a wallet that answers both says once that it connected", { skip: !hasBuild }, async () => {
    const { page, context, errors } = await openPage("/", {}, {}, VISITORS["on a phone"]);
    try {
        await page.evaluate(() => {
            const { request } = window.ethereum;
            window.__approve = [];
            window.ethereum.request = async (call) => {
                if (call.method === "eth_requestAccounts") {
                    await new Promise((done) => window.__approve.push(done));
                }
                return request(call);
            };
        });
        await pressConnect(page);
        await pressConnect(page);
        await waitUntil(() => page.evaluate(() => window.__approve.length === 2), { label: "both requests" });
        const toasts = page.locator(".Toastify__toast", { hasText: "Wallet connected" });
        await page.evaluate(() => window.__approve[0]());
        await toasts.waitFor();
        await page.evaluate(() => window.__approve[1]());
        // Bounded: no second toast is the absence of a change.
        await page.waitForTimeout(600);
        assert.equal(await toasts.count(), 1);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
});
