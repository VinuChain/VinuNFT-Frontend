import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { before, after } from "node:test";
import { ethers } from "ethers";

// Not static imports: tsx loads those as CommonJS, which nests a default export
// one `.default` deeper.
const { default: config } = await import("../../src/config.js");
const { v1 } = await import("../../src/common/abi.js");
const { createUploadMessage, uploadPayloadDigest } = await import(
    "../../src/common/uploadIntent.js"
);

export { config as appConfig };

const PUBLIC_DIR = "public";

export const hasBuild = existsSync(join(PUBLIC_DIR, "index.html"));

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".map": "application/json",
    ".txt": "text/plain",
};

/** Serve the real production build, so CSP, bundling and hashed assets ship as-is. */
export async function startStaticServer() {
    const server = createServer(async (req, res) => {
        try {
            const url = new URL(req.url, "http://localhost");
            let filePath = join(PUBLIC_DIR, normalize(decodeURIComponent(url.pathname)));
            if (!filePath.startsWith(PUBLIC_DIR)) {
                res.writeHead(403).end();
                return;
            }
            const info = await stat(filePath).catch(() => null);
            if (info?.isDirectory()) filePath = join(filePath, "index.html");
            const body = await readFile(filePath);
            res.writeHead(200, {
                "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
            });
            res.end(body);
        } catch {
            res.writeHead(404, { "content-type": "text/html" }).end("not found");
        }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

/** One browser and one server for a whole file, set by useBrowser()'s hooks. */
export let browser;
export let origin;

export function useBrowser() {
    let server;

    before(async () => {
        if (!hasBuild) return;
        const { chromium } = await import("playwright");
        ({ server, origin } = await startStaticServer());
        browser = await chromium.launch();
    });

    after(async () => {
        await browser?.close();
        server?.close();
    });
}

export const ZERO_WORD = `0x${"0".repeat(64)}`;
export const DEFAULT_BLOCK = "0xe09b34";

// Just above the latest contract creation block, so every historical log scan
// is one range instead of ~125. The wallet, the HTTP provider and the receipt
// must all agree, or tx.wait(1) never reaches one confirmation.
export const BLOCK = "0x222e00";
export const RECEIPT_BLOCK = "0x222dff";

// Only the members the app actually calls on a payment token, plus the event
// its receipts carry; it builds its ERC-20 contracts from inline fragments
// rather than a stored ABI.
const ERC20_ABI = [
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address,address) view returns (uint256)",
    "function decimals() view returns (uint8)",
    "function symbol() view returns (string)",
    "event Transfer(address indexed from, address indexed to, uint256 value)",
];

export const ifaces = {
    text: new ethers.utils.Interface(v1.text),
    image: new ethers.utils.Interface(v1.image),
    marketplace: new ethers.utils.Interface(v1.marketplace),
    erc20: new ethers.utils.Interface(ERC20_ABI),
};

/** Accepts "marketplace", "text", "image", a token id like "usdt", or an address. */
function resolveTarget(target) {
    const key = String(target).toLowerCase();
    for (const [name, address] of Object.entries(config.contractAddresses.v1)) {
        if (key === name || key === address.toLowerCase()) {
            return { address, iface: ifaces[name] };
        }
    }
    for (const [name, token] of Object.entries(config.tokens)) {
        if (key === name || key === token.address.toLowerCase()) {
            return { address: token.address, iface: ifaces.erc20 };
        }
    }
    throw new Error(`chainAnswers: no contract known as "${target}"`);
}

/**
 * Build the eth_call answer table: plain data only, because addInitScript
 * serialises it into the page and cannot carry functions.
 *
 * Entries with `args` answer that exact call; entries without answer every call
 * to the function, whatever the arguments. `returns` is the ethers result shape,
 * so a single tuple output takes one extra level of nesting: getListing wants
 * [[paymentToken, price, seller, amount]].
 */
export function chainAnswers(entries) {
    const table = {};
    for (const { to, fn, args, returns } of entries) {
        const { address, iface } = resolveTarget(to);
        const data = args ? iface.encodeFunctionData(fn, args) : iface.getSighash(fn);
        table[`${address.toLowerCase()}:${data.toLowerCase()}`] =
            iface.encodeFunctionResult(fn, returns);
    }
    return table;
}

/**
 * Every read /nft?type=…&id=… performs, as one table.
 *
 * The page fans out over both providers and both contracts before it renders a
 * single control, and an uncovered read is indistinguishable from a zero
 * answer — so the whole fixture has to be described in one place or each
 * journey file silently tests a different NFT. Prices are decimal strings in
 * the token's own units; `allowance` is raw base units, because that is what
 * the tests that raise it mid-run have to speak.
 */
export function nftPageAnswers({
    nftType = "text",
    id = 1,
    account = TEST_ACCOUNT,
    author = TEST_ACCOUNT,
    uri = "data:text/plain,Hello",
    totalSupply = 5,
    royaltyBps = 1000,
    platformFeeBps = 250,
    listings = [],
    balances = {},
    approvals = {},
    allowance = "0",
} = {}) {
    const nftAddress = config.contractAddresses.v1[nftType];
    const entries = [
        { to: nftType, fn: "uri", args: [id], returns: [uri] },
        { to: nftType, fn: "authorOf", args: [id], returns: [author] },
        {
            to: nftType,
            fn: "royaltyInfo",
            args: [id, 10000],
            returns: [author, royaltyBps],
        },
        { to: nftType, fn: "totalSupply", args: [id], returns: [totalSupply] },
        {
            to: "marketplace",
            fn: "listingCount",
            args: [nftAddress, id],
            returns: [listings.length],
        },
        {
            to: "marketplace",
            fn: "platformFeePercentage",
            returns: [platformFeeBps],
        },
    ];

    for (const [address, balance] of Object.entries(balances)) {
        entries.push({
            to: nftType,
            fn: "balanceOf",
            args: [address, id],
            returns: [balance],
        });
    }

    for (const [address, isApproved] of Object.entries({
        [account]: false,
        ...approvals,
    })) {
        entries.push({
            to: nftType,
            fn: "isApprovedForAll",
            args: [address, config.contractAddresses.v1.marketplace],
            returns: [isApproved],
        });
    }

    listings.forEach((listing, index) => {
        const token = config.tokens[listing.paymentToken];
        const tuple = [
            token.address,
            ethers.utils.parseUnits(String(listing.price), token.decimals),
            listing.seller,
            listing.amount,
        ];
        entries.push(
            {
                to: "marketplace",
                fn: "listings",
                args: [nftAddress, id, index],
                returns: tuple,
            },
            // Same listing, but the pre-flight reads it through the tuple-
            // returning getter. Tests that stage a mid-flight change override
            // this entry alone.
            {
                to: "marketplace",
                fn: "getListing",
                args: [nftAddress, id, index],
                returns: [tuple],
            }
        );
    });

    // The buy dialog reads the allowance of the listing's own token. Every token
    // is covered, because an uncovered read answers zero and the footer would
    // then offer Approve for the wrong reason.
    for (const tokenId of Object.keys(config.tokens)) {
        entries.push({ to: tokenId, fn: "allowance", returns: [allowance] });
    }

    return chainAnswers(entries);
}

/** The same lookup the page does, for the HTTP read provider. */
export function answerCall(table, body, misses = []) {
    const call = body?.params?.[0] ?? {};
    const to = String(call.to ?? "").toLowerCase();
    const data = String(call.data ?? "").toLowerCase();
    const answer = table[`${to}:${data}`] ?? table[`${to}:${data.slice(0, 10)}`];
    if (answer === undefined) misses.push(`${to}:${data}`);
    return answer ?? ZERO_WORD;
}

/**
 * Wait until the page has sent nothing for 1.5 s. The pacer can hold a read
 * back for a second, so a shorter pause would prove nothing about it.
 */
export async function waitForQuiet(page) {
    let requests = 0;
    const count = () => requests++;
    page.on("request", count);
    await waitUntil(
        async () => {
            const before = requests;
            await page.waitForTimeout(1500);
            return requests === before;
        },
        { label: "the page's reads to settle" }
    );
    page.off("request", count);
}

/**
 * A mined receipt. `transferSingle` adds the only event any app code reads
 * (src/common/minting.js); set `status: "0x0"` — before or during a run — to
 * make the transaction fail instead.
 */
export function chainReceipt({
    transferSingle = null,
    status = "0x1",
    blockNumber = DEFAULT_BLOCK,
    to = null,
} = {}) {
    const logs = [];
    if (transferSingle) {
        const {
            nft = "text",
            operator = TEST_ACCOUNT,
            from = ethers.constants.AddressZero,
            to: recipient = TEST_ACCOUNT,
            id = 1,
            amount = 1,
        } = transferSingle;
        const { address, iface } = resolveTarget(nft);
        logs.push({
            address,
            topics: iface.encodeFilterTopics(iface.getEvent("TransferSingle"), [
                operator,
                from,
                recipient,
            ]),
            data: ethers.utils.defaultAbiCoder.encode(
                ["uint256", "uint256"],
                [id, amount]
            ),
            blockNumber,
            blockHash: `0x${"cd".repeat(32)}`,
            transactionIndex: "0x0",
            logIndex: "0x0",
            removed: false,
        });
    }
    return {
        to,
        from: TEST_ACCOUNT,
        contractAddress: null,
        transactionIndex: "0x0",
        gasUsed: "0x5208",
        logsBloom: `0x${"00".repeat(256)}`,
        blockHash: `0x${"cd".repeat(32)}`,
        blockNumber,
        cumulativeGasUsed: "0x5208",
        effectiveGasPrice: "0x3b9aca00",
        status,
        type: "0x0",
        logs,
    };
}

/**
 * Keep runs offline and deterministic: serve the build, answer chain reads with
 * fixed values, and refuse everything else so no test depends on a third party.
 */
export function routeOffline(page, origin, { rpc = {} } = {}) {
    return page.route("**://**", async (route) => {
        const url = route.request().url();
        if (url.startsWith(origin)) return route.continue();
        if (!url.includes("rpc.vinuchain.org")) return route.abort();

        const body = JSON.parse(route.request().postData() || "{}");
        const defaults = {
            eth_chainId: "0xcf",
            net_version: "207",
            eth_blockNumber: DEFAULT_BLOCK,
            eth_getLogs: [],
            eth_call: ZERO_WORD,
            eth_getBalance: "0x0",
            eth_estimateGas: "0x30d40",
            eth_gasPrice: "0x3b9aca00",
        };
        const result = rpc[body.method] ?? defaults[body.method] ?? ZERO_WORD;
        // Awaited: an override that delays its answer is how a test stages a
        // late response landing after the user has moved on. One that throws
        // answers the way a node reports a failed request.
        const answer = await (async () =>
            typeof result === "function" ? result(body) : result)().then(
            (value) => ({ result: value }),
            (error) => ({ error: { code: -32000, message: error.message } })
        );
        return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }),
        });
    });
}

/**
 * HTTP answers taken from the mock wallet's chain, for routeOffline's `rpc`.
 * Both providers then see one chain, so a wrap the wallet mined shows up in the
 * balance the app reads over HTTP.
 */
export function walletChainRpc(page) {
    const read = (key) => page.evaluate((k) => window.__chainState[k], key);
    return {
        eth_blockNumber: () => read("blockNumber"),
        eth_getBalance: () => read("nativeBalance"),
        eth_call: async (body) => answerCall(await read("answers"), body),
    };
}

/** An event as eth_getLogs returns it, in a transaction of its own. */
export function rawLog(which, address, name, values, blockNumber, logIndex = 0) {
    const iface = ifaces[which];
    const { data, topics } = iface.encodeEventLog(iface.getEvent(name), values);
    return {
        address: address.toLowerCase(),
        topics,
        data,
        blockNumber: ethers.utils.hexValue(blockNumber),
        transactionHash: `0x${String(blockNumber * 10 + logIndex).padStart(
            64,
            "0"
        )}`,
        transactionIndex: "0x0",
        logIndex: ethers.utils.hexValue(logIndex),
        blockHash: `0x${"ab".repeat(32)}`,
        removed: false,
    };
}

/**
 * Answer an eth_getLogs body from `logs`, by contract and block range. Like the
 * node, `address` may be one address or an array of them.
 */
export function answerLogs(logs, body) {
    const { address, fromBlock, toBlock } = body.params[0];
    const from = parseInt(fromBlock, 16);
    const to = parseInt(toBlock, 16);
    const wanted = [address].flat().map((a) => String(a).toLowerCase());
    return logs.filter((log) => {
        const block = parseInt(log.blockNumber, 16);
        return wanted.includes(log.address) && block >= from && block <= to;
    });
}

/**
 * Fail the log scan while every other read still succeeds. Call it after
 * routeOffline: Playwright matches the most recently added route first.
 */
export const failLogScans = (page) =>
    page.route("**://**", async (route) => {
        const url = route.request().url();
        if (!url.includes("rpc.vinuchain.org")) return route.fallback();
        const body = JSON.parse(route.request().postData() || "{}");
        if (body.method === "eth_getLogs") return route.abort();
        return route.fallback();
    });

export const TEST_ACCOUNT = "0x12BD0b15D5010De455DCe7944265Fe1D35a84023";

/**
 * Install a mock EIP-1193 wallet before any app code runs.
 *
 * `reject` makes the wallet refuse the given methods the way a user declining
 * in MetaMask does, so rejection handling is exercised rather than assumed.
 *
 * `chain` seeds the in-page chain state, which is published as
 * `window.__chainState` so a test can raise an allowance, drop a balance or
 * fail a receipt mid-run. It must be plain data: addInitScript serialises it,
 * so the answer lookup has to happen in the page.
 *
 * `chain.nativeBalance` is the account's VC, as a hex quantity. A WVC
 * `deposit()` that mines moves its value from there to the WVC balance, and an
 * `approve()` that mines sets that allowance; a reverted one changes nothing.
 */
export function installMockWallet(
    page,
    {
        account = TEST_ACCOUNT,
        chainId = "0xcf",
        reject = [],
        chain = {},
        // Answer the account picker by removing this site's access, the way a
        // user can from inside MetaMask's picker.
        revokeOnPermissions = false,
        // Expose the wallet the pre-EIP-1193 way: window.web3.currentProvider
        // with sendAsync and no request(), which Web3Modal still connects.
        legacy = false,
    } = {}
) {
    const state = {
        answers: chain.answers ?? {},
        // Explicit null holds every transaction pending; omitted means mined.
        receipt: chain.receipt === undefined ? chainReceipt() : chain.receipt,
        blockNumber: chain.blockNumber ?? DEFAULT_BLOCK,
        gasPrice: chain.gasPrice ?? "0x3b9aca00",
        gasLimit: chain.gasLimit ?? "0x30d40",
        // Set to a message to make ethers abort before broadcasting, the way a
        // reverting pre-flight does in production.
        estimateGasError: chain.estimateGasError ?? null,
        logs: chain.logs ?? [],
        nativeBalance: chain.nativeBalance ?? "0x0",
        nonce: chain.nonce ?? 0,
        sent: {},
        misses: [],
    };
    return page.addInitScript(
        ({ account, chainId, reject, state, zeroWord, revokeOnPermissions, legacy, wvc }) => {
            const calls = [];
            let revoked = false;
            window.__walletCalls = calls;
            window.__chainState = state;

            const hex = (n) => `0x${n.toString(16)}`;
            const word = (value) =>
                String(value).replace(/^0x/, "").toLowerCase().padStart(64, "0");

            // What a mined deposit() or approve() does to the reads.
            const settle = (tx) => {
                if (tx.settled) return;
                tx.settled = true;
                const to = String(tx.to).toLowerCase();
                const data = tx.data.toLowerCase();
                if (to === wvc && data === "0xd0e30db0") {
                    const key = `${wvc}:0x70a08231${word(tx.from)}`;
                    const value = BigInt(tx.value);
                    state.nativeBalance = hex(BigInt(state.nativeBalance) - value);
                    state.answers[key] = `0x${word(
                        (BigInt(state.answers[key] ?? 0) + value).toString(16)
                    )}`;
                } else if (data.startsWith("0x095ea7b3")) {
                    const spender = data.slice(10, 74);
                    state.answers[`${to}:0xdd62ed3e${word(tx.from)}${spender}`] =
                        `0x${data.slice(74, 138)}`;
                }
            };

            window.ethereum = {
                isMetaMask: true,
                chainId,
                // No selectedAddress: it is a deprecated MetaMask property most
                // EIP-1193 wallets never set, and the app must not depend on it.
                _events: {},
                async request({ method, params }) {
                    calls.push({ method, params });
                    if (reject.includes(method)) {
                        const error = new Error("User rejected the request.");
                        error.code = 4001;
                        throw error;
                    }
                    // Set window.__walletDelays[method] to hold an answer back
                    // by that many ms, so a test can land it after the user
                    // has moved on.
                    const delay = window.__walletDelays?.[method];
                    if (delay) {
                        await new Promise((resolve) => setTimeout(resolve, delay));
                    }
                    // Set window.__walletErrors[method] to make that method
                    // fail the way a flaky RPC or legacy transport does.
                    if (window.__walletErrors?.[method]) {
                        const error = new Error("Internal JSON-RPC error.");
                        error.code = -32603;
                        throw error;
                    }
                    switch (method) {
                        case "eth_requestAccounts":
                            revoked = false;
                            return [account];
                        case "eth_accounts":
                            return revoked ? [] : [account];
                        case "eth_chainId":
                            return chainId;
                        case "net_version":
                            return String(parseInt(chainId, 16));
                        case "personal_sign":
                        case "eth_sign":
                            return `0x${"11".repeat(65)}`;
                        case "eth_call": {
                            const call = params?.[0] ?? {};
                            const to = String(call.to ?? "").toLowerCase();
                            const data = String(call.data ?? "").toLowerCase();
                            const answer =
                                state.answers[`${to}:${data}`] ??
                                state.answers[`${to}:${data.slice(0, 10)}`];
                            // A miss reads as "the contract returned zero",
                            // which is unattributable without this record.
                            if (answer === undefined) {
                                state.misses.push(`${to}:${data}`);
                            }
                            return answer ?? zeroWord;
                        }
                        case "eth_estimateGas": {
                            if (state.estimateGasError) {
                                const error = new Error(state.estimateGasError);
                                error.code = -32000;
                                throw error;
                            }
                            return state.gasLimit;
                        }
                        case "eth_gasPrice":
                            return state.gasPrice;
                        case "eth_blockNumber":
                            return state.blockNumber;
                        case "eth_getBalance":
                            return state.nativeBalance;
                        case "eth_getLogs":
                            return state.logs;
                        case "eth_getTransactionCount":
                            // Held pending, a sent transaction counts only
                            // towards the pending nonce.
                            return hex(
                                params?.[1] === "latest" && !state.receipt
                                    ? state.nonce - Object.keys(state.sent).length
                                    : state.nonce
                            );
                        case "eth_sendTransaction": {
                            const tx = params?.[0] ?? {};
                            const nonce = state.nonce++;
                            const hash = `0x${"ab".repeat(31)}${nonce
                                .toString(16)
                                .padStart(2, "0")}`;
                            // ethers polls getTransaction(hash) and throws
                            // unless every one of these comes back.
                            state.sent[hash] = {
                                hash,
                                from: tx.from ?? account,
                                to: tx.to ?? null,
                                nonce: hex(nonce),
                                gasLimit: tx.gas ?? state.gasLimit,
                                gasPrice: tx.gasPrice ?? state.gasPrice,
                                value: tx.value ?? "0x0",
                                data: tx.data ?? "0x",
                                chainId,
                                blockHash: null,
                                blockNumber: null,
                                transactionIndex: null,
                                confirmations: 0,
                            };
                            return hash;
                        }
                        case "eth_getTransactionByHash":
                            return state.sent[params?.[0]] ?? null;
                        case "eth_getTransactionReceipt": {
                            const hash = params?.[0];
                            if (!state.receipt || !state.sent[hash]) {
                                return null;
                            }
                            const sent = state.sent[hash];
                            if (state.receipt.status === "0x1") settle(sent);
                            return {
                                ...state.receipt,
                                to: state.receipt.to ?? sent.to,
                                from: sent.from,
                                transactionHash: hash,
                                logs: state.receipt.logs.map((log) => ({
                                    ...log,
                                    transactionHash: hash,
                                })),
                            };
                        }
                        case "wallet_switchEthereumChain":
                        case "wallet_addEthereumChain":
                            return null;
                        case "wallet_requestPermissions":
                            if (revokeOnPermissions) {
                                revoked = true;
                                for (const handler of this._events.accountsChanged || []) {
                                    handler([]);
                                }
                                return [];
                            }
                            return [{ parentCapability: "eth_accounts" }];
                        case "wallet_getPermissions":
                            return revoked ? [] : [{ parentCapability: "eth_accounts" }];
                        default:
                            return null;
                    }
                },
                on(event, handler) {
                    (this._events[event] = this._events[event] || []).push(handler);
                },
                removeListener(event, handler) {
                    this._events[event] = (this._events[event] || []).filter(
                        (h) => h !== handler
                    );
                },
                enable() {
                    return this.request({ method: "eth_requestAccounts" });
                },
            };

            if (legacy) {
                const wallet = window.ethereum;
                delete window.ethereum;
                window.web3 = {
                    currentProvider: {
                        isMetaMask: true,
                        _events: wallet._events,
                        on: (event, handler) => wallet.on(event, handler),
                        removeListener: (event, handler) =>
                            wallet.removeListener(event, handler),
                        sendAsync(payload, callback) {
                            wallet.request(payload).then(
                                (result) =>
                                    callback(null, { id: payload.id, jsonrpc: "2.0", result }),
                                (error) => callback(error)
                            );
                        },
                    },
                };
            }
        },
        {
            account,
            chainId,
            reject,
            state,
            zeroWord: ZERO_WORD,
            revokeOnPermissions,
            legacy,
            wvc: config.tokens.wvc.address.toLowerCase(),
        }
    );
}

/** Run the page's timers of `from` ms after `to` ms, to not wait for them. */
export const hurry = (page, from, to) =>
    page.evaluate(
        ([from, to]) => {
            for (const name of ["setTimeout", "setInterval"]) {
                const original = window[name];
                window[name] = (run, ms, ...args) =>
                    original(run, ms === from ? to : ms, ...args);
            }
        },
        [from, to]
    );

/** Merge more answers into a running page, e.g. to raise an allowance. */
export const setChainAnswers = (page, answers) =>
    page.evaluate((a) => Object.assign(window.__chainState.answers, a), answers);

/** eth_calls the table did not cover: the first thing to check on a zero read. */
export const chainMisses = (page) => page.evaluate(() => window.__chainState.misses);

/**
 * The ceiling for every condition wait below.
 *
 * These runs share the machine with whatever else is building on it, so a wait
 * sized for an idle box expires while the app is still working. A condition
 * that is already true costs nothing to check, so the number is only ever
 * spent on a genuine failure.
 *
 * 30s rather than 20s because 20s was measured to expire: at load average ~40
 * on this ten-core box, `connectWallet` lost the status dot it waits for.
 */
export const CONDITION_TIMEOUT = 30000;

/** Poll an async predicate until it holds, or fail naming what never arrived. */
export async function waitUntil(
    predicate,
    { timeout = CONDITION_TIMEOUT, label = "condition" } = {}
) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const value = await predicate();
        if (value) return value;
        if (Date.now() > deadline) {
            throw new Error(`timed out after ${timeout}ms waiting for ${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

/**
 * Wait until `locator` reads something `re` matches.
 *
 * Deliberately the same `textContent()` the assertions use, so a wait can
 * never accept text the assertion beside it would reject.
 */
export async function waitForTextMatch(locator, re, options = {}) {
    let last = null;
    await waitUntil(
        async () => {
            last = await locator.textContent().catch(() => null);
            return last !== null && re.test(last);
        },
        { label: `text matching ${re}`, ...options }
    ).catch((error) => {
        throw new Error(`${error.message}; last read: ${JSON.stringify(last)}`);
    });
    return last;
}

/** Wait until the mock wallet has been asked for `method` at least `count` times. */
export const waitForWalletCalls = (
    page,
    method,
    count,
    { timeout = CONDITION_TIMEOUT } = {}
) =>
    page.waitForFunction(
        ([m, n]) =>
            (window.__walletCalls ?? []).filter((c) => c.method === m).length >= n,
        [method, count],
        { timeout }
    );

/**
 * Wait until React has hydrated the page, which is when its controls start to
 * work. The server HTML is visible before that, so a control being on screen
 * does not mean a click on it does anything.
 *
 * `data-hydrated` is set by an effect in src/Wrapper.js, so it says hydration
 * has committed. A floor, not a settle: no chain read need have come back.
 * Anything that depends on data needs its own condition on top.
 */
export const waitForHydration = (page) =>
    page.waitForFunction(
        () => document.documentElement.hasAttribute("data-hydrated"),
        null,
        { timeout: CONDITION_TIMEOUT }
    );

/**
 * Add SafePal beside the injected wallet, so that Connect Wallet has a choice to
 * offer and opens the picker. With one wallet it connects at once.
 */
export const addSafePal = (page) =>
    page.evaluate(() => {
        window.__safePalCalls = 0;
        window.safepalProvider = {
            isSafePal: true,
            on() {},
            removeListener() {},
            async request(call) {
                // The page also asks for the network, at any time.
                if (call.method === "eth_requestAccounts") window.__safePalCalls++;
                await window.__safePalWaits;
                return window.ethereum.request(call);
            },
        };
    });

/**
 * What lies on top of a node, or null for itself. It looks at the middle, or
 * at the given share of the way down. An inert page is in no hit test, but the
 * visitor still sees it, so it is not inert for the moment of the look.
 */
export const coveredBy = (locator, down = 0.5) =>
    locator.evaluate((node, down) => {
        const { left, top, width, height } = node.getBoundingClientRect();
        const inert = [...document.querySelectorAll("[inert]")];
        for (const each of inert) each.inert = false;
        const hit = document.elementFromPoint(
            left + width / 2,
            top + height * down
        );
        for (const each of inert) each.inert = true;
        return node.contains(hit)
            ? null
            : hit?.outerHTML.slice(0, 160) ?? "off screen";
    }, down);

/** The wallets in the open picker, once nothing lies on any of them. */
export async function walletsInReach(page) {
    const wallets = page.locator(".web3modal-provider-wrapper");
    await wallets.nth(1).waitFor();
    for (const wallet of await wallets.all()) {
        // In a short window the picker scrolls.
        await wallet.scrollIntoViewIfNeeded();
        // Near both edges too: something could reach part of a row.
        for (const down of [0.1, 0.5, 0.9]) {
            let cover;
            await waitUntil(
                async () => (cover = await coveredBy(wallet, down)) === null,
                { timeout: 5000, label: "the picker to fade in" }
            ).catch((cause) => {
                throw new Error(`a wallet is under ${cover}`, { cause });
            });
        }
        await wallet.click({ trial: true });
    }
    return wallets;
}

/** Hold back which network the wallet is on, until the returned function is called. */
export async function holdNetwork(page) {
    await page.evaluate(() => {
        const { ethereum } = window;
        const { request } = ethereum;
        const answer = new Promise((done) => (window.__answerNetwork = done));
        ethereum.request = async (call) => {
            if (call.method === "eth_chainId") await answer;
            return request.call(ethereum, call);
        };
    });
    return () => page.evaluate(() => window.__answerNetwork());
}

/** Connect the injected wallet, the only one there is. */
export async function connectWallet(page) {
    // The button is in the server HTML, so it is visible before it works.
    await waitForHydration(page);
    // Below the desktop breakpoint the header collapses and the wallet control
    // lives inside the burger menu — which only opens once React has hydrated,
    // so the burger is clicked until the control it reveals actually appears.
    const connect = page
        .locator("button", { hasText: /connect wallet/i })
        .first();
    const burger = page.locator(".vinunft-header__burger");
    for (let i = 0; i < 40 && !(await connect.isVisible().catch(() => false)); i++) {
        if (await burger.isVisible().catch(() => false)) {
            await burger.click().catch(() => {});
        }
        await page.waitForTimeout(250);
    }
    await connect.click();
    // The status dot is driven by the provider the app stores on connection,
    // so it is the app's own account of being connected rather than a guess at
    // how long that takes. The chain id lands one render later, and a caller
    // that depends on it has to say so itself.
    await page
        .locator(".vinunft-wallet__status.is-connected")
        .first()
        // The phone menu that holds it closes when Connect Wallet is pressed.
        .waitFor({ state: "attached", timeout: CONDITION_TIMEOUT });
}

export const walletCalls = (page) => page.evaluate(() => window.__walletCalls ?? []);

export const sends = async (page) =>
    (await walletCalls(page)).filter((c) => c.method === "eth_sendTransaction");

/** The hash the mock wallet handed back for the last broadcast transaction. */
export const sentHash = (page) =>
    page.evaluate(() => Object.keys(window.__chainState.sent).pop());

/**
 * Decline the first eth_sendTransaction as a user would, then pass through.
 * Wallets word it differently, and ethers rewrites some of them.
 */
export const declineFirstSend = (page, message = "User rejected the request.") =>
    page.evaluate((message) => {
        const original = window.ethereum.request.bind(window.ethereum);
        let declined = false;
        window.ethereum.request = async (args) => {
            if (args.method === "eth_sendTransaction" && !declined) {
                declined = true;
                const error = new Error(message);
                error.code = 4001;
                throw error;
            }
            return original(args);
        };
    }, message);

export const bodyText = async (page) =>
    (await page.textContent("body")).replace(/\s+/g, " ");

export const footerButton = (page) =>
    page.locator(".modal-card-foot button").first();

export async function openModal(page, label) {
    await page.locator("button", { hasText: label }).first().click();
    // The footer is the control every caller acts on, and it is the last part
    // of the card to mount.
    await footerButton(page).waitFor({ state: "visible" });
}

const UPLOAD_ACTION = { file: "mint-image", json: "mint-metadata" };

/**
 * Sign an upload intent bound to `payload`, digested without its `auth` just
 * as the server does. Signing anything else is what the server must reject.
 */
export async function signUpload(wallet, { auth, ...payload }, overrides = {}) {
    const issuedAt = new Date().toISOString();
    return {
        address: wallet.address,
        issuedAt,
        signature: await wallet.signMessage(
            createUploadMessage({
                address: ethers.utils.getAddress(wallet.address),
                issuedAt,
                chainId: 207,
                action: UPLOAD_ACTION[payload.type],
                digest: uploadPayloadDigest(payload),
                ...overrides,
            })
        ),
    };
}

/** Runs `run` with these environment variables, then puts the old ones back. */
export async function withEnv(overrides, run) {
    const previous = {};
    for (const [name, value] of Object.entries(overrides)) {
        previous[name] = process.env[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }

    try {
        return await run();
    } finally {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

/** The response half of a serverless handler call, recording what was sent. */
export function response() {
    return {
        statusCode: null,
        headers: {},
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        setHeader(name, value) {
            this.headers[name.toLowerCase()] = value;
        },
        send(body) {
            this.body = body;
            return this;
        },
    };
}

/** The smallest header sniffImage accepts as a PNG of the given size. */
export function png(width = 8, height = 8) {
    const b = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8);
    b.write("IHDR", 12, "ascii");
    b.writeUInt32BE(width, 16);
    b.writeUInt32BE(height, 20);
    return b;
}
