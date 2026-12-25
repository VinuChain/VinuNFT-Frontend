import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";

const { default: config } = await import("../src/config.js");
const {
    depositRequest,
    planPurchase,
    purchaseTotal,
    quoteWrapFee,
    readFunds,
    requireVinuChain,
    sendDeposit,
    shortfall,
    stepFailure,
    unresolvedHash,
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
        wrapFee: big(0),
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

test("the VC must cover the shortfall and the wrap's own fee", () => {
    const withNative = (native, wrapFee = big(5)) =>
        plan({ funds: funds({ balance: big(30), native: big(native) }), wrapFee })
            .affordable;
    assert.equal(withNative(75), true);
    assert.equal(withNative(74), false);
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
    const heads = ["0x9", "0x9", "0xa"];
    const { provider, tags } = fakeProvider((method, tag) => {
        if (method === "eth_blockNumber") return heads.shift() ?? "0xa";
        return tag === "0xa" ? word(100) : word(0);
    });
    const read = await readFunds(provider, OWNER, "wvc", {
        minBlock: 10,
        delayMs: 0,
    });
    assert.equal(read.balance.toNumber(), 100);
    assert.deepEqual([...new Set(tags)], ["0xa"]);
});

test("a node that lacks the block is asked again, and then reported", async () => {
    let failures = 1;
    const answer = (method) => {
        if (method === "eth_blockNumber") return "0xa";
        if (failures > 0) throw new Error("header not found");
        return word(100);
    };
    const recovering = fakeProvider((method) => {
        try {
            return answer(method);
        } finally {
            if (method === "eth_getBalance") failures--;
        }
    });
    const options = { minBlock: 10, delayMs: 0, attempts: 3 };
    const read = await readFunds(recovering.provider, OWNER, "wvc", options);
    assert.equal(read.balance.toNumber(), 100);

    failures = Infinity;
    await assert.rejects(
        readFunds(fakeProvider(answer).provider, OWNER, "wvc", options)
    );
    const behind = fakeProvider(() => "0x9");
    await assert.rejects(
        readFunds(behind.provider, OWNER, "wvc", options),
        /not available yet/
    );
});

test("the wrap fee is quoted for this owner and amount, and never guessed", async () => {
    let estimated;
    const provider = {
        estimateGas: async (request) => {
            estimated = request;
            return big(44942);
        },
        getGasPrice: async () => big(40975865984),
    };
    const fee = await quoteWrapFee(provider, OWNER, big(5));
    assert.equal(fee.toString(), big(44942).mul(40975865984).toString());
    assert.deepEqual(estimated, { from: OWNER, ...depositRequest(big(5)) });

    provider.estimateGas = async () => {
        throw new Error("down");
    };
    assert.equal(await quoteWrapFee(provider, OWNER, big(5)), null);
});

function fakeWallet(chainId, { mined = 3, pending = 3 } = {}) {
    const sent = [];
    return {
        sent,
        send: async () => chainId,
        getTransactionCount: async (_, tag) =>
            tag === "pending" ? pending : mined,
        getSigner: () => ({
            sendTransaction: async (request) => sent.push(request),
        }),
    };
}

test("a deposit is sent only while the wallet is on VinuChain", async () => {
    const elsewhere = fakeWallet("0x1");
    await assert.rejects(sendDeposit(elsewhere, OWNER, big(5)), /another network/);
    assert.deepEqual(elsewhere.sent, []);

    const here = fakeWallet("0xcf");
    await sendDeposit(here, OWNER, big(5));
    assert.deepEqual(here.sent, [
        { ...depositRequest(big(5)), from: OWNER, chainId: 207 },
    ]);
    // Some wallets answer with a number or a decimal string.
    await requireVinuChain(fakeWallet(207));
    await requireVinuChain(fakeWallet("207"));
});

test("a deposit waits for the account's pending transactions", async () => {
    const waiting = fakeWallet("0xcf", { mined: 3, pending: 4 });
    await assert.rejects(
        sendDeposit(waiting, OWNER, big(5)),
        /still waiting on VinuChain/
    );
    assert.deepEqual(waiting.sent, []);
});

test("a node that does not count pending transactions refuses nothing", async () => {
    // The limit of the check above: with equal counts it cannot see a wrap that
    // is still waiting, so it is not a guarantee against a second one.
    const blind = fakeWallet("0xcf", { mined: 3, pending: 3 });
    await sendDeposit(blind, OWNER, big(5));
    assert.equal(blind.sent.length, 1);
});

test("a read that never answers ends in an error", async () => {
    await assert.rejects(withTimeout(new Promise(() => {}), 5), /too long/);
    assert.equal(await withTimeout(Promise.resolve(3), 5), 3);
});

test("each failure says what happened, in plain words", () => {
    const say = (error) => stepFailure("wrap", error);
    const declined = Object.assign(new Error("User rejected the request."), {
        code: 4001,
    });
    assert.match(say(declined), /^The wrap was not sent\. .*rejected the request/i);
    assert.match(
        stepFailure("approve", declined),
        /^The approval was not sent\. .*rejected the request/i
    );
    assert.match(say({ code: "CALL_EXCEPTION" }), /failed on VinuChain/);
    assert.match(say({ code: "TRANSACTION_REPLACED" }), /cancelled or replaced/);
});

test("a sent transaction stays unresolved until its outcome is known", () => {
    assert.equal(unresolvedHash(new Error("rpc down"), "0x1"), "0x1");
    assert.equal(unresolvedHash({ transactionHash: "0x2" }, null), "0x2");
    assert.equal(unresolvedHash({ code: 4001 }, null), null);
    assert.equal(unresolvedHash({ code: "CALL_EXCEPTION" }, "0x1"), null);
    assert.equal(unresolvedHash({ code: "TRANSACTION_REPLACED" }, "0x1"), null);
});
