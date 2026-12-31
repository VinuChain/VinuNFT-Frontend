import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";

const { default: config } = await import("../src/config.js");
const { formatError } = await import("../src/common/error.js");
const { guardSends, notSent, requireVinuChain } = await import("../src/common/sendGuard.js");
const {
    checkBeforeWrap,
    clearFailure,
    depositRequest,
    endStep,
    moveStep,
    noteFailure,
    openSteps,
    planPurchase,
    purchaseTotal,
    quoteFees,
    readFunds,
    sendApproval,
    sendDeposit,
    shortfall,
    startStep,
    stepOutcome,
    stepsOf,
    withTimeout,
} = await import("../src/common/wrap.js");

const big = ethers.BigNumber.from;
const units = (n) => ethers.utils.parseUnits(n, 18);
const OWNER = "0x12BD0b15D5010De455DCe7944265Fe1D35a84023";

const funds = (overrides = {}) => ({
    owner: OWNER,
    balance: big(0),
    allowance: big(0),
    native: big(0),
    ...overrides,
});
const plan = (overrides = {}) =>
    planPurchase({
        tokenId: "wvc",
        total: big(100),
        funds: funds(),
        fees: null,
        wrapped: null,
        ...overrides,
    });
const states = ({ steps }) => steps.map(({ id, state }) => `${id}:${state}`);

test("a total is exact in base units, at any size", () => {
    assert.equal(purchaseTotal("3.125", 2, "wvc").toString(), "6250000000000000000");
    assert.equal(purchaseTotal("0.000001", "3", "usdt").toString(), "3");
    // A double rounds both of these.
    assert.equal(
        purchaseTotal("123456789.123456789123456789", 3, "wvc").toString(),
        "370370367370370367370370367"
    );
    assert.equal(
        purchaseTotal("1", "9007199254740993", "wvc").toString(),
        `9007199254740993${"0".repeat(18)}`
    );
});

test("an unusable price or amount has no total", () => {
    for (const amount of ["", null, undefined, 0, "0", -1, "1.5", "1e2", NaN]) {
        assert.equal(purchaseTotal("1", amount, "wvc"), null, String(amount));
    }
    assert.equal(purchaseTotal("0.0", 1, "wvc"), null);
    assert.equal(purchaseTotal("1.0000001", 1, "usdt"), null);
});

test("the shortfall is exact to the wei and never negative", () => {
    const total = units("3.125");
    assert.equal(shortfall(total, total.sub(1)).toString(), "1");
    assert.equal(shortfall(total, total).toString(), "0");
    assert.equal(shortfall(total, total.add(1)).toString(), "0");
});

test("a deposit is the WVC call deposit() carrying the amount", () => {
    const request = depositRequest(big(7));
    assert.equal(request.to, "0xEd8c5530a0A086a12f57275728128a60DFf04230");
    assert.equal(request.data, ethers.utils.id("deposit()").slice(0, 10));
    assert.equal(request.value.toString(), "7");
});

test("a buyer short of WVC wraps, then approves, then buys", () => {
    const short = plan({ funds: funds({ balance: big(30), native: big(500) }) });
    assert.equal(short.needsWrap, true);
    assert.equal(short.missing.toString(), "70");
    assert.equal(short.next, "wrap");
    assert.deepEqual(states(short), [
        "wrap:current",
        "approve:waiting",
        "buy:waiting",
    ]);

    const afterWrap = plan({
        funds: funds({ balance: big(100) }),
        wrapped: big(70),
    });
    assert.deepEqual(states(afterWrap), [
        "wrap:done",
        "approve:current",
        "buy:waiting",
    ]);

    const afterApproval = plan({
        funds: funds({ balance: big(100), allowance: big(100) }),
        wrapped: big(70),
    });
    assert.equal(afterApproval.next, "buy");
    assert.deepEqual(states(afterApproval), [
        "wrap:done",
        "approve:done",
        "buy:current",
    ]);
});

test("a wrap comes first even if the allowance already covers the total", () => {
    const short = plan({
        funds: funds({ allowance: big(100), native: big(500) }),
    });
    assert.equal(short.next, "wrap");
    assert.deepEqual(states(short), [
        "wrap:current",
        "approve:done",
        "buy:waiting",
    ]);
});

test("enough WVC needs no wrap, whatever the VC balance", () => {
    const enough = plan({ funds: funds({ balance: big(100), native: big(500) }) });
    assert.equal(enough.needsWrap, false);
    assert.deepEqual(states(enough), ["approve:current", "buy:waiting"]);
});

test("the VC must cover the shortfall and the fees of every step", () => {
    const withNative = (native, fees = { wrap: big(5), later: big(20) }) =>
        plan({ funds: funds({ balance: big(30), native: big(native) }), fees })
            .affordable;
    assert.equal(withNative(95), true);
    assert.equal(withNative(94), false);
    assert.equal(withNative(70, null), true, "no quote yet");
    assert.equal(withNative(69, null), false);
});

test("VC never stands in for another token", () => {
    const short = plan({
        tokenId: "usdt",
        funds: funds({ balance: big(99), native: units("1000") }),
    });
    assert.equal(short.needsWrap, false);
    assert.equal(short.affordable, false);
});

// A provider ethers' Contract accepts, answering from `answer(method, tag)`.
function fakeProvider(answer) {
    const tags = [];
    const provider = new ethers.providers.StaticJsonRpcProvider(
        "http://127.0.0.1:0",
        207
    );
    provider.send = async (method, params) => {
        const tag = method === "eth_call" || method === "eth_getBalance" ? params[1] : null;
        if (tag !== null) tags.push(tag);
        return answer(method, tag, params);
    };
    return { provider, tags };
}
const word = (n) => ethers.utils.hexZeroPad(ethers.utils.hexlify(n), 32);
// The block a step mined in, and what a node at `head` answers for a block.
const MINED = 14_700_010;
const hex = ethers.utils.hexValue;
const blockAt = (head, number) => (Number(number) <= head ? { number } : null);

test("funds are read at the latest block when no step has mined", async () => {
    const { provider, tags } = fakeProvider((method, tag, [call]) =>
        method === "eth_getBalance"
            ? "0x9"
            : word(call.data.startsWith("0x70a08231") ? 7 : 8)
    );
    const read = await readFunds(provider, OWNER, "wvc");
    assert.equal(read.owner, OWNER);
    assert.equal(read.balance.toNumber(), 7);
    assert.equal(read.allowance.toNumber(), 8);
    assert.equal(read.native.toNumber(), 9);
    assert.deepEqual(tags, ["latest", "latest", "latest"]);
});

test("after a step mines, an older node's answer is never used", async () => {
    const heads = [MINED - 1, MINED - 1, MINED];
    const { provider, tags } = fakeProvider((method, tag, [number]) => {
        if (method === "eth_blockNumber") return hex(heads.shift() ?? MINED);
        if (method === "eth_getBlockByNumber") return blockAt(MINED, number);
        return tag === hex(MINED) ? word(100) : word(0);
    });
    const read = await readFunds(provider, OWNER, "wvc", {
        minBlock: MINED,
        delayMs: 0,
    });
    assert.equal(read.balance.toNumber(), 100);
    assert.deepEqual([...new Set(tags)], [hex(MINED)]);
    assert.equal(heads.length, 0);
});

// `falseHeads` is how many head reads in a row are 5,000 blocks too high.
// `readHead` reads three heads before it fails, so four take a second attempt.
for (const falseHeads of [1, 4]) {
    test(`funds are read at the real head after ${falseHeads} false one(s)`, async () => {
        const real = MINED + 1;
        let heads = 0;
        const { provider, tags } = fakeProvider((method, tag, [number]) => {
            if (method === "eth_blockNumber") {
                return hex(++heads <= falseHeads ? real + 5000 : real);
            }
            if (method === "eth_getBlockByNumber") return blockAt(real, number);
            if (Number(tag) > real) throw new Error("header not found");
            return word(100);
        });
        const read = await readFunds(provider, OWNER, "wvc", {
            minBlock: MINED,
            delayMs: 0,
        });
        assert.equal(read.balance.toNumber(), 100);
        assert.deepEqual([...new Set(tags)], [hex(real)]);
        assert.equal(heads, falseHeads + 1);
    });
}

test("a node that lacks the block is asked again, and then reported", async () => {
    let failures = 1;
    const answer = (method, tag, [number]) => {
        if (method === "eth_blockNumber") return hex(MINED);
        if (method === "eth_getBlockByNumber") return blockAt(MINED, number);
        if (failures > 0) throw new Error("header not found");
        return word(100);
    };
    const recovering = fakeProvider((method, ...rest) => {
        try {
            return answer(method, ...rest);
        } finally {
            if (method === "eth_getBalance") failures--;
        }
    });
    const options = { minBlock: MINED, delayMs: 0, attempts: 3 };
    const read = await readFunds(recovering.provider, OWNER, "wvc", options);
    assert.equal(read.balance.toNumber(), 100);

    failures = Infinity;
    await assert.rejects(
        readFunds(fakeProvider(answer).provider, OWNER, "wvc", options),
        /header not found/
    );
    const behind = fakeProvider((method, tag, [number]) =>
        method === "eth_blockNumber" ? hex(MINED - 1) : blockAt(MINED - 1, number)
    );
    await assert.rejects(
        readFunds(behind.provider, OWNER, "wvc", options),
        /not available yet/
    );
    assert.deepEqual(behind.tags, []);
});

test("the fees are quoted for this owner and these amounts, and never guessed", async () => {
    const estimated = [];
    const provider = {
        estimateGas: async (request) => {
            estimated.push(request);
            return big(request.value ? 44942 : 46000);
        },
        getGasPrice: async () => big(40975865984),
    };
    const quote = (approved) =>
        quoteFees(provider, OWNER, { amount: big(5), total: big(9), approved });
    const fees = await quote(false);
    assert.equal(fees.wrap.toString(), big(44942).mul(40975865984).toString());
    assert.equal(
        fees.later.toString(),
        big(46000 + 200000).mul(40975865984).toString()
    );
    const [wrap, approval] = estimated;
    assert.deepEqual(wrap, { from: OWNER, ...depositRequest(big(5)) });
    assert.equal(approval.from, OWNER);
    assert.equal(approval.to, config.tokens.wvc.address);
    assert.deepEqual(
        [...new ethers.utils.Interface(["function approve(address,uint256)"])
            .decodeFunctionData("approve", approval.data)].map(String),
        [config.contractAddresses.v1.marketplace, "9"]
    );

    assert.equal(
        (await quote(true)).later.toString(),
        big(200000).mul(40975865984).toString()
    );

    provider.estimateGas = async () => {
        throw new Error("down");
    };
    assert.equal(await quote(false), null);
});

const HASH = `0x${"ab".repeat(32)}`;
const MARKETPLACE = config.contractAddresses.v1.marketplace;

/** ethers' real Web3Provider over a fake wallet, so its errors are the real ones. */
function wallet({ chainId = "0xcf", account = OWNER, mined = 3, pending = 3, answers = {} } = {}) {
    const sent = [];
    const provider = guardSends(new ethers.providers.Web3Provider({
        request: async ({ method, params = [] }) => {
            if (answers[method]) return answers[method](params);
            switch (method) {
                case "eth_chainId":
                    return chainId;
                case "eth_accounts":
                    return [account];
                case "eth_getTransactionCount":
                    return ethers.utils.hexValue(params[1] === "pending" ? pending : mined);
                case "eth_estimateGas":
                    return "0xaf8e";
                case "eth_blockNumber":
                    return "0xa";
                case "eth_sendTransaction":
                    sent.push(params[0]);
                    return HASH;
                case "eth_getTransactionByHash":
                    return {
                        hash: HASH,
                        nonce: "0x3",
                        blockHash: null,
                        blockNumber: null,
                        from: account,
                        to: sent[0].to,
                        gas: "0xaf8e",
                        gasPrice: "0x1",
                        value: sent[0].value ?? "0x0",
                        input: sent[0].data,
                        chainId: "0xcf",
                    };
                default:
                    throw new Error(`unexpected ${method}`);
            }
        },
    }), { account: null, isCurrent: () => true, shownAccount: () => null });
    provider.pollingInterval = 10;
    return { provider, sent };
}
const quiet = { onAsk: () => {}, onHash: () => {} };
const deposit = (provider, reports = quiet, sentBefore = 3, ms) =>
    sendDeposit(provider, OWNER, big(5), sentBefore, reports, ms);
const approval = (provider, reports = quiet, ms) =>
    sendApproval(provider, OWNER, "wvc", big(5), reports, ms);
const fails = (code, message) => () => {
    throw Object.assign(new Error(message), { code });
};

test("a deposit is sent only while the wallet is on VinuChain", async () => {
    const elsewhere = wallet({ chainId: "0x1" });
    await assert.rejects(
        deposit(elsewhere.provider),
        /another network/
    );
    await assert.rejects(
        approval(elsewhere.provider),
        /another network/
    );
    await assert.rejects(
        checkBeforeWrap(elsewhere.provider, OWNER),
        /another network/
    );
    assert.deepEqual(elsewhere.sent, []);

    const here = wallet();
    await deposit(here.provider);
    const [{ to, data, value, from, chainId }] = here.sent;
    assert.equal(to.toLowerCase(), config.tokens.wvc.address.toLowerCase());
    assert.deepEqual(
        [data, value, from, Number(chainId)],
        ["0xd0e30db0", "0x5", OWNER.toLowerCase(), 207]
    );
    // Some wallets answer with a number or a decimal string.
    await requireVinuChain(wallet({ chainId: 207 }).provider);
    await requireVinuChain(wallet({ chainId: "207" }).provider);
});

test("an approval is for the marketplace and the exact total, with no value", async () => {
    const { provider, sent } = wallet();
    await sendApproval(provider, OWNER, "wvc", big(9), quiet);
    const [{ to, data, value }] = sent;
    assert.equal(to.toLowerCase(), config.tokens.wvc.address.toLowerCase());
    assert.equal(value, undefined);
    assert.equal(
        data,
        `0x095ea7b3${MARKETPLACE.slice(2).toLowerCase().padStart(64, "0")}${"9".padStart(64, "0")}`
    );
});

test("a deposit waits for the account's pending transactions", async () => {
    const waiting = wallet({ mined: 3, pending: 4 });
    await assert.rejects(
        checkBeforeWrap(waiting.provider, OWNER),
        /still waiting on VinuChain, so nothing was sent/
    );
    await assert.rejects(
        deposit(waiting.provider),
        /still waiting on VinuChain/
    );
    assert.deepEqual(waiting.sent, []);
});

test("the balance to wrap against is read no older than the transactions counted", async () => {
    // Another wrap mines while the count is on its way: the block asked for
    // afterwards has it, and one asked for before would not.
    let block = 10;
    const { provider } = wallet({
        answers: {
            eth_getTransactionCount: () => {
                block = 11;
                return "0x4";
            },
            eth_blockNumber: () => ethers.utils.hexValue(block),
        },
    });
    assert.deepEqual(await checkBeforeWrap(provider, OWNER), {
        sentBefore: 4,
        minBlock: 11,
    });
});

test("a deposit is refused if the account sent anything after the balance was read", async () => {
    const { provider, sent } = wallet({ mined: 4, pending: 4 });
    await assert.rejects(deposit(provider, quiet, 3), /sent another transaction/);
    assert.deepEqual(sent, []);
    await deposit(provider, quiet, 4);
    assert.equal(sent.length, 1);
});

test("a wallet that hangs before it is asked is given up, and never asked later", async () => {
    for (const method of ["eth_chainId", "eth_getTransactionCount", "eth_estimateGas"]) {
        let answer;
        let hangs = true;
        const held = new Promise((resolve) => (answer = resolve));
        const values = {
            eth_chainId: "0xcf",
            eth_getTransactionCount: "0x3",
            eth_estimateGas: "0xaf8e",
        };
        const { provider, sent } = wallet({
            answers: {
                [method]: async () => {
                    if (hangs) await held;
                    return values[method];
                },
            },
        });
        const asked = [];
        const reports = { onAsk: () => asked.push(method), onHash: () => {} };
        const error = await deposit(provider, reports, 3, 30).then(
            () => assert.fail("it should have been given up"),
            (e) => e
        );
        const outcome = stepOutcome("wrap", { error }, { asked: false });
        assert.equal(outcome.phase, "failed");
        assert.match(outcome.message, /was not sent\. Your wallet or VinuChain didn't answer/);

        hangs = false;
        answer();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual([asked, sent], [[], []], method);
    }
});

test("a step called off as the wallet is about to be asked is never sent", async () => {
    for (const send of [deposit, approval]) {
        const { provider, sent } = wallet();
        const reports = {
            onAsk: () => {
                throw notSent("It was called off, so nothing was sent.");
            },
            onHash: () => assert.fail("there is no hash"),
        };
        const error = await send(provider, reports).then(
            () => assert.fail("it should have been called off"),
            (e) => e
        );
        assert.deepEqual(sent, []);
        assert.equal(
            formatError(error),
            "It was called off, so nothing was sent."
        );
    }
});

test("a buyer may take longer than the checks to sign", async () => {
    const slow = wallet({
        answers: {
            eth_sendTransaction: async (params) => {
                await new Promise((resolve) => setTimeout(resolve, 300));
                slow.sent.push(params[0]);
                return HASH;
            },
        },
    });
    const reported = [];
    await deposit(
        slow.provider,
        {
            onAsk: () => reported.push("asked"),
            onHash: (hash) => reported.push(hash),
        },
        3,
        200
    );
    assert.deepEqual(reported, ["asked", HASH]);
});

test("a node that does not count pending transactions refuses nothing", async () => {
    // The limit of the check above: with equal counts it cannot see a wrap that
    // is still waiting, so it is not a guarantee against a second one.
    const blind = wallet({ mined: 3, pending: 3 });
    await deposit(blind.provider);
    assert.equal(blind.sent.length, 1);
});

test("the hash is reported even if the node never finds the transaction", async () => {
    const lost = wallet({
        answers: {
            eth_getTransactionByHash: () => {
                if (!found) return null;
                throw new Error("stop looking");
            },
        },
    });
    let found = false;
    let hash;
    let settled = false;
    const sending = deposit(lost.provider, {
        onAsk: () => {},
        onHash: (h) => (hash = h),
    }).catch(() => (settled = true));
    for (let i = 0; i < 100 && !hash; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(hash, HASH);
    assert.equal(settled, false);
    found = true;
    await sending;
});

test("a read that never answers ends in an error", async () => {
    await assert.rejects(withTimeout(new Promise(() => {}), 5), /too long/);
    assert.equal(await withTimeout(Promise.resolve(3), 5), 3);
});

/** What the buyer reads when `send` fails on this wallet. */
async function outcomeOf(step, options) {
    const { provider, sent } = wallet(options);
    let asked = false;
    const reports = { onAsk: () => (asked = true), onHash: () => {} };
    const send = step === "wrap" ? deposit : approval;
    const error = await send(provider, reports).then(
        () => assert.fail("it should have failed"),
        (e) => e
    );
    assert.deepEqual(sent, []);
    const outcome = stepOutcome(step, { success: false, error }, { asked });
    // ethers puts the whole transaction and its version into its messages.
    assert.doesNotMatch(outcome.message, /[{}]|version=|code=|0x/);
    return outcome;
}

test("what ethers makes of a refusal is told in plain words", async () => {
    const declines = [
        [4001, "MetaMask Tx Signature: User denied transaction signature."],
        [4001, "User rejected the request."],
        [-32000, "User denied transaction"],
        [-32603, "User cancelled the request"],
    ];
    for (const [step, name] of [["wrap", "wrap"], ["approve", "approval"]]) {
        for (const [code, message] of declines) {
            assert.deepEqual(
                await outcomeOf(step, {
                    answers: { eth_sendTransaction: fails(code, message) },
                }),
                {
                    phase: "failed",
                    message: `The ${name} was not sent. You rejected the request in your wallet.`,
                }
            );
        }
        const nested = await outcomeOf(step, {
            answers: {
                eth_sendTransaction: () => {
                    throw Object.assign(new Error("Internal error"), {
                        code: -32603,
                        data: { originalError: { code: 4001 } },
                    });
                },
            },
        });
        assert.match(nested.message, /was not sent\. You rejected the request/);

        const moved = await outcomeOf(step, {
            account: "0x000000000000000000000000000000000000bEEF",
        });
        assert.equal(moved.phase, "failed");
        assert.match(moved.message, /was not sent\. Your wallet is on another account/);

        const poor = await outcomeOf(step, {
            answers: {
                eth_sendTransaction: fails(
                    -32000,
                    "insufficient funds for gas * price + value"
                ),
            },
        });
        assert.match(poor.message, /was not sent\. .*enough VC/);

        const doomed = await outcomeOf(step, {
            answers: { eth_estimateGas: fails(3, "execution reverted") },
        });
        assert.match(doomed.message, /was not sent\. VinuChain said it would fail/);
    }
});

test("a check that fails before the wallet is asked is known not to have sent", async () => {
    for (const method of ["eth_getTransactionCount", "eth_estimateGas"]) {
        const outcome = await outcomeOf("wrap", {
            answers: { [method]: fails(-32603, "Internal JSON-RPC error.") },
        });
        assert.equal(outcome.phase, "failed", method);
        assert.match(outcome.message, /The wrap was not sent\./);
    }
});

test("an error that may have come after sending never says it was not sent", async () => {
    const outcome = await outcomeOf("wrap", {
        answers: { eth_sendTransaction: fails(-32603, "Internal JSON-RPC error.") },
    });
    assert.equal(outcome.phase, "unsure");
    assert.match(outcome.message, /can't tell whether the wrap was sent/);
    assert.doesNotMatch(outcome.message, /was not sent/);
});

test("a sent transaction stays unknown until its outcome is known", () => {
    const outcome = (result, hash = "0x1") =>
        stepOutcome("wrap", result, { hash });
    const unknown = { phase: "unknown", hash: "0x1" };
    assert.deepEqual(outcome({ error: new Error("rpc down") }), unknown);
    assert.deepEqual(outcome({ error: { transactionHash: "0x1" } }, null), unknown);
    // A read ethers calls a revert is not the transaction failing.
    assert.deepEqual(outcome({ error: { code: "CALL_EXCEPTION" } }), unknown);

    const receipt = { status: 0, transactionHash: "0x2", blockNumber: 7 };
    const failed = outcome({ error: { code: "CALL_EXCEPTION", receipt } });
    assert.equal(failed.phase, "failed");
    assert.match(failed.message, /failed on VinuChain/);
    assert.equal(failed.hash, "0x2");
    const replaced = outcome({ error: { code: "TRANSACTION_REPLACED", receipt } });
    assert.equal(replaced.phase, "failed");
    assert.match(replaced.message, /cancelled or replaced/);
});

test("a sped-up transaction that failed on chain is not a success", () => {
    const outcome = (status) =>
        stepOutcome("wrap", { success: true, receipt: { status } }).phase;
    assert.equal(outcome(0), "failed");
    assert.equal(outcome(1), "done");

    const spedUp = stepOutcome(
        "wrap",
        {
            success: false,
            error: {
                code: "TRANSACTION_REPLACED",
                reason: "repriced",
                receipt: { status: 0, transactionHash: "0x2" },
            },
        },
        { hash: "0x1" }
    );
    assert.match(spedUp.message, /failed on VinuChain/);
    assert.equal(spedUp.hash, "0x2");
});

const apply = (...changes) => changes.reduce((all, change) => change(all), {});
const run = (step = "wrap", owner = OWNER) => ({ step, owner, label: step });

test("every dialog of an account sees its open step and last block", () => {
    const wrap = run();
    const mining = { phase: "mining", hash: "0x1" };
    const open = apply(startStep(wrap, "signing"), moveStep(wrap, mining));
    // Opening another listing's dialog, or changing the amount, keeps it.
    for (const change of [openSteps(OWNER), clearFailure(OWNER), noteFailure(run(), "no")]) {
        assert.deepEqual(stepsOf(change(open), OWNER).activity, { run: wrap, ...mining });
    }
    const unknown = moveStep(wrap, { phase: "unknown", hash: "0x1" })(open);
    assert.equal(stepsOf(openSteps(OWNER)(unknown), OWNER).activity.phase, "unknown");

    const done = stepsOf(endStep(wrap, { blockNumber: 9 })(unknown), OWNER.toLowerCase());
    assert.deepEqual(done, { activity: null, lastWrap: wrap, minBlock: 9, ended: 1 });
    assert.equal(stepsOf(unknown, "0x000000000000000000000000000000000000bEEF").minBlock, 0);
});

test("a step that ends late changes neither a newer step nor the block backwards", () => {
    const old = run();
    const approve = run("approve");
    const all = apply(
        startStep(old, "mining"),
        endStep(old, { blockNumber: 9 }),
        openSteps(OWNER),
        startStep(approve, "signing"),
        moveStep(old, { phase: "unknown", hash: "0x1" }),
        endStep(old, { blockNumber: 8 })
    );
    const { activity, lastWrap, minBlock } = stepsOf(all, OWNER);
    assert.deepEqual(activity, { run: approve, phase: "signing" });
    assert.equal(lastWrap, null);
    assert.equal(minBlock, 9);
});

test("a dialog opens without the last failure or finished wrap", () => {
    const wrap = run();
    const failed = { phase: "failed", message: "no" };
    const ended = apply(startStep(wrap, "mining"), endStep(wrap, { blockNumber: 9 }, failed));
    assert.deepEqual(stepsOf(ended, OWNER).activity, { run: wrap, ...failed });
    assert.equal(stepsOf(ended, OWNER).lastWrap, null);
    assert.equal(stepsOf(clearFailure(OWNER)(ended), OWNER).activity, null);
    const finished = apply(startStep(wrap, "mining"), endStep(wrap, { blockNumber: 9 }));
    assert.equal(stepsOf(openSteps(OWNER)(finished), OWNER).lastWrap, null);
});
