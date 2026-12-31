import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { ethers } from "ethers";

const { default: config } = await import("../src/config.js");
const { formatError } = await import("../src/common/error.js");
const { createWalletProvider } = await import("../src/common/provider.js");
const { classifyTransactionError } = await import("../src/common/transaction_status.js");
const { sendApproval, sendDeposit } = await import("../src/common/wrap.js");

const OWNER = "0x12bd0b15d5010de455dce7944265fe1d35a84023";
const OTHER = `0x${"c3".repeat(20)}`;
const HASH = `0x${"ab".repeat(32)}`;
const MARKETPLACE = config.contractAddresses.v1.marketplace;
const VINUCHAIN = "0xcf";
const ELSEWHERE = "0x38";

/** The provider the page uses, over a wallet whose state a test can change. */
function connect(state = {}) {
    const wallet = { chainId: VINUCHAIN, account: OWNER, sent: [], after: {}, ...state };
    const answers = {
        eth_chainId: () => wallet.chainId,
        eth_accounts: () => [wallet.account],
        eth_estimateGas: () => "0x5208",
        eth_blockNumber: () => "0x10",
        eth_getTransactionCount: () => "0x3",
        eth_sendTransaction: ([request]) => {
            wallet.sent.push(request);
            return HASH;
        },
    };
    const provider = createWalletProvider({
        request: async ({ method, params = [] }) => {
            if (wallet.failing === method) throw new Error("the wallet is locked");
            const answer = answers[method](params);
            wallet.after[method]?.();
            return answer;
        },
    });
    // As `useWalletProvider` does when the page takes the provider.
    provider.rememberAccount();
    return { wallet, provider };
}

const VC = ethers.utils.parseEther("3");
// `sendUncheckedTransaction` ends with the hash, without looking the transaction up.
const send = (provider, request = {}) =>
    provider
        .getSigner()
        .sendUncheckedTransaction({ to: MARKETPLACE, data: "0x12345678", ...request });

const reports = { onAsk: () => assert.fail("the wallet was asked"), onHash: () => {} };
const SENDS = {
    "a call that carries VC": (provider) => send(provider, { value: VC }),
    "a call without VC": (provider) => send(provider),
    "a wrap": (provider) => sendDeposit(provider, OWNER, VC, 3, reports),
    "an approval": (provider) => sendApproval(provider, OWNER, "wvc", VC, reports),
};

for (const [what, sendIt] of Object.entries(SENDS)) {
    test(`${what} never reaches a wallet that is on another network`, async () => {
        const { wallet, provider } = connect({ chainId: ELSEWHERE });
        await assert.rejects(sendIt(provider), { code: "NOT_SENT", message: /another network/ });
        assert.deepEqual(wallet.sent, []);
    });

    test(`${what} never reaches a wallet that changed network while the gas was estimated`, async () => {
        const { wallet, provider } = connect();
        wallet.after.eth_estimateGas = () => (wallet.chainId = ELSEWHERE);
        await assert.rejects(sendIt(provider), { code: "NOT_SENT", message: /another network/ });
        assert.deepEqual(wallet.sent, []);
    });

    test(`${what} never reaches a wallet that changed account while the gas was estimated`, async () => {
        const { wallet, provider } = connect();
        wallet.after.eth_estimateGas = () => (wallet.account = OTHER);
        await assert.rejects(sendIt(provider), { code: "NOT_SENT", message: /another account/ });
        assert.deepEqual(wallet.sent, []);
    });
}

test("a request names VinuChain and is otherwise unchanged", async () => {
    const { wallet, provider } = connect();
    assert.equal(await send(provider, { value: VC }), HASH);
    assert.deepEqual(wallet.sent, [
        {
            from: OWNER,
            to: MARKETPLACE.toLowerCase(),
            data: "0x12345678",
            value: VC.toHexString().replace(/^0x0+/, "0x"),
            gas: "0x5208",
            chainId: VINUCHAIN,
        },
    ]);
});

test("nothing is sent from an account that the page does not show", async () => {
    const { wallet, provider } = connect();
    // Without an event, so the page keeps this provider and shows the first account.
    await new Promise((resolve) => setTimeout(resolve, 5));
    wallet.account = OTHER;
    await assert.rejects(send(provider), { code: "NOT_SENT", message: /another account/ });
    assert.deepEqual(wallet.sent, []);

    wallet.account = OWNER;
    await send(provider);
    assert.equal(wallet.sent.length, 1);
});

test("the account that counts is the one the wallet had when the page took the provider", async () => {
    const { wallet, provider } = connect();
    await provider.listAccounts();
    // The wallet's account picker, before WalletButton hands the provider over.
    wallet.account = OTHER;
    provider.rememberAccount();
    await send(provider);
    assert.equal(wallet.sent[0].from, OTHER);
});

for (const method of ["eth_chainId", "eth_accounts"]) {
    test(`nothing is sent if the wallet does not answer ${method}`, async () => {
        const { wallet, provider } = connect();
        await provider.listAccounts();
        await provider.getNetwork();
        // Only the checks right before the wallet is asked.
        wallet.after.eth_estimateGas = () => (wallet.failing = method);
        const error = await send(provider).catch((e) => e);
        assert.equal(error.code, "NOT_SENT");
        assert.match(formatError(error), /didn't say which network and account it is on/);
        assert.deepEqual(wallet.sent, []);
    });
}

test("a refusal is an error without a hash, and the next try works", async () => {
    const { wallet, provider } = connect();
    wallet.after.eth_estimateGas = () => (wallet.chainId = ELSEWHERE);
    const error = await send(provider).catch((e) => e);
    const { status, hash, errorMessage } = classifyTransactionError(error, undefined);
    assert.deepEqual([status, hash], ["error", undefined]);
    assert.equal(
        errorMessage,
        "Your wallet is on another network. Switch it to VinuChain and try again."
    );

    wallet.after = {};
    wallet.chainId = VINUCHAIN;
    await send(provider);
    assert.equal(wallet.sent.length, 1);
});

test("a request that names another network goes only to a wallet that is on it", async () => {
    const there = connect({ chainId: ELSEWHERE });
    await send(there.provider, { chainId: 56, value: VC });
    assert.equal(there.wallet.sent[0].chainId, ELSEWHERE);

    const here = connect();
    await assert.rejects(send(here.provider, { chainId: 56 }), { code: "NOT_SENT" });
    assert.deepEqual(here.wallet.sent, []);
});

test("nothing in src/ sends around the guard, and only the bridge names another network", () => {
    const files = readdirSync("src", { recursive: true })
        .map((file) => `src/${file.replaceAll("\\", "/")}`)
        .filter((file) => file.endsWith(".js"));
    const using = (pattern) =>
        files.filter((file) => pattern.test(readFileSync(file, "utf8"))).sort();

    // Both hand what they build to `guardSends`.
    assert.deepEqual(using(/Web3Provider\s*\(/), ["src/common/provider.js", "src/common/wrap.js"]);
    for (const file of using(/Web3Provider\s*\(/)) {
        assert.match(readFileSync(file, "utf8"), /guardSends\(/);
    }
    assert.deepEqual(using(/JsonRpcSigner|eth_sendRawTransaction|wallet_sendCalls/), []);
    // wrap.js only watches for it, inside the guard.
    assert.deepEqual(using(/["'`]eth_sendTransaction/), [
        "src/common/sendGuard.js",
        "src/common/wrap.js",
    ]);
    // A send that names its chain: wrap.js names VinuChain.
    assert.deepEqual(using(/^\s*from: [\s\S]{0,60}^\s*chainId:/m), [
        "src/common/wrap.js",
        "src/pages/bridge.js",
    ]);
});
