import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { ethers } from "ethers";
import {
    coveredBy,
    walletsInReach,
    BLOCK,
    hasBuild,
    useBrowser,
    browser,
    origin,
    routeOffline,
    waitForHydration,
    waitForTextMatch,
    waitUntil,
    CONDITION_TIMEOUT,
    TEST_ACCOUNT,
    answerCall,
    answerLogs,
    rawLog,
    appConfig,
    chainAnswers,
    ifaces,
    addSafePal,
    connectWallet,
    holdNetwork,
    installMockWallet,
    waitForWalletCalls,
    walletCalls,
    sends,
    nftPageAnswers,
    walletChainRpc,
    footerButton,
    openModal,
} from "./helpers/browserHarness.mjs";

const wanbridge = await import("../src/common/wanbridge.js");
const { buildVinuChainRoutes } = wanbridge.default || wanbridge;

const ROUTES = [
    ["/", "Home"],
    ["/marketplace/", "Marketplace"],
    ["/activity/", "Activity"],
    ["/mint/", "Create"],
    ["/address/", "Profile"],
    ["/bridge/", "Bridge"],
    ["/media/", "Media"],
    // The detail page is the most-visited surface in the product and was the
    // only one absent from every loop below. The static harness resolves the
    // pathname and ignores the query, so it needs no fixture here.
    ["/nft/?type=text&id=1", "NFT detail"],
    ["/nft/?type=image&id=1", "NFT image detail"],
];

useBrowser();

/** Open a route with chain traffic stubbed, collecting console and page errors. */
async function open(path, { viewport, reducedMotion } = {}) {
    const context = await browser.newContext({
        ...(viewport ? { viewport, hasTouch: true, isMobile: true } : {}),
        ...(reducedMotion ? { reducedMotion } : {}),
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
        if (m.type() === "error") errors.push(`console: ${m.text()}`);
    });

    await routeOffline(page, origin);
    await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
    // Hydration is a load-scaled floor, not a settle: it waits as long as a
    // busy box needs to run the bundle, where the flat sleep below used to be
    // the whole wait and expired before the shell existed.
    //
    // Swallowed because `errors` is this helper's product: a bundle that
    // crashes must be reported by the assertions that read it, not as a
    // timeout here.
    await waitForHydration(page).catch(() => {});
    // Bounded on purpose, and kept: nine routes share this helper and most of
    // what follows is negative — no unnamed control, no image without alt, no
    // horizontal overflow, no fatal console error. There is no one arrival
    // common to all nine that says the last chain-driven render has landed, so
    // polling for those absences would pass before the offending node existed.
    // Load-bearing, not cargo: at zero this file goes red under load, and with
    // the tail in place it still catches an alt attribute deleted from a real
    // component.
    await page.waitForTimeout(700);
    return { page, context, errors };
}

// --- every route renders ----------------------------------------------------

for (const [path, label] of ROUTES) {
    test(
        `${label} (${path}) renders without a page error`,
        { skip: !hasBuild },
        async () => {
            const { page, context, errors } = await open(path);
            try {
                const body = (await page.textContent("body")) ?? "";
                assert.ok(
                    body.trim().length > 0,
                    `${path} rendered an empty body`
                );

                // A crashed React tree leaves the shell but no interactive chrome.
                assert.ok(
                    (await page.locator("nav, header").count()) > 0,
                    `${path} rendered no navigation chrome`
                );

                const fatal = errors.filter(
                    (e) =>
                        e.startsWith("pageerror:") &&
                        !/Failed to fetch|NetworkError|net::ERR/i.test(e)
                );
                assert.deepEqual(fatal, [], `${path} raised uncaught errors`);
            } finally {
                await context.close();
            }
        }
    );
}

// --- mobile -----------------------------------------------------------------

const PHONE = { width: 375, height: 667 };
const DESKTOP = { width: 1280, height: 800 };

for (const [path, label] of ROUTES) {
    test(
        `${label} has no horizontal overflow on a 375px phone`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path, { viewport: PHONE });
            try {
                const overflow = await page.evaluate(
                    () =>
                        document.documentElement.scrollWidth -
                        document.documentElement.clientWidth
                );
                // A few pixels of rounding is tolerable; a sideways-scrolling page
                // is the defining mobile-layout failure.
                assert.ok(
                    overflow <= 2,
                    `${path} overflows horizontally by ${overflow}px`
                );
            } finally {
                await context.close();
            }
        }
    );
}

// --- accessibility basics ---------------------------------------------------

test("the document declares a language", { skip: !hasBuild }, async () => {
    const { page, context } = await open("/");
    try {
        assert.ok(
            await page.getAttribute("html", "lang"),
            "html needs a lang attribute"
        );
    } finally {
        await context.close();
    }
});

for (const [path, label] of ROUTES) {
    test(
        `${label}: every image has an alt attribute`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path);
            try {
                const missing = await page.$$eval("img", (imgs) =>
                    imgs
                        .filter((img) => !img.hasAttribute("alt"))
                        .map((img) => img.getAttribute("src") ?? "(no src)")
                );
                assert.deepEqual(
                    missing,
                    [],
                    `${path} has images without alt text`
                );
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${label}: every control has an accessible name`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path);
            try {
                const unnamed = await page.$$eval("button, a[href]", (nodes) =>
                    nodes
                        .filter((node) => {
                            const style = getComputedStyle(node);
                            if (
                                style.display === "none" ||
                                style.visibility === "hidden"
                            )
                                return false;
                            const name =
                                (node.textContent ?? "").trim() ||
                                node.getAttribute("aria-label") ||
                                node.getAttribute("title") ||
                                node
                                    .querySelector("img[alt]")
                                    ?.getAttribute("alt");
                            return !name;
                        })
                        .map((node) => node.outerHTML.slice(0, 120))
                );
                assert.deepEqual(
                    unnamed,
                    [],
                    `${path} has controls a screen reader cannot name`
                );
            } finally {
                await context.close();
            }
        }
    );
}

for (const [path, label] of ROUTES) {
    test(
        `${label}: every form control has an accessible name`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path);
            try {
                // Named the way a screen reader resolves it, not the way the page
                // looks: a <label> that is merely adjacent associates with nothing.
                const unnamed = await page.$$eval(
                    "input:not([type=hidden]), select, textarea",
                    (nodes) =>
                        nodes
                            .filter((node) => {
                                const style = getComputedStyle(node);
                                if (
                                    style.display === "none" ||
                                    style.visibility === "hidden"
                                )
                                    return false;
                                const name =
                                    node.labels?.[0]?.textContent?.trim() ||
                                    node.getAttribute("aria-label") ||
                                    (node.getAttribute("aria-labelledby") &&
                                        document
                                            .getElementById(
                                                node.getAttribute(
                                                    "aria-labelledby"
                                                )
                                            )
                                            ?.textContent?.trim()) ||
                                    node.getAttribute("title");
                                return !name;
                            })
                            .map((node) => node.outerHTML.slice(0, 120))
                );
                assert.deepEqual(
                    unnamed,
                    [],
                    `${path} has form controls a screen reader cannot name`
                );
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "the Create form offers exactly the content types the schema accepts",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await open("/mint/");
        try {
            const offered = await page.$$eval("#content option", (options) =>
                options.map((option) => option.value)
            );
            assert.deepEqual(offered, ["image", "text/plain", "text/markdown"]);
        } finally {
            await context.close();
        }
    }
);

test(
    "keyboard focus reaches the primary navigation",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await open("/");
        try {
            let reached = false;
            for (let i = 0; i < 12 && !reached; i++) {
                await page.keyboard.press("Tab");
                reached = await page.evaluate(() =>
                    Boolean(
                        document.activeElement?.closest(
                            ".vinunft-header__nav a"
                        )
                    )
                );
            }
            assert.ok(reached, "tabbing reached no primary navigation link");
        } finally {
            await context.close();
        }
    }
);

// --- accessibility: contrast, target size, motion -------------------------

/** WCAG relative luminance and contrast ratio, computed in the page. */
const CONTRAST_HELPERS = `
    const parse = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
    const lum = ([r, g, b]) => {
        const f = (v) => {
            v /= 255;
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a, b) => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
        return (hi + 0.05) / (lo + 0.05);
    };
    const backdrop = (el) => {
        for (let n = el; n; n = n.parentElement) {
            const bg = parse(getComputedStyle(n).backgroundColor);
            const alpha = bg.length === 4 ? bg[3] : 1;
            if (alpha > 0) return bg.slice(0, 3);
        }
        return [255, 255, 255];
    };
`;

for (const [path, label] of ROUTES) {
    test(
        `${label}: visible text meets WCAG AA contrast`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path);
            try {
                const failures = await page.evaluate(`(() => {
                ${CONTRAST_HELPERS}
                const bad = [];
                for (const el of document.querySelectorAll("p, span, a, button, h1, h2, h3, h4, li, td, th, label, strong, small, tt")) {
                    if (!el.textContent.trim()) continue;
                    if (el.querySelector("*")) continue;           // leaf text only
                    const cs = getComputedStyle(el);
                    if (cs.visibility === "hidden" || cs.display === "none") continue;
                    const rect = el.getBoundingClientRect();
                    if (rect.width === 0 || rect.height === 0) continue;
                    if (Number(cs.opacity) === 0) continue;
                    const size = parseFloat(cs.fontSize);
                    const bold = Number(cs.fontWeight) >= 700;
                    // WCAG AA: 3.0 for large text (>=24px, or >=18.66px bold), else 4.5
                    const required = size >= 24 || (bold && size >= 18.66) ? 3.0 : 4.5;
                    const r = ratio(parse(cs.color).slice(0, 3), backdrop(el));
                    if (r + 0.05 < required) {
                        bad.push(el.tagName + " '" + el.textContent.trim().slice(0, 30) + "' " + r.toFixed(2) + ":1 < " + required);
                    }
                }
                return [...new Set(bad)];
            })()`);
                assert.deepEqual(
                    failures,
                    [],
                    `${path} has text below AA contrast`
                );
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${label}: interactive targets are large enough to tap`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path, {
                viewport: PHONE,
            });
            try {
                // WCAG 2.5.8 AA: 24x24 CSS px minimum for pointer targets.
                const small = await page.$$eval(
                    "button, a[href], input, select, textarea",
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
                            .map(
                                (node) =>
                                    `${node.tagName} '${(node.textContent ?? "")
                                        .trim()
                                        .slice(0, 24)}' ${Math.round(
                                        node.getBoundingClientRect().width
                                    )}x${Math.round(
                                        node.getBoundingClientRect().height
                                    )}`
                            )
                );
                assert.deepEqual(
                    [...new Set(small)],
                    [],
                    `${path} has targets under 24x24`
                );
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "no element animates indefinitely when reduced motion is requested",
    { skip: !hasBuild },
    async () => {
        // Same floor-plus-bounded-tail as every other route here, so the
        // reduced-motion check reads a page at the same stage they do.
        const { page, context } = await open("/", { reducedMotion: "reduce" });
        try {
            const animating = await page.$$eval("*", (nodes) =>
                nodes
                    .filter((node) => {
                        const cs = getComputedStyle(node);
                        return (
                            cs.animationIterationCount === "infinite" &&
                            cs.animationName !== "none" &&
                            cs.animationPlayState === "running"
                        );
                    })
                    .map(
                        (node) =>
                            `${node.tagName}.${String(node.className).slice(
                                0,
                                30
                            )}`
                    )
            );
            assert.deepEqual(
                [...new Set(animating)],
                [],
                "infinite animation under prefers-reduced-motion"
            );
        } finally {
            await context.close();
        }
    }
);

// --- honest empty, failed and stale states ----------------------------------

/** Like `open`, but lets a test register a route that outranks routeOffline. */
async function openWithRoutes(path, register) {
    const context = await browser.newContext();
    const page = await context.newPage();
    // A low head, so each scan is one range: these tests check wording only.
    await routeOffline(page, origin, { rpc: { eth_blockNumber: BLOCK } });
    await register(page);
    await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
    await waitForHydration(page).catch(() => {});
    // Unlike `open`, every caller below asserts on a specific string, so each
    // waits for its own — no blanket settle can be shorter than the slowest
    // route or longer than the fastest without lying about one of them.
    return { page, context };
}

/**
 * Wait for `re` to match the body, raw or whitespace-collapsed — the two forms
 * the assertions below read, so the wait can never accept text one of them
 * would reject. Swallowed on timeout: the assertion is the check and says what
 * the page actually held.
 */
const waitForBody = (page, re) =>
    waitUntil(
        async () => {
            const body = (await page.textContent("body")) ?? "";
            return re.test(body) || re.test(body.replace(/\s+/g, " "));
        },
        { label: `body text matching ${re}` }
    ).catch(() => {});

test(
    "Activity says there is nothing rather than holding a skeleton",
    { skip: !hasBuild },
    async () => {
        // routeOffline answers eth_getLogs with [], which is the genuine
        // zero-event outcome — once indistinguishable from "still loading".
        const { page, context } = await openWithRoutes(
            "/activity/",
            async () => {}
        );
        try {
            await waitForBody(page, /no activity/i);
            assert.match(await page.textContent("body"), /no activity/i);
        } finally {
            await context.close();
        }
    }
);

test(
    "Activity reports a failed scan and offers a retry",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openWithRoutes("/activity/", (page) =>
            page.route("**rpc.vinuchain.org**", (route) => route.abort())
        );
        try {
            // The retry button ships with the failure notice, so the notice
            // arriving is what says the count below is reading a settled page.
            await waitForBody(page, /(failed|could not|unavailable)/i);
            const body = await page.textContent("body");
            assert.match(body, /(failed|could not|unavailable)/i);
            assert.equal(
                await page.getByRole("button", { name: /retry/i }).count(),
                1,
                "a failed scan must be recoverable without a reload"
            );
        } finally {
            await context.close();
        }
    }
);

for (const [path, label] of [
    ["/marketplace/", "Marketplace"],
    ["/activity/", "Activity"],
    ["/address/?address=0x12BD0b15D5010De455DCe7944265Fe1D35a84023", "Profile"],
]) {
    test(
        `${label} states its index freshness in the shared wording`,
        { skip: !hasBuild },
        async () => {
            // Three surfaces read a scan that can lag the chain. Each said so in
            // its own words, or — on Activity — not at all, so a reader could not
            // tell whether an absent row was absent or merely not yet indexed.
            const { page, context } = await openWithRoutes(
                path,
                async () => {}
            );
            const freshness =
                /indexed through block \d+ \(\d+ blocks behind the head\)/;
            try {
                await waitForBody(page, freshness);
                assert.match(
                    (await page.textContent("body")).replace(/\s+/g, " "),
                    freshness
                );
            } finally {
                await context.close();
            }
        }
    );
}

// --- the server HTML paints, and nothing it paints moves ---------------------

for (const path of ["/", "/marketplace/"]) {
    test(
        `the built ${path} HTML is visible before any script runs`,
        { skip: !hasBuild },
        async () => {
            const html = await (await fetch(`${origin}${path}`)).text();
            // Markup only: the inlined stylesheet is Bulma's, whose tooltips
            // and menus carry `visibility:hidden` rules of their own.
            const markup = html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
            assert.ok(
                markup.includes("<h1"),
                "the page content is prerendered"
            );
            assert.doesNotMatch(markup, /visibility:\s*hidden/i);

            const context = await browser.newContext({
                javaScriptEnabled: false,
            });
            try {
                const page = await context.newPage();
                await routeOffline(page, origin);
                await page.goto(`${origin}${path}`);
                assert.equal(
                    await page.locator("h1").first().isVisible(),
                    true
                );
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "buttons look busy until they work, and then the first click counts",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
        });
        let release;
        const held = new Promise((resolve) => (release = resolve));
        try {
            const page = await context.newPage();
            await installMockWallet(page);
            await routeOffline(page, origin);
            await page.route(`${origin}/**/*.js`, async (route) => {
                await held;
                await route.continue();
            });
            await page.goto(`${origin}/`, { waitUntil: "commit" });

            const connect = page
                .locator("button", { hasText: /connect wallet/i })
                .first();
            const link = page.locator('.vinunft-header__nav a[href^="/mint"]');
            const look = (locator) =>
                locator.evaluate((node) => {
                    const { cursor, opacity } = getComputedStyle(node);
                    const { x, y, width, height } =
                        node.getBoundingClientRect();
                    return {
                        cursor,
                        opacity: Number(opacity),
                        box: [x, y, width, height],
                    };
                });

            await connect.waitFor({ timeout: CONDITION_TIMEOUT });
            assert.equal(
                await connect.evaluate(
                    (node) => getComputedStyle(node).animationDelay
                ),
                "0.3s",
                "a fast load must not flash the busy look"
            );
            await waitUntil(async () => (await look(connect)).opacity === 0.5, {
                label: "the busy look",
            });
            const busy = await look(connect);
            assert.equal(busy.cursor, "progress");
            // A link needs no script, so it must not claim to be waiting.
            assert.equal((await look(link)).opacity, 1);

            release();
            await waitForHydration(page);
            const ready = await look(connect);
            assert.equal(ready.opacity, 1);
            assert.notEqual(ready.cursor, "progress");
            assert.deepEqual(ready.box, busy.box, "the busy look moved it");

            await connect.click();
            await page
                .locator(".vinunft-wallet__status.is-connected")
                .first()
                .waitFor({ timeout: CONDITION_TIMEOUT });
        } finally {
            release();
            await context.close();
        }
    }
);

test(
    "form controls and tabs look busy until they work, and a hidden one stays hidden",
    { skip: !hasBuild },
    async () => {
        // Without JavaScript the page is never hydrated, so the look stays.
        const context = await browser.newContext({ javaScriptEnabled: false });
        try {
            for (const [path, selectors] of [
                ["/mint/", ["label.file-label", "input.input", "select"]],
                ["/marketplace/", ["input.input", "select", "[type=checkbox]"]],
                ["/nft/", ["[role=tab]"]],
                // A link, but one with nowhere to go yet.
                ["/address/", ["main a.button"]],
            ]) {
                const page = await context.newPage();
                await routeOffline(page, origin);
                await page.goto(`${origin}${path}`);
                const opacity = (selector) =>
                    page
                        .locator(selector)
                        .first()
                        .evaluate((node) =>
                            Number(getComputedStyle(node).opacity)
                        );
                for (const selector of selectors) {
                    await waitUntil(
                        async () => (await opacity(selector)) === 0.5,
                        { label: `the busy look on ${path} ${selector}` }
                    );
                }
                if (path === "/mint/") {
                    assert.equal(await opacity(".file-input"), 0);
                }
                await page.close();
            }
        } finally {
            await context.close();
        }
    }
);

test(
    "the footer starts below the first screen, so arriving data moves nothing visible",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext({
            viewport: PHONE,
            javaScriptEnabled: false,
        });
        try {
            const page = await context.newPage();
            await routeOffline(page, origin);
            await page.goto(`${origin}/`);
            const { y } = await page.locator("footer").boundingBox();
            assert.ok(y >= PHONE.height, `the footer starts at ${y}`);
        } finally {
            await context.close();
        }
    }
);

test(
    "a page that needs its URL claims nothing about it until it can",
    { skip: !hasBuild },
    async () => {
        const profile = `/address/?address=${TEST_ACCOUNT}`;
        const served = await browser.newContext({ javaScriptEnabled: false });
        const live = await browser.newContext();
        const open = async (context, path) => {
            const page = await context.newPage();
            await routeOffline(page, origin);
            await page.goto(`${origin}${path}`);
            return page;
        };
        try {
            // The server HTML: neither an error nor somebody's choice.
            const address = await open(served, profile);
            assert.equal(await address.locator(".is-danger").count(), 0);
            assert.equal(
                await address.locator("h1").innerText(),
                "Address Profile"
            );
            const bridge = await open(served, "/bridge/?direction=out");
            assert.equal(
                await bridge.locator(".bridge-direction .is-active").count(),
                0
            );

            const fields = (page) =>
                page
                    .locator(".media-kit-card__actions input")
                    .evaluateAll((nodes) =>
                        nodes.map((node) => ({
                            value: node.value,
                            height: node.getBoundingClientRect().height,
                        }))
                    );
            const servedFields = await fields(await open(served, "/media/"));
            assert.ok(servedFields.length > 0, "the media kit has URL fields");
            assert.ok(servedFields.every(({ value }) => value === ""));
            const media = await open(live, "/media/");
            await waitUntil(
                async () =>
                    (
                        await fields(media)
                    ).every(({ value }) => value.startsWith(`${origin}/`)),
                { label: "every media URL to be a whole one" }
            );
            assert.deepEqual(
                (await fields(media)).map(({ height }) => height),
                servedFields.map(({ height }) => height),
                "a field changed height when its URL arrived"
            );

            // Hydrated: the query's own answer, right or wrong.
            for (const [path, selector, text] of [
                [profile, ".address-profile__address", /^0x12BD/i],
                [
                    "/address/?address=0x123",
                    ".notification.is-danger",
                    /Invalid address/,
                ],
                ["/address/", ".notification.is-danger", /Invalid address/],
                [
                    "/bridge/?direction=out",
                    ".bridge-direction .is-active",
                    /^Out of VinuChain$/,
                ],
                [
                    "/bridge/",
                    ".bridge-direction .is-active",
                    /^Into VinuChain$/,
                ],
            ]) {
                const page = await open(live, path);
                await waitForHydration(page);
                await waitForTextMatch(page.locator(selector), text);
                await page.close();
            }
        } finally {
            await served.close();
            await live.close();
        }
    }
);

test(
    "a profile never says it is empty before it has been read",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext();
        let release;
        const held = new Promise((resolve) => (release = resolve));
        try {
            const page = await context.newPage();
            // Every node ever added, so a state replaced within one frame is
            // seen as well.
            await page.addInitScript(() => {
                window.__claims = 0;
                new MutationObserver((records) => {
                    for (const { addedNodes } of records) {
                        for (const { textContent } of addedNodes) {
                            if (textContent.includes("None in the index.")) {
                                window.__claims++;
                            }
                        }
                    }
                }).observe(document, { childList: true, subtree: true });
            });
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: EARLY_BLOCK,
                    eth_getLogs: async () => {
                        await held;
                        return [];
                    },
                },
            });
            await page.goto(`${origin}/address/?address=${TEST_ACCOUNT}`);
            await waitForTextMatch(
                page.locator(".address-profile__address"),
                /^0x12BD/i
            );
            // Long enough for the profile's own effects to have run.
            await page.waitForTimeout(500);
            assert.equal(
                await page
                    .getByText("Loading indexed address profile...")
                    .isVisible(),
                true
            );
            const claims = () => page.evaluate(() => window.__claims);
            assert.equal(await claims(), 0);
            // Anti-vacuity: once read, an empty profile does say so.
            release();
            await waitUntil(async () => (await claims()) > 0, {
                label: "the empty profile",
            });
        } finally {
            release();
            await context.close();
        }
    }
);

const onChain = (metadata) =>
    `data:application/json;base64,${Buffer.from(
        JSON.stringify(metadata)
    ).toString("base64")}`;

/** A block just above the contracts' creation, so event scans are one range. */
const EARLY_BLOCK = "0x222e00";

for (const [label, viewport] of [
    ["a phone", PHONE],
    ["a desktop", { width: 1280, height: 800 }],
]) {
    test(
        `an NFT card is the same height loading, failed and loaded on ${label}`,
        { skip: !hasBuild },
        async () => {
            const text = (name, description) =>
                onChain({ name, description, text_uri: "data:text/plain,hi" });
            const uris = {
                text: {
                    5: text("Loaded", "One line."),
                    4: text("Long name ".repeat(12), "Long words ".repeat(60)),
                    3: text("Bare", ""),
                    2: "ftp://refused.example/metadata.json",
                    1: null, // held: this card never leaves its skeletons
                },
                image: {
                    // Media refused, metadata fine.
                    2: onChain({
                        name: "Pic",
                        image: "ftp://refused.example/a",
                    }),
                    // Creator unreadable: "0x" below.
                    1: onChain({ name: "Unchecked", image: "ipfs://QmUnread" }),
                },
            };
            const entries = Object.entries(uris).flatMap(([nft, byId]) => [
                {
                    to: nft,
                    fn: "lastTokenId",
                    returns: [Object.keys(byId).length],
                },
                ...Object.entries(byId).flatMap(([id, uri]) => [
                    { to: nft, fn: "uri", args: [id], returns: [uri ?? ""] },
                    {
                        to: nft,
                        fn: "authorOf",
                        args: [id],
                        returns: [TEST_ACCOUNT],
                    },
                ]),
            ]);
            const answers = chainAnswers(entries);
            const keyOf = (fn, nft) =>
                Object.keys(
                    chainAnswers([
                        fn === "uri"
                            ? { to: nft, fn, args: [1], returns: [""] }
                            : {
                                  to: nft,
                                  fn,
                                  args: [1],
                                  returns: [TEST_ACCOUNT],
                              },
                    ])
                )[0];
            const heldUri = keyOf("uri", "text");
            answers[keyOf("authorOf", "image")] = "0x";

            let release;
            const held = new Promise((resolve) => (release = resolve));
            const context = await browser.newContext({ viewport });
            try {
                const page = await context.newPage();
                await routeOffline(page, origin, {
                    rpc: {
                        eth_call: async (body) => {
                            const { to, data } = body.params[0];
                            if (`${to}:${data}`.toLowerCase() === heldUri) {
                                await held;
                            }
                            return answerCall(answers, body);
                        },
                    },
                });
                await page.goto(`${origin}/`, {
                    waitUntil: "domcontentloaded",
                });
                const cards = page.locator(".card");
                await waitUntil(
                    async () => {
                        const texts = await cards.allInnerTexts();
                        const has = (re) => texts.some((t) => re.test(t));
                        return (
                            texts.length === 7 &&
                            has(/One line\./) &&
                            has(/Long words/) &&
                            has(/Bare/) &&
                            has(/Metadata unavailable/) &&
                            has(/Media unavailable/) &&
                            has(/Creator unavailable/)
                        );
                    },
                    { label: "every card but the held one to settle" }
                );
                const states = await cards.evaluateAll((nodes) =>
                    nodes.map((node) => ({
                        card: node
                            .querySelector("a")
                            .getAttribute("aria-label")
                            .slice(0, 40),
                        skeletons: node.querySelectorAll(
                            ".react-loading-skeleton"
                        ).length,
                        height: node.getBoundingClientRect().height,
                    }))
                );
                // Anti-vacuity: one of them really is still loading.
                assert.ok(
                    states.some((s) => s.skeletons > 10),
                    JSON.stringify(states)
                );
                assert.equal(
                    new Set(states.map((s) => Math.round(s.height))).size,
                    1,
                    `cards differ in height: ${JSON.stringify(states)}`
                );
            } finally {
                release();
                await context.close();
            }
        }
    );
}

// --- the item page's hero image ----------------------------------------------

const [FIRST_GATEWAY, SECOND_GATEWAY] = appConfig.ipfsGateways;
const HERO_CID = "QmHeroImage";
const HERO = "img.imageNft";
/** 1x1, so nothing but the reserved box can give the image its size. */
const PIXEL = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64"
);
const CORS = { "access-control-allow-origin": "*" };
const servePixel = (route) =>
    route.fulfill({
        status: 200,
        contentType: "image/png",
        headers: CORS,
        body: PIXEL,
    });

/**
 * Open image token 1 with `image` as its on-chain metadata's image.
 * `gateways` maps a gateway to a route handler; the rest stay offline.
 */
async function openHero({
    held,
    image,
    gateways = {},
    viewport = PHONE,
    clock,
    wallet,
    started,
}) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const requests = [];
    page.on("request", (request) => requests.push(request.url()));
    const cancelled = [];
    page.on("requestfailed", (request) => cancelled.push(request.url()));
    if (clock) await page.clock.install();
    if (started) {
        // A mocked answer arrives all at once, so this stands in for the size
        // a browser reports while the rest is still downloading.
        await page.addInitScript((url) => {
            const real = Object.getOwnPropertyDescriptor(
                HTMLImageElement.prototype,
                "naturalWidth"
            );
            Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", {
                get() {
                    return this.src === url ? 640 : real.get.call(this);
                },
            });
        }, started);
    }
    const answers = nftPageAnswers({
        nftType: "image",
        id: 1,
        uri: onChain({ name: "Hero", description: "d", image }),
    });
    if (wallet) {
        await installMockWallet(page, {
            chain: { answers, blockNumber: EARLY_BLOCK },
        });
    }
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: EARLY_BLOCK,
            eth_call: async (body) => {
                await held;
                return answerCall(answers, body);
            },
        },
    });
    for (const [gateway, handler] of Object.entries(gateways)) {
        await page.route(`${gateway}/**`, handler);
    }
    await page.goto(`${origin}/nft/?type=image&id=1`, {
        waitUntil: "domcontentloaded",
    });
    return {
        page,
        context,
        requests,
        cancelled,
        src: () =>
            page
                .locator(HERO)
                .getAttribute("src", { timeout: CONDITION_TIMEOUT }),
        loaded: () =>
            waitUntil(
                () =>
                    page.evaluate((selector) => {
                        const img = document.querySelector(selector);
                        return Boolean(img?.complete && img.naturalWidth);
                    }, HERO),
                { label: "the hero image to load" }
            ),
    };
}

test(
    "the item image is a direct, prioritised <img> on the first gateway",
    { skip: !hasBuild },
    async () => {
        const hero = await openHero({
            image: `ipfs://${HERO_CID}`,
            gateways: { [FIRST_GATEWAY]: servePixel },
        });
        try {
            await hero.loaded();
            const img = hero.page.locator(HERO);
            assert.equal(await hero.src(), `${FIRST_GATEWAY}/${HERO_CID}`);
            assert.equal(await img.getAttribute("fetchpriority"), "high");
            assert.notEqual(await img.getAttribute("loading"), "lazy");
            // No cookies to or from the gateway.
            assert.equal(await img.getAttribute("crossorigin"), "anonymous");
            assert.equal(
                await hero.page.locator('img[src^="blob:"]').count(),
                0
            );
            // One request for the file, by the <img>: nothing fetches it twice.
            assert.deepEqual(
                hero.requests.filter((url) => url.includes(HERO_CID)),
                [`${FIRST_GATEWAY}/${HERO_CID}`]
            );
        } finally {
            await hero.context.close();
        }
    }
);

for (const [label, answer] of [
    ["refuses the connection", (route) => route.abort()],
    [
        // Playwright adds the header when a mock leaves it out, so a missing one
        // is tested as one that names another site: the browser refuses both.
        "sends no CORS header this site can use",
        (route) =>
            route.fulfill({
                status: 200,
                contentType: "image/png",
                headers: {
                    "access-control-allow-origin": "https://other.example",
                },
                body: PIXEL,
            }),
    ],
    [
        "answers 200 with an HTML page",
        (route) =>
            route.fulfill({
                status: 200,
                contentType: "text/html",
                headers: CORS,
                body: "<html>Rate limited</html>",
            }),
    ],
]) {
    test(
        `the item image moves to the next gateway when the first ${label}`,
        { skip: !hasBuild },
        async () => {
            const hero = await openHero({
                image: `ipfs://${HERO_CID}`,
                gateways: {
                    [FIRST_GATEWAY]: answer,
                    [SECOND_GATEWAY]: servePixel,
                },
            });
            try {
                await hero.loaded();
                assert.equal(await hero.src(), `${SECOND_GATEWAY}/${HERO_CID}`);
                assert.deepEqual(
                    hero.requests.filter((url) => url.includes(HERO_CID)),
                    [FIRST_GATEWAY, SECOND_GATEWAY].map(
                        (g) => `${g}/${HERO_CID}`
                    )
                );
            } finally {
                await hero.context.close();
            }
        }
    );
}

test(
    "the item image moves to the next gateway when the first stays silent",
    { skip: !hasBuild },
    async () => {
        const hero = await openHero({
            image: `ipfs://${HERO_CID}`,
            gateways: {
                [FIRST_GATEWAY]: () => {}, // accepted, never answered
                [SECOND_GATEWAY]: servePixel,
            },
            clock: true,
        });
        try {
            assert.equal(await hero.src(), `${FIRST_GATEWAY}/${HERO_CID}`);
            await hero.page.clock.fastForward(
                appConfig.mediaFallbackAfterMs / 2
            );
            assert.equal(
                await hero.src(),
                `${FIRST_GATEWAY}/${HERO_CID}`,
                "a slow gateway keeps its time to answer"
            );
            await hero.page.clock.fastForward(appConfig.mediaFallbackAfterMs);
            await hero.loaded();
            assert.equal(await hero.src(), `${SECOND_GATEWAY}/${HERO_CID}`);
            // Given up on means stopped, not left downloading out of sight.
            await waitUntil(
                () => hero.cancelled.includes(`${FIRST_GATEWAY}/${HERO_CID}`),
                { label: "the first download to be cancelled" }
            );
            // A loaded image is never timed out again.
            await hero.page.clock.fastForward(
                appConfig.mediaFetchTimeoutMs * 2
            );
            assert.equal(await hero.src(), `${SECOND_GATEWAY}/${HERO_CID}`);
        } finally {
            await hero.context.close();
        }
    }
);

test(
    "an item image that has started to arrive keeps its gateway for the whole limit",
    { skip: !hasBuild },
    async () => {
        const first = `${FIRST_GATEWAY}/${HERO_CID}`;
        const hero = await openHero({
            image: `ipfs://${HERO_CID}`,
            gateways: {
                [FIRST_GATEWAY]: () => {},
                [SECOND_GATEWAY]: servePixel,
            },
            clock: true,
            started: first,
        });
        try {
            assert.equal(await hero.src(), first);
            const past = appConfig.mediaFallbackAfterMs + 1000;
            await hero.page.clock.fastForward(past);
            // Long enough for a switch to have been painted.
            await hero.page.waitForTimeout(500);
            assert.equal(await hero.src(), first);
            await hero.page.clock.fastForward(
                appConfig.mediaFetchTimeoutMs - past
            );
            await hero.loaded();
            assert.equal(await hero.src(), `${SECOND_GATEWAY}/${HERO_CID}`);
        } finally {
            await hero.context.close();
        }
    }
);

test(
    "leaving the item cancels an image that is still downloading",
    { skip: !hasBuild },
    async () => {
        const hero = await openHero({
            image: `ipfs://${HERO_CID}`,
            gateways: { [FIRST_GATEWAY]: () => {} },
        });
        try {
            await hero.src();
            await waitForHydration(hero.page);
            // A client-side navigation: the document, and with it anything
            // still loading, survives. window.__same proves that it did.
            await hero.page.evaluate(() => {
                window.__same = true;
                window.___navigate("/media/");
            });
            await hero.page.locator(HERO).waitFor({
                state: "detached",
                timeout: CONDITION_TIMEOUT,
            });
            await waitUntil(
                () => hero.cancelled.includes(`${FIRST_GATEWAY}/${HERO_CID}`),
                { label: "the download to be cancelled" }
            );
            assert.equal(await hero.page.evaluate(() => window.__same), true);
        } finally {
            await hero.context.close();
        }
    }
);

test(
    "the item image still falls back when it is loaded again after connecting a wallet",
    { skip: !hasBuild },
    async () => {
        const first = `${FIRST_GATEWAY}/${HERO_CID}`;
        const second = `${SECOND_GATEWAY}/${HERO_CID}`;
        const asked = (hero, url) =>
            hero.requests.filter((request) => request === url).length;
        let served = 0;
        const hero = await openHero({
            image: `ipfs://${HERO_CID}`,
            gateways: {
                // Works once, then accepts and never answers.
                [FIRST_GATEWAY]: (route) =>
                    served++ ? undefined : servePixel(route),
                [SECOND_GATEWAY]: servePixel,
            },
            viewport: { width: 1280, height: 800 },
            clock: true,
            wallet: {},
        });
        try {
            await hero.loaded();
            assert.equal(await hero.src(), first);
            // Chromium would show the copy it still holds in memory. This drops
            // it, so the image really is requested again.
            const cdp = await hero.context.newCDPSession(hero.page);
            await cdp.send("Network.enable");
            await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
            await connectWallet(hero.page);
            await waitUntil(() => asked(hero, first) === 2, {
                label: "the image to be loaded again through the wallet",
            });
            await hero.page.clock.fastForward(appConfig.mediaFetchTimeoutMs);
            await waitUntil(async () => (await hero.src()) === second, {
                label: "the next gateway",
            });
            await hero.loaded();
        } finally {
            await hero.context.close();
        }
    }
);

for (const [label, viewport] of [
    ["a phone", PHONE],
    ["a desktop", { width: 1280, height: 800 }],
]) {
    // On-chain metadata only: an external URI is long enough to wrap, which adds
    // a line once it is known (https://github.com/VinuChain/VinuNFT-Frontend/issues/118).
    test(
        `the provenance list of an on-chain token keeps its height on ${label}`,
        { skip: !hasBuild },
        async () => {
            const place = (page) =>
                page.locator(".nft-provenance").evaluate((list) => {
                    const top = list.getBoundingClientRect().top;
                    const below =
                        list.nextElementSibling.getBoundingClientRect().top;
                    return {
                        labels: [...list.querySelectorAll("dt")].map((dt) =>
                            dt.textContent.trim()
                        ),
                        skeletons: list.querySelectorAll(
                            ".react-loading-skeleton"
                        ).length,
                        below: Math.round(below + window.scrollY),
                        height: Math.round(below - top),
                    };
                });
            const staticContext = await browser.newContext({
                viewport,
                javaScriptEnabled: false,
            });
            let release;
            const held = new Promise((resolve) => (release = resolve));
            const item = await openHero({
                image: `ipfs://${HERO_CID}`,
                gateways: { [FIRST_GATEWAY]: servePixel },
                viewport,
                held,
            });
            try {
                const page = await staticContext.newPage();
                await routeOffline(page, origin);
                await page.goto(`${origin}/nft/`);
                const served = await place(page);
                assert.equal(served.skeletons, 4, JSON.stringify(served));

                await waitForHydration(item.page);
                await waitForTextMatch(
                    item.page.locator(".nft-provenance dd").nth(1),
                    /^1$/
                );
                const loading = await place(item.page);
                assert.equal(loading.skeletons, 2, JSON.stringify(loading));
                assert.equal(loading.below, served.below, "hydration moved it");

                release();
                await waitUntil(
                    async () => (await place(item.page)).skeletons === 0,
                    { label: "the provenance list to fill in" }
                );
                // From the list's own top: lines above it settle later too.
                const loaded = await place(item.page);
                assert.equal(
                    loaded.height,
                    served.height,
                    "the values moved it"
                );
                assert.deepEqual(loading.labels, served.labels);
                assert.deepEqual(loaded.labels, served.labels);
            } finally {
                release();
                await item.context.close();
                await staticContext.close();
            }
        }
    );
}

for (const [label, viewport] of [
    ["a phone", PHONE],
    ["a desktop", { width: 1280, height: 800 }],
]) {
    test(
        `the item image's box is reserved from the server HTML on, on ${label}`,
        { skip: !hasBuild },
        async () => {
            const media = ".column.is-two-thirds";
            const boxOf = (page, selector) =>
                page
                    .locator(selector)
                    .first()
                    .evaluate((node) => {
                        const { top, width, height } =
                            node.getBoundingClientRect();
                        const below = document
                            .querySelector(".nft-content-disclosure")
                            .getBoundingClientRect().top;
                        return {
                            top: Math.round(top + window.scrollY),
                            width: Math.round(width),
                            height: Math.round(height),
                            // Where everything under the media starts.
                            below: Math.round(below + window.scrollY),
                        };
                    });

            const staticContext = await browser.newContext({
                viewport,
                javaScriptEnabled: false,
            });
            let release;
            const held = new Promise((resolve) => (release = resolve));
            const hero = await openHero({
                image: `ipfs://${HERO_CID}`,
                viewport,
                gateways: {
                    [FIRST_GATEWAY]: async (route) => {
                        await held;
                        await servePixel(route);
                    },
                },
            });
            const failed = await openHero({
                image: "https://evil.example/track.png",
                viewport,
            });
            try {
                const page = await staticContext.newPage();
                await routeOffline(page, origin);
                await page.goto(`${origin}/nft/`);
                const served = await boxOf(page, `${media} .box`);

                await hero.src();
                const loading = await boxOf(hero.page, HERO);
                release();
                await hero.loaded();
                const loaded = await boxOf(hero.page, HERO);

                assert.ok(served.height > 200, JSON.stringify(served));
                assert.ok(served.width > 200, JSON.stringify(served));
                assert.deepEqual(loading, served, "hydration moved the page");
                assert.deepEqual(loaded, served, "the image moved the page");

                await failed.page
                    .locator(".nft-media-unavailable")
                    .waitFor({ timeout: CONDITION_TIMEOUT });
                assert.deepEqual(
                    await boxOf(failed.page, ".nft-media-unavailable"),
                    served,
                    "a failure moved the page"
                );
            } finally {
                await failed.context.close();
                release();
                await hero.context.close();
                await staticContext.close();
            }
        }
    );
}

test(
    "an item image outside the allowlist renders no <img> and sends no request",
    { skip: !hasBuild },
    async () => {
        const hero = await openHero({
            image: "https://evil.example/track.png",
        });
        try {
            await hero.page
                .locator(".nft-media-unavailable")
                .waitFor({ timeout: CONDITION_TIMEOUT });
            assert.equal(await hero.page.locator(HERO).count(), 0);
            assert.deepEqual(
                hero.requests.filter((url) => url.includes("evil.example")),
                []
            );
        } finally {
            await hero.context.close();
        }
    }
);

// --- the page-level error ----------------------------------------------------

const ERROR_BANNER = ".message.is-danger";
// A contract's own reason is shown as it is, so it can be any length.
const LONG_REASON = `the contract refused this ${"0x8974168eC4c9".repeat(60)}`;

/**
 * Open a page that has finished loading, except for one chain read that the
 * test fails when it calls `fail`.
 */
async function openWithFailingRead(
    path,
    viewport,
    {
        wallet,
        message = `execution reverted: ${LONG_REASON}`,
        text,
    } = {}
) {
    const nftType = new URL(path, origin).searchParams.get("type") ?? "text";
    const uri = onChain({
        name: "A token",
        description: "Words",
        ...(text ? { text_uri: text } : {}),
    });
    const answers = {
        ...nftPageAnswers({ nftType, id: 1, uri }),
        ...nftPageAnswers({ nftType, id: 2, uri }),
    };
    // Connect before resizing, as on /mint/, so the phone menu is closed
    // when the layout check starts.
    const vault = path === "/vault/";
    const context = await browser.newContext(vault ? {} : { viewport });
    const page = await context.newPage();
    // Vault reads only for a connected account. On another network the app
    // still reads VinuChain through the RPC intercepted below.
    if (vault) await installMockWallet(page, { chainId: "0x1" });
    else if (wallet) await installMockWallet(page, wallet);
    await routeOffline(page, origin, {
        rpc: {
            eth_call: (body) => answerCall(answers, body),
            eth_blockNumber: EARLY_BLOCK,
        },
    });
    let refusing = true;
    let fail;
    const held = new Promise((resolve) => (fail = resolve));
    // The table selects calls to refuse. Its answers are never sent.
    const refused = chainAnswers(
        path.startsWith("/nft/")
            ? [{ to: nftType, fn: "royaltyInfo", returns: [TEST_ACCOUNT, 0] }]
            : [
                  { to: "text", fn: "lastTokenId", returns: [1] },
                  { to: "image", fn: "lastTokenId", returns: [1] },
              ]
    );
    let holding = 0;
    await page.route("https://rpc.vinuchain.org/**", async (route) => {
        const body = JSON.parse(route.request().postData() || "{}");
        const misses = [];
        if (body.method === "eth_call") answerCall(refused, body, misses);
        if (!refusing || body.method !== "eth_call" || misses.length > 0) {
            return route.fallback();
        }
        holding++;
        await held;
        await route
            .fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    error: { code: 3, message },
                }),
            })
            .catch(() => {});
    });
    await page.goto(`${origin}${path}`);
    await waitForHydration(page);
    if (vault) {
        await connectWallet(page);
        await page.locator(".vinunft-header__network-alert").waitFor();
        await page.setViewportSize(viewport);
    }
    if (path.startsWith("/nft/")) {
        await page.locator("h1", { hasText: "A token" }).waitFor();
        // The scan for its events shows nothing until it is over, and then
        // makes the page shorter.
        await page.getByText("No mint event found").waitFor();
    }
    // Everything else on the page has its answer once two looks half a second
    // apart agree. The network never goes idle: the test holds one read.
    let last = null;
    await waitUntil(
        async () => {
            const now = await page.evaluate(() => document.body.innerHTML);
            const same = now === last;
            last = now;
            if (!same) await page.waitForTimeout(500);
            return same;
        },
        { label: `${path} to finish loading` }
    );
    assert.ok(holding > 0, `${path} no longer makes the read to refuse`);
    const recover = () => (refusing = false);
    return { page, context, fail, recover, banner: page.locator(ERROR_BANNER) };
}

/** Positions to a hundredth of a pixel: Firefox's differ by less when scrolled. */
const steady = (value) =>
    JSON.parse(JSON.stringify(value), (_, v) =>
        typeof v === "number" ? Math.round(v * 100) / 100 : v
    );

/** Nothing lies on the links of the open menu. */
async function menuLinksInReach(page) {
    const links = page.locator(".vinunft-header__menu a");
    assert.ok((await links.count()) > 0);
    for (const link of await links.all()) {
        assert.equal(await coveredBy(link), null);
    }
}

/** How far the page scrolls past its footer. A scroll height is whole pixels. */
const roomBelow = (page) =>
    page.evaluate(() => {
        const { bottom } = document
            .querySelector("footer")
            .getBoundingClientRect();
        return (
            document.documentElement.scrollHeight - Math.round(bottom + scrollY)
        );
    });

const apart = (a, b) =>
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y ||
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x;

for (const [label, viewport] of [
    ["a phone", PHONE],
    ["a desktop", { width: 1280, height: 800 }],
]) {
    for (const [path, content] of [
        ["/", "h1"],
        ["/vault/", "h1"],
        ["/nft/?type=text&id=1", ".columns"],
        ["/nft/?type=image&id=1", ".columns"],
    ]) {
        test(
            `an error on ${path} moves nothing on ${label}`,
            { skip: !hasBuild },
            async () => {
                const { page, context, fail, banner } =
                    await openWithFailingRead(path, viewport);
                const places = async () =>
                    steady(
                        await page.evaluate(
                            (selector) =>
                                [selector, "footer"].map((s) => {
                                    const { top, left, width } = document
                                        .querySelector(s)
                                        .getBoundingClientRect();
                                    return [s, top + scrollY, left, width];
                                }),
                            content
                        )
                    );
                try {
                    assert.equal(await banner.count(), 0);
                    assert.equal(await roomBelow(page), 0);
                    const settled = await places();

                    fail();
                    await banner.waitFor({ timeout: CONDITION_TIMEOUT });
                    assert.deepEqual(await places(), settled, "it opened");

                    // The last line of the page can be read above the error.
                    const end = async () =>
                        steady(
                            await page.evaluate(() => ({
                                scrolled: scrollY,
                                last: document
                                    .querySelector(".vinunft-footer__inner")
                                    .getBoundingClientRect().bottom,
                            }))
                        );
                    await page.evaluate(() =>
                        scrollTo(0, document.documentElement.scrollHeight)
                    );
                    const atEnd = await end();
                    const { y } = await banner.boundingBox();
                    assert.ok(
                        atEnd.last <= y,
                        `the page ends at ${atEnd.last}, the error starts at ${y}`
                    );

                    // Closed here, where a shorter page would have to scroll.
                    await banner.locator(".delete").click();
                    await banner.waitFor({ state: "detached" });
                    assert.deepEqual(await end(), atEnd, "it closed");
                    assert.deepEqual(await places(), settled, "it closed");
                } finally {
                    fail();
                    await context.close();
                }
            }
        );
    }

    test(
        `an error on / can be read on ${label}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, fail, banner } = await openWithFailingRead(
                "/",
                viewport
            );
            try {
                fail();
                await banner.waitFor({ timeout: CONDITION_TIMEOUT });
                // First, and with names the red box on top of the page had too.
                const contrast = await page.evaluate(`(() => {
                    ${CONTRAST_HELPERS}
                    const banner = document.querySelector("${ERROR_BANNER}");
                    const text = (selector) => {
                        const node = banner.querySelector(selector);
                        return ratio(parse(getComputedStyle(node).color), backdrop(node));
                    };
                    // A button is a see-through disc on the strip.
                    const icon = (selector, color) => {
                        const node = banner.querySelector(selector);
                        if (!node) return null;
                        const [r, g, b, a = 1] = parse(getComputedStyle(node).backgroundColor);
                        const under = backdrop(node.parentElement);
                        const disc = [r, g, b].map((v, i) => v * a + under[i] * (1 - a));
                        return ratio(parse(getComputedStyle(node, "::before")[color]), disc);
                    };
                    return {
                        title: text("strong, .message-header p"),
                        message: text(".standard-error-body"),
                        close: icon(".delete", "backgroundColor"),
                        open: icon("[aria-expanded]", "borderTopColor"),
                    };
                })()`);
                const ratios = JSON.stringify(contrast);
                assert.ok(contrast.title >= 4.5, `title contrast: ${ratios}`);
                assert.ok(
                    contrast.message >= 4.5,
                    `message contrast: ${ratios}`
                );
                assert.ok(contrast.close >= 3, `icon contrast: ${ratios}`);
                assert.ok(contrast.open >= 3, `icon contrast: ${ratios}`);

                // A strip, until it is opened. The button stays under the
                // pointer, so a second click closes it.
                const toggle = banner.locator("[aria-expanded]");
                assert.ok((await banner.boundingBox()).height <= 104);
                assert.equal(
                    await toggle.getAttribute("aria-expanded"),
                    "false"
                );
                const place = await toggle.boundingBox();
                await toggle.click();
                assert.equal(
                    await toggle.getAttribute("aria-expanded"),
                    "true"
                );
                assert.deepEqual(await toggle.boundingBox(), place);
                const seen = await page.evaluate(`(() => {
                    const banner = document.querySelector("${ERROR_BANNER}");
                    const body = banner.querySelector(".message-body");
                    const close = banner.querySelector(".delete");
                    const box = (n) => {
                        const { top, bottom, left, right, width, height } = n.getBoundingClientRect();
                        return { top, bottom, left, right, width, height };
                    };
                    const toggle = banner.querySelector("[aria-expanded]");
                    return {
                        banner: box(banner),
                        close: box(close),
                        toggle: box(toggle),
                        scrolls: body.scrollHeight > body.clientHeight,
                        sideways: document.documentElement.scrollWidth > innerWidth,
                    };
                })()`);
                const said = JSON.stringify(seen);
                assert.ok(
                    seen.banner.height <= viewport.height * 0.4 + 1,
                    said
                );
                assert.ok(seen.banner.top >= 0, said);
                assert.ok(seen.banner.bottom <= viewport.height, said);
                assert.ok(seen.banner.left >= 0, said);
                assert.ok(seen.banner.right <= viewport.width, said);
                assert.equal(seen.sideways, false, said);
                for (const { width, height } of [seen.close, seen.toggle]) {
                    assert.deepEqual([width, height], [24, 24], said);
                }

                // The end of the message is reachable, and the close
                // button stays where it was while it is read.
                if (viewport === PHONE) assert.ok(seen.scrolls, said);
                await banner
                    .locator(".message-body")
                    .evaluate((n) => n.scrollTo(0, n.scrollHeight));
                const close = banner.locator(".delete");
                assert.equal(
                    (await close.boundingBox()).y,
                    seen.close.top,
                    "the close button scrolled away"
                );
                assert.equal(await coveredBy(close), null);
                await toggle.click();
                assert.ok((await banner.boundingBox()).height <= 104);
                // Closed, it is back at its start.
                assert.equal(
                    await banner
                        .locator(".message-body")
                        .evaluate((n) => n.scrollTop),
                    0
                );
            } finally {
                fail();
                await context.close();
            }
        }
    );

    test(
        `an open error shows a sentence whole, with no button to open it, on ${label}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, fail, banner } = await openWithFailingRead(
                "/",
                viewport,
                { message: "header not found" }
            );
            try {
                fail();
                const text = banner.locator(".standard-error-body");
                await waitForTextMatch(text, /^The network gave no usable/);
                assert.equal(await banner.locator("button").count(), 1);
                const inside = await banner
                    .locator(".message-body")
                    .evaluate((node) => {
                        const { top, bottom } = node.getBoundingClientRect();
                        const lines = node.firstElementChild;
                        const text = lines.getBoundingClientRect();
                        return top <= text.top && text.bottom <= bottom;
                    });
                assert.ok(inside, "some of the sentence is cut off");
                assert.equal(await page.getByRole("alert").count(), 1);
                assert.match(
                    await page.getByRole("alert").textContent(),
                    /^Error: The network gave no usable/
                );
            } finally {
                fail();
                await context.close();
            }
        }
    );

    test(
        `an open error leaves the menu and the wallet picker usable on ${label}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, fail, banner } = await openWithFailingRead(
                "/",
                viewport,
                { wallet: {} }
            );
            try {
                fail();
                await banner.waitFor({ timeout: CONDITION_TIMEOUT });
                const connect = page
                    .locator("button", { hasText: /connect wallet/i })
                    .first();
                const burger = page.locator(".vinunft-header__burger");
                const inMenu = await burger.isVisible();
                if (inMenu) await burger.click();
                await connect.waitFor();
                assert.equal(await coveredBy(connect), null);

                await addSafePal(page);
                await connect.click();
                const wallets = await walletsInReach(page);
                assert.equal(await burger.getAttribute("aria-expanded"), "false");
                // Closed by a click beside it, over the error. The error is
                // still there, and can be closed too.
                await page.mouse.click(20, viewport.height - 20);
                await wallets.first().waitFor({ state: "hidden" });
                const close = banner.locator(".delete");
                assert.equal(await coveredBy(close), null);
                await close.click();
                await banner.waitFor({ state: "detached" });
            } finally {
                fail();
                await context.close();
            }
        }
    );
}

test(
    "the room for an open error is gone on the next page",
    { skip: !hasBuild },
    async () => {
        const { page, context, fail, banner } = await openWithFailingRead("/", {
            width: 1280,
            height: 800,
        });
        try {
            fail();
            await banner.waitFor({ timeout: CONDITION_TIMEOUT });
            assert.equal(await roomBelow(page), 800 * 0.35 + 24);
            await banner.locator(".delete").click();
            await banner.waitFor({ state: "detached" });
            assert.equal(await roomBelow(page), 800 * 0.35 + 24);

            await page.evaluate(() => (window.__sameDocument = true));
            await page
                .locator(".vinunft-header__nav a", { hasText: "Mint" })
                .click();
            await page.locator("h1", { hasText: "Mint your NFT" }).waitFor();
            assert.ok(
                await page.evaluate(() => window.__sameDocument),
                "the link loaded a new document, which proves nothing"
            );
            assert.equal(await roomBelow(page), 0);
        } finally {
            fail();
            await context.close();
        }
    }
);

test(
    "the room for an open error is gone on the next item",
    { skip: !hasBuild },
    async () => {
        const { page, context, fail, recover, banner } =
            await openWithFailingRead("/nft/?type=text&id=1", PHONE);
        try {
            fail();
            await banner.waitFor({ timeout: CONDITION_TIMEOUT });
            await banner.locator(".delete").click();
            await banner.waitFor({ state: "detached" });
            assert.notEqual(await roomBelow(page), 0);

            recover();
            // What a link to another item does. The address is the same page.
            await page.evaluate(() => {
                window.__sameDocument = true;
                window.___navigate("/nft/?type=text&id=2");
            });
            await page
                .locator(".nft-provenance dd", { hasText: /^2$/ })
                .waitFor();
            await page.locator("h1", { hasText: "A token" }).waitFor();
            assert.ok(await page.evaluate(() => window.__sameDocument));
            assert.equal(await roomBelow(page), 0);
        } finally {
            fail();
            await context.close();
        }
    }
);

test("an open error prints once, in full", { skip: !hasBuild }, async () => {
    const { page, context, fail, banner } = await openWithFailingRead("/", {
        width: 1280,
        height: 400,
    });
    try {
        fail();
        await banner.waitFor({ timeout: CONDITION_TIMEOUT });
        for (const isOpen of [false, true]) {
            if (isOpen) await banner.locator("[aria-expanded]").click();
            await page.emulateMedia({ media: "print" });
            assert.deepEqual(
                await banner.evaluate((node) => {
                    const body = node.querySelector(".message-body");
                    const text = node.querySelector(".standard-error-body");
                    return {
                        buttons: getComputedStyle(
                            node.querySelector(".page-error__buttons")
                        ).display,
                        position: getComputedStyle(node).position,
                        cut: body.scrollHeight - body.clientHeight,
                        // Browsers do not print the red under it.
                        color: getComputedStyle(text).color,
                    };
                }),
                {
                    buttons: "none",
                    position: "static",
                    cut: 0,
                    color: "rgb(0, 0, 0)",
                },
                isOpen ? "opened" : "closed"
            );
            assert.equal(await roomBelow(page), 0);
            await page.emulateMedia({ media: null });
        }
    } finally {
        fail();
        await context.close();
    }
});

test(
    "an open error can be read to its end and closed by keyboard alone",
    { skip: !hasBuild },
    async () => {
        const { page, context, fail, banner } = await openWithFailingRead(
            "/",
            PHONE
        );
        const focused = (locator) =>
            locator.evaluate((node) => node === document.activeElement);
        const burger = page.locator(".vinunft-header__burger");
        const toggle = banner.locator("[aria-expanded]");
        const text = banner.locator(".message-body");
        const close = banner.locator(".delete");
        try {
            fail();
            await banner.waitFor({ timeout: CONDITION_TIMEOUT });
            await burger.focus();
            await page.keyboard.press("Tab");
            assert.ok(await focused(toggle));
            await page.keyboard.press("Enter");
            assert.equal(await toggle.getAttribute("aria-expanded"), "true");

            await page.keyboard.press("Shift+Tab");
            assert.ok(await focused(text));
            const left = () =>
                text.evaluate(
                    (n) => n.scrollHeight - n.clientHeight - n.scrollTop
                );
            assert.ok((await left()) > 20, "nothing to scroll");
            await page.keyboard.press("End");
            await waitUntil(async () => (await left()) < 1, {
                timeout: 5000,
                label: "the end of the message",
            });

            await page.keyboard.press("Tab");
            await page.keyboard.press("Tab");
            assert.ok(await focused(close));
            await page.keyboard.press("Enter");
            await banner.waitFor({ state: "detached" });
            assert.ok(await focused(burger), "the focus did not go back");
            assert.equal(await coveredBy(burger), null);
        } finally {
            fail();
            await context.close();
        }
    }
);

test(
    "closing an open error by keyboard leaves the focus somewhere in view",
    { skip: !hasBuild },
    async () => {
        const { page, context, fail, banner } = await openWithFailingRead(
            "/",
            PHONE
        );
        try {
            fail();
            await banner.waitFor({ timeout: CONDITION_TIMEOUT });
            // From nowhere, as after a click on the page itself.
            await page.evaluate(() => document.activeElement.blur());
            await banner.locator(".delete").focus();
            await page.keyboard.press("Space");
            await banner.waitFor({ state: "detached" });
            const home = page.locator(".vinunft-header__home");
            assert.ok(
                await home.evaluate((node) => node === document.activeElement)
            );
            assert.equal(await coveredBy(home), null);
        } finally {
            fail();
            await context.close();
        }
    }
);

/**
 * /mint/ filled in, with a wallet that has just failed to mint if `fails`. On
 * another `network` the page has the alert and refuses to mint.
 */
async function openMint({ network, reason, fails = true, ...viewport }) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await installMockWallet(page, {
        chainId: network,
        ...(reason
            ? {
                  chain: {
                      estimateGasError: `execution reverted: ${reason}`,
                  },
              }
            : { reject: ["eth_sendTransaction"] }),
    });
    await routeOffline(page, origin);
    await page.goto(`${origin}/mint/`);
    await connectWallet(page);
    if (network) {
        await page.locator(".vinunft-header__network-alert").waitFor();
    }
    await page.setViewportSize(viewport);
    await page.locator("select#content").selectOption("text/plain");
    await page.locator('input[name="title"]').fill("Declined");
    await page.locator('input[name="description"]').fill("No dialog");
    await page.locator("textarea.textarea").fill("Hello");
    const mint = page.locator("button", { hasText: /^Mint$/ });
    const error = page.locator(ERROR_BANNER);
    if (fails) {
        await mint.click();
        await error.waitFor({ timeout: CONDITION_TIMEOUT });
        await mint.waitFor();
    }
    if (network) {
        assert.match(await error.innerText(), /on another network/);
        assert.deepEqual(await sends(page), []);
    }
    await page.evaluate(() => scrollTo(0, 0));
    return { page, context, mint, error };
}

// Reproduce the lost banner in #177. The page redraws while clearing its
// error. The same failure arrives after that commit's effects have requested
// the clear, but before React has drawn it. A later redraw can mask the loss.
const holdDuringClear = (trigger, read = null) =>
    trigger.evaluate((node, read) => {
        const wallet = window.ethereum;
        const request = wallet.request.bind(wallet);
        const post = MessagePort.prototype.postMessage;
        let time = performance.now();
        let tasks = 0;
        let resume;
        let ready;
        const paused = new Promise((resolve) => (ready = resolve));

        // React 18 posts null to continue after its 5 ms turn. Advancing the
        // clock per read makes it yield between callbacks even on a fast CPU.
        // After the page commits, let the effects run and hold the redraw.
        performance.now = () => (time += 2);
        MessagePort.prototype.postMessage = function (data, ...rest) {
            const send = () => post.call(this, data, ...rest);
            const committed = read
                ? !node.isConnected
                : node.textContent === "Uploading...";
            if (data === null && committed && ++tasks === 2) {
                resume = send;
                ready();
            } else {
                send();
            }
        };
        wallet.request = async (args) => {
            const failing = read
                ? args.params?.[0]?.data?.startsWith(read)
                : args.method === "eth_sendTransaction";
            if (failing) {
                await paused;
                delete performance.now;
                MessagePort.prototype.postMessage = post;
                wallet.request = request;
                // Let the failure reach the page before the next redraw.
                window.__failedDuringClear = true;
                setTimeout(resume, 0);
            }
            return request(args);
        };
    }, read);

const selectorOf = (fn) => ethers.utils.id(fn).slice(0, 10);

const refuseReads = (page, ...selectors) =>
    page.evaluate((selectors) => {
        const wallet = window.ethereum;
        const request = wallet.request.bind(wallet);
        wallet.request = async (args) => {
            const data = args.params?.[0]?.data;
            if (selectors.some((selector) => data?.startsWith(selector))) {
                throw Object.assign(new Error("Internal JSON-RPC error."), {
                    code: -32603,
                });
            }
            return request(args);
        };
    }, selectors);

// Keep the item's edition-size read in flight until the test answers it.
const holdSupply = (page) =>
    page.evaluate((supply) => {
        const wallet = window.ethereum;
        const request = wallet.request.bind(wallet);
        const pending = new Promise((resolve) => {
            window.__answerSupply = () => resolve(true);
            window.__rejectSupply = () => resolve(false);
        });
        wallet.request = async (args) => {
            if (args.params?.[0]?.data?.startsWith(supply)) {
                window.__supplyRequested = true;
                if (await pending) return "0x" + "6".padStart(64, "0");
                window.__supplyFailed = true;
                throw Object.assign(new Error("Internal JSON-RPC error."), {
                    code: -32603,
                });
            }
            return request(args);
        };
    }, selectorOf("totalSupply(uint256)"));

const expectNewAlert = async (page, error, first, message) => {
    await page.waitForFunction(() => window.__failedDuringClear);
    await page.waitForFunction((node) => !node.isConnected, first);
    await error.waitFor({ timeout: CONDITION_TIMEOUT });
    assert.equal(await error.locator('[role="alert"]').innerText(), message);
};

test(
    "a second wallet refusal still announces the mint error while it clears",
    { skip: !hasBuild },
    async () => {
        const { page, context, mint, error } = await openMint({
            width: 375,
            height: 553,
        });
        try {
            // The estimate is the form's last unrelated redraw.
            await page.getByText("Estimated network fee").waitFor();
            const first = await error.locator('[role="alert"]').elementHandle();
            const message = await first.innerText();
            assert.match(message, /rejected the request/i);
            await holdDuringClear(mint);
            await mint.evaluate((button) => button.click());
            await page.locator(".Toastify__toast").nth(1).waitFor();
            await mint.waitFor();
            await expectNewAlert(page, error, first, message);
        } finally {
            await context.close();
        }
    }
);

test(
    "a second listing check failure still announces the buy error while it clears",
    { skip: !hasBuild },
    async () => {
        const seller = ethers.utils.getAddress(
            "0x00000000000000000000000000000000000d1ea5"
        );
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await installMockWallet(page, {
                chain: {
                    blockNumber: BLOCK,
                    answers: {
                        ...nftPageAnswers({
                            listings: [
                                {
                                    paymentToken: "wvc",
                                    price: "3.125",
                                    seller,
                                    amount: 4,
                                },
                            ],
                            balances: { [seller]: 10 },
                            approvals: { [seller]: true },
                            allowance: ethers.constants.MaxUint256,
                        }),
                        ...chainAnswers([
                            {
                                to: "wvc",
                                fn: "balanceOf",
                                args: [TEST_ACCOUNT],
                                returns: [ethers.constants.WeiPerEther.mul(100)],
                            },
                        ]),
                    },
                },
            });
            await routeOffline(page, origin, { rpc: walletChainRpc(page) });
            await page.goto(`${origin}/nft/?type=text&id=1`);

            // A slow edition-size read redraws the page as the buyer tries
            // again. The listing check fails before a toast or a wallet prompt.
            const listing = selectorOf("getListing(address,uint256,uint256)");
            await holdSupply(page);
            await connectWallet(page);
            await page.waitForFunction(() => window.__supplyRequested);
            const error = page.locator(ERROR_BANNER);
            const openBuy = async () => {
                await openModal(page, /^Buy$/);
                const buy = footerButton(page);
                await waitForTextMatch(buy, /^Buy$/);
                await waitUntil(() => buy.isEnabled(), { label: "Buy" });
                return buy;
            };
            const buy = await openBuy();
            await refuseReads(page, listing);
            await buy.evaluate((button) => button.click());
            await waitForTextMatch(error, /Could not check the listing before buying/);
            const first = await error.locator('[role="alert"]').elementHandle();
            const message = await first.innerText();
            const second = await openBuy();
            await holdDuringClear(second, listing);
            await second.evaluate((button) => {
                button.click();
                window.__answerSupply();
            });
            await page.getByText(/Edition size:\s*6/).waitFor();
            await expectNewAlert(page, error, first, message);
            assert.equal(await page.locator(".Toastify__toast").count(), 0);
            assert.deepEqual(await sends(page), []);
        } finally {
            await context.close();
        }
    }
);

test(
    "a read on the next page can fail with the same error during navigation",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await installMockWallet(page, {
                chain: { blockNumber: BLOCK, answers: nftPageAnswers() },
            });
            await routeOffline(page, origin, { rpc: walletChainRpc(page) });
            await page.goto(`${origin}/nft/?type=text&id=1`);
            const latest = selectorOf("lastTokenId()");
            await refuseReads(page, selectorOf("totalSupply(uint256)"), latest);
            await connectWallet(page);
            const error = page.locator(ERROR_BANNER);
            const first = await error.locator('[role="alert"]').elementHandle();
            const message = await first.innerText();
            assert.match(message, /public RPC is busy or unreachable/);

            // The home page's read fails in the same batch that clears the
            // item's error. There is no intervening render of an empty banner.
            await holdDuringClear(first, latest);
            await page.evaluate(() => window.___navigate("/"));
            await page.getByRole("heading", { name: "Latest NFTs" }).waitFor();
            await expectNewAlert(page, error, first, message);
        } finally {
            await context.close();
        }
    }
);

test(
    "a late item read cannot show an error on the media page before cleanup",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            const answers = nftPageAnswers();
            await installMockWallet(page, {
                chain: { blockNumber: BLOCK, answers },
            });
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: (body) => answerCall(answers, body),
                },
            });
            await page.goto(`${origin}/nft/?type=text&id=1`);
            await holdSupply(page);
            await connectWallet(page);
            await page.waitForFunction(() => window.__supplyRequested);
            await page.getByText("No mint event found").waitFor();
            const error = page.locator(ERROR_BANNER);
            assert.equal(await error.count(), 0);

            // Reject the old read after the media page commits but before
            // React runs the previous page's cleanup. Watch even for a flash.
            await page.evaluate(() => {
                window.__alerts = 0;
                new MutationObserver((changes) => {
                    for (const { addedNodes } of changes) {
                        for (const node of addedNodes) {
                            const body = ".standard-error-body";
                            if (node.matches?.(body) || node.querySelector?.(body)) {
                                window.__alerts++;
                            }
                        }
                    }
                }).observe(document, { subtree: true, childList: true });
                const post = MessagePort.prototype.postMessage;
                let time = performance.now();
                performance.now = () => (time += 2);
                MessagePort.prototype.postMessage = function (data, ...rest) {
                    if (data === null && document.querySelector(".media-kit-page")) {
                        delete performance.now;
                        MessagePort.prototype.postMessage = post;
                        window.__rejectSupply();
                        setTimeout(() => post.call(this, data, ...rest), 0);
                        return;
                    }
                    post.call(this, data, ...rest);
                };
                window.___navigate("/media/");
            });
            await page.waitForFunction(() => window.__supplyFailed);
            // Media fills in its asset URLs in its mount effect. Wait for
            // that redraw, which follows cleanup and the banner's own effect.
            await page.waitForFunction(() =>
                document
                    .querySelector(".media-kit-card input")
                    ?.value.startsWith(location.origin)
            );
            assert.equal(await page.evaluate(() => window.__alerts), 0);
            assert.equal(await error.count(), 0);
        } finally {
            await context.close();
        }
    }
);

/** Wait past keepInView's 200 ms and for WebKit's later scroll to settle.
 * The timer also fires if the browser stops sending frames. */
const scrolledTo = (page) =>
    page.evaluate(
        () =>
            new Promise((resolve, reject) => {
                const began = performance.now();
                const places = [];
                const timeout = setTimeout(() => {
                    cancelAnimationFrame(frame);
                    reject(
                        new Error(`scroll did not settle: ${places.slice(-10)}`)
                    );
                }, 5000);
                const sample = () => {
                    places.push(scrollY);
                    if (
                        performance.now() - began >= 250 &&
                        places.length >= 5 &&
                        new Set(places.slice(-5)).size === 1
                    ) {
                        clearTimeout(timeout);
                        resolve(scrollY);
                    } else {
                        frame = requestAnimationFrame(sample);
                    }
                };
                let frame = requestAnimationFrame(sample);
            })
    );

/**
 * Press `key` until the last node for the selector `last` has the focus, and
 * say where each control on the way was. In a frame, that is the link in it.
 */
async function walkTo(page, key, last) {
    const stops = [];
    do {
        await page.keyboard.press(key);
        await scrolledTo(page);
        stops.push(
            await page.evaluate((last) => {
                const node = document.activeElement;
                const frame = node.contentDocument;
                const control = frame?.activeElement ?? node;
                const box = (n) => n.getBoundingClientRect();
                const start = frame ? box(node).top + node.clientTop : 0;
                const inside = (s) => Boolean(node.closest(s));
                return {
                    what: control.name || control.id || control.textContent,
                    isTextBox: control.matches("textarea.textarea"),
                    top: start + box(control).top,
                    bottom: start + box(control).bottom,
                    inHeader: inside(".vinunft-header-shell"),
                    inError: inside(".message.is-danger"),
                    // Not when the frame itself has the focus.
                    inFrame: Boolean(frame) && control !== frame.body,
                    isFrame: Boolean(frame) && control === frame.body,
                    isLast: node === [...document.querySelectorAll(last)].pop(),
                    from: inside(".vinunft-header-shell")
                        ? 0
                        : Math.max(
                              0,
                              box(
                                  document.querySelector(
                                      ".vinunft-header-shell"
                                  )
                              ).bottom
                          ),
                    to:
                        document
                            .querySelector(".message.is-danger")
                            ?.getBoundingClientRect().top ?? innerHeight,
                    scrolled: scrollY,
                    menu: Boolean(
                        document.querySelector(
                            ".vinunft-header__menu.is-active"
                        )
                    ),
                };
            }, last)
        );
    } while (!stops.at(-1).isLast && stops.length < 80);
    assert.ok(stops.at(-1).isLast, JSON.stringify(stops));
    return stops;
}

/** Whether a stop is under the header or the error, or out of the window. */
const isUnder = ({ top, bottom, from, to }) =>
    top < from ||
    top >= to ||
    // The top of a taller one is what counts.
    (bottom > to && bottom - top + 16 < to - from);

test("a tall control reached by keyboard must start in the visible area", () => {
    const area = { from: 80, to: 200 };
    assert.equal(isUnder({ ...area, top: 80, bottom: 300 }), false);
    assert.equal(isUnder({ ...area, top: 200, bottom: 420 }), true);
});

// The header lies over the top of the window from 540px high. It is about
// 80px high, or 181 to 182px with the network alert, and taller with the
// menu open.
for (const { how, menu, expand, ...options } of [
    { how: "with no open error", width: 375, height: 540, fails: false },
    {
        how: "at 400% zoom with the alert",
        width: 320,
        height: 256,
        network: "0x1",
    },
    { how: "with the alert", width: 1280, height: 650, network: "0x1" },
    {
        how: "on a phone with the alert",
        width: 375,
        height: 540,
        network: "0x1",
    },
    {
        how: "with the whole message",
        width: 375,
        height: 540,
        reason: LONG_REASON,
        expand: true,
    },
    { how: "with the menu open", width: 414, height: 896, menu: true },
]) {
    test(
        `a control reached by keyboard is clear of the header and an error ${how}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, error } = await openMint(options);
            const toggle = error.locator("[aria-expanded]");
            const burger = page.locator(".vinunft-header__burger");
            try {
                if (expand) {
                    await toggle.click();
                    // The toast has the same long message.
                    const toasts = await page
                        .locator(".Toastify__toast-container")
                        .boundingBox();
                    const { y } = await error.boundingBox();
                    const { height } = await page
                        .locator(".vinunft-header-shell")
                        .boundingBox();
                    assert.ok(
                        toasts.y >= height && toasts.y + toasts.height <= y,
                        JSON.stringify({ toasts, y, height })
                    );
                }
                if (menu) await burger.click();
                await page.locator(".vinunft-header__home").focus();

                const walk = async (key, last) => {
                    const stops = await walkTo(page, key, last);
                    const inPage = stops.filter(
                        (at) => !at.inHeader && !at.inError
                    );
                    assert.deepEqual(
                        inPage.filter(isUnder),
                        [],
                        `${key}: under the header or the error`
                    );
                    if (options.reason) {
                        // With a full strip, even the text box's focus outline
                        // must fit between the two edges.
                        const box = inPage.find((at) => at.isTextBox);
                        assert.ok(
                            box &&
                                box.top >= box.from + 6 &&
                                box.bottom <= box.to - 6,
                            `${key}: text box outline ${JSON.stringify(box)}`
                        );
                    }
                    const sticky = options.height >= 540;
                    // A header that scrolls can end up under the error too.
                    assert.deepEqual(
                        stops.filter(
                            (at) => at.inHeader && !sticky && isUnder(at)
                        ),
                        []
                    );
                    // The header and the error lie still over the page.
                    assert.deepEqual(
                        stops.filter(
                            (at, i) =>
                                (at.inError || (at.inHeader && sticky)) &&
                                i > 0 &&
                                at.scrolled !== stops[i - 1].scrolled
                        ),
                        [],
                        `${key}: the page moved`
                    );
                    // The menu closes as the focus leaves the header.
                    assert.deepEqual(
                        stops.filter((at) => at.menu && !at.inHeader),
                        []
                    );
                    return { stops, inPage: inPage.map((at) => at.what) };
                };
                const down = await walk("Tab", ".vinunft-footer a");
                assert.ok(down.inPage.length > 12, down.inPage.join());
                assert.equal(
                    down.stops.some((at) => at.menu),
                    Boolean(menu)
                );
                const up = await walk("Shift+Tab", ".vinunft-header__home");
                // It starts at the last link, so it does not reach that again.
                assert.deepEqual(up.inPage.reverse(), down.inPage.slice(0, -1));

                if (options.network && options.height >= 540) {
                    // From far down the page, the alert's button does not
                    // move it.
                    const button = page.locator(
                        ".vinunft-header__network-alert button"
                    );
                    const far = await page.evaluate(() => {
                        scrollTo(0, 400);
                        return scrollY;
                    });
                    assert.ok(far > 200, `only ${far}px down`);
                    await button.focus();
                    assert.equal(await coveredBy(button), null);
                    await button.click({ trial: true });
                    assert.equal(await page.evaluate(() => scrollY), far);
                }
                if (expand) {
                    // Another error takes the place of this one, closed.
                    await page.locator("select#content").selectOption("image");
                    await page.locator(".file-input").setInputFiles({
                        name: "large.png",
                        mimeType: "image/png",
                        buffer: Buffer.alloc(3 * 1024 * 1024 + 1),
                    });
                    await waitForTextMatch(
                        error.locator(".standard-error-body"),
                        /^That image is larger/
                    );
                    assert.equal(
                        await page.locator(`${ERROR_BANNER}.is-open`).count(),
                        0
                    );
                }
            } finally {
                await context.close();
            }
        }
    );
}

const TEXT_NFT_LINKS = Array.from({ length: 20 }, (_, i) => `link ${i + 1}`);

/**
 * Open a text NFT with links all the way down. Its frame is as tall as its
 * text, and the page sees only the frame as focused. The links are closer
 * together than the header or an error is tall, so some land under each.
 */
async function openTextNft(viewport, { wallet } = {}) {
    const words = "\n\nSome words.";
    const markdown = TEXT_NFT_LINKS.map(
        (name) => `[${name}](https://example.org/)`
    ).join(`${words}\n\n`);
    const opened = await openWithFailingRead("/nft/?type=text&id=1", viewport, {
        wallet,
        text: `data:text/markdown;base64,${Buffer.from(markdown).toString(
            "base64"
        )}`,
    });
    const { height } = await opened.page.locator("iframe").boundingBox();
    assert.ok(height > 1.5 * viewport.height, `only ${height}px`);
    const links = opened.page.frameLocator("iframe").locator("a");
    return { ...opened, links };
}

/**
 * Press Tab on the control before the frame, the last in the header. The first
 * link is in the window then, but under the header or its open menu.
 */
async function tabIntoFrame(page, first) {
    const burger = page.locator(".vinunft-header__burger");
    if (await burger.isVisible()) await burger.click();
    await page
        .locator(".vinunft-header__menu button")
        .evaluate((node) => node.focus({ preventScroll: true }));
    const top = async () => (await first.boundingBox()).y;
    await page.evaluate((y) => scrollBy(0, y), (await top()) - 40);
    await scrolledTo(page);
    const hidden = await top();
    assert.ok(hidden > 0 && hidden < 80, `it is at ${hidden}`);
    const isFocused = () =>
        first.evaluate((node) => node === node.ownerDocument.activeElement);
    await page.keyboard.press("Tab");
    // Firefox stops at the frame itself first.
    if (!(await isFocused())) await page.keyboard.press("Tab");
    await scrolledTo(page);
    assert.ok(await isFocused(), "the link has no focus");
    return top();
}

test("a wrong-network alert that comes late leaves a focused link in a text NFT in sight", { skip: !hasBuild }, async () => {
    const { page, context, fail, links } = await openTextNft(DESKTOP, {
        wallet: { chainId: "0x1" },
    });
    try {
        const answerNetwork = await holdNetwork(page);
        await connectWallet(page);
        const header = page.locator(".vinunft-header-shell");
        const under = async () => (await header.boundingBox()).height;
        const before = await under();
        const top = await tabIntoFrame(page, links.first());
        assert.ok(top >= before && top < before + 40, `it is at ${top}`);
        await answerNetwork();
        await page.locator(".vinunft-header__network-alert").waitFor();
        await scrolledTo(page);
        const after = await under();
        assert.ok(after > before + 40, `the header is ${after} px high`);
        const { y } = await links.first().boundingBox();
        assert.ok(y >= after, `the link is at ${y}, under ${after}`);
    } finally {
        fail();
        await context.close();
    }
});

test("a wrong-network alert that comes late does not scroll a page with the focus under an error", { skip: !hasBuild }, async () => {
    const { page, context, fail, banner } = await openTextNft(DESKTOP, {
        wallet: { chainId: "0x1" },
    });
    try {
        const answerNetwork = await holdNetwork(page);
        await connectWallet(page);
        fail();
        await banner.waitFor({ timeout: CONDITION_TIMEOUT });
        const link = page.locator(".vinunft-footer a").first();
        await link.evaluate((node) => {
            node.focus({ preventScroll: true });
            scrollBy(0, node.getBoundingClientRect().bottom - innerHeight + 20);
        });
        await scrolledTo(page);
        const before = await link.boundingBox();
        const strip = await banner.boundingBox();
        const bottom = before.y + before.height;
        assert.ok(bottom > strip.y + 8, `it ends at ${bottom}, over ${strip.y}`);
        assert.ok(bottom <= DESKTOP.height, `it ends at ${bottom}`);
        await answerNetwork();
        const alert = page.locator(".vinunft-header__network-alert");
        await alert.waitFor();
        await scrolledTo(page);
        // The alert pushes the page down, unless the browser makes up for it.
        const { height } = await alert.boundingBox();
        const moved = (await link.boundingBox()).y - before.y;
        assert.ok(moved > -2 && moved < height + 30, `it moved ${moved} px`);
    } finally {
        fail();
        await context.close();
    }
});

// Each on a page of its own: Firefox starts the next Tab into a frame from
// where the last focus or press in it was.
for (const [key, start, last, names] of [
    ["Tab", ".vinunft-header__home", ".vinunft-footer a", TEXT_NFT_LINKS],
    [
        "Shift+Tab",
        ".vinunft-footer a",
        ".vinunft-header__home",
        [...TEXT_NFT_LINKS].reverse(),
    ],
]) {
    test(
        `a link in a text NFT reached by keyboard is clear of the header and an error on a phone, ${key}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, fail, banner, links } = await openTextNft(
                PHONE
            );
            try {
                const [one, two] = await Promise.all(
                    [0, 1].map((i) => links.nth(i).boundingBox())
                );
                assert.ok(two.y - one.y < 80, "too far apart");
                fail();
                await banner.waitFor({ timeout: CONDITION_TIMEOUT });
                const said = [];
                page.on("console", (message) => said.push(message.text()));
                await page.locator(start).last().focus();
                const stops = (await walkTo(page, key, last)).filter(
                    (at) => !at.inHeader && !at.inError && !at.isFrame
                );
                assert.deepEqual(
                    stops.filter((at) => at.inFrame).map((at) => at.what),
                    names
                );
                assert.deepEqual(stops.filter(isUnder), []);
                // Safari reports each event a page tries to hear in the
                // frame, which allows no scripts.
                assert.deepEqual(said, []);
            } finally {
                fail();
                await context.close();
            }
        }
    );
}

test(
    "Tab into a text NFT shows its links, and a mouse press on one moves nothing, on a phone",
    { skip: !hasBuild },
    async () => {
        const { page, context, fail, links } = await openTextNft(PHONE);
        /** Put half of a link under the header, 80px high, and wait. */
        const hide = async (link) => {
            const { y } = await link.boundingBox();
            await page.evaluate((by) => scrollBy(0, by), y - 72);
            return scrolledTo(page);
        };
        try {
            const top = await tabIntoFrame(page, links.first());
            assert.ok(top >= 80, `it is at ${top}`);
            assert.equal(
                await page.locator(".vinunft-header__menu.is-active").count(),
                0
            );

            // The next one, after a pause.
            await hide(links.nth(1));
            await page.keyboard.press("Tab");
            await scrolledTo(page);
            const { y } = await links.nth(1).boundingBox();
            assert.ok(y >= 80, `the next is at ${y}`);

            const before = await hide(links.nth(2));
            const link = await links.nth(2).boundingBox();
            await page.mouse.move(link.x + 5, link.y + 13);
            // Not released: that would open the link.
            await page.mouse.down();
            assert.equal(await scrolledTo(page), before);
        } finally {
            fail();
            await context.close();
        }
    }
);

/**
 * Where something in the frame is, as the page sees it. Playwright's own look
 * into a frame leaves mouse listeners there. This frame allows no scripts, so
 * the browser reports each press they hear as an error.
 */
const lookIntoFrame = (page, selector, index) =>
    page.evaluate(
        ([selector, index]) => {
            const frame = document.querySelector("iframe");
            const { left, top } = frame.getBoundingClientRect();
            const inside = frame.contentDocument;
            const node = inside.querySelectorAll(selector)[index];
            const { x, y, height } = node.getBoundingClientRect();
            return {
                x: left + frame.clientLeft + x,
                y: top + frame.clientTop + y,
                height,
                hasFocus: node === inside.activeElement,
            };
        },
        [selector, index]
    );

for (const [what, selector, index, again] of [
    ["a link", "a", 8],
    ["plain text", "p", 17],
    ["plain text again after a focus change", "p", 17, true],
]) {
    const pressed = [selector, index];
    test(
        `Tab after a mouse press on ${what} in a text NFT shows the next link, and the press moves nothing`,
        { skip: !hasBuild },
        async () => {
            const { page, context, fail, banner } = await openTextNft({
                width: 1280,
                height: 650,
            });
            try {
                fail();
                await banner.waitFor({ timeout: CONDITION_TIMEOUT });
                const said = [];
                page.on("console", (message) => said.push(message.text()));
                const { y: strip } = await banner.boundingBox();
                // Just above the error, so that the next link is under it.
                const { y } = await lookIntoFrame(page, ...pressed);
                await page.evaluate((by) => scrollBy(0, by), y - strip + 25);
                const inFrame = () =>
                    page.evaluate(
                        () =>
                            document.activeElement ===
                            document.querySelector("iframe")
                    );
                if (again) {
                    // Leave the frame long enough for the page to stop
                    // following its links. Focus can also move without a
                    // pointer release or Tab on the page.
                    const { x, y } = await lookIntoFrame(page, ...pressed);
                    await page.mouse.click(x + 5, y + 8);
                    await scrolledTo(page);
                    assert.ok(await inFrame(), "the frame never got the focus");
                    await banner.locator(".delete").focus();
                    await scrolledTo(page);
                    assert.equal(
                        await inFrame(),
                        false,
                        "the frame kept the focus"
                    );
                }
                const hidden = await lookIntoFrame(page, "a", 9);
                assert.ok(hidden.y + hidden.height > strip, "it is in view");
                const at = await lookIntoFrame(page, ...pressed);
                const before = await scrolledTo(page);
                await page.mouse.move(at.x + 5, at.y + 8);
                await page.mouse.down();
                const held = what === "a link";
                if (!held) await page.mouse.up();
                assert.equal(await scrolledTo(page), before, "the press");
                if (again) {
                    assert.ok(
                        await inFrame(),
                        "the second press missed the frame"
                    );
                }

                await page.keyboard.press("Tab");
                if (held) {
                    assert.equal(
                        await scrolledTo(page),
                        before,
                        "held link moved"
                    );
                    assert.ok((await lookIntoFrame(page, "a", 9)).hasFocus);
                    // Release in place without following the original link.
                    await page.evaluate(() =>
                        document
                            .querySelector("iframe")
                            .contentDocument.querySelectorAll("a")[8]
                            .removeAttribute("href")
                    );
                    await page.mouse.up();
                }
                await scrolledTo(page);
                assert.deepEqual(said, []);
                // Firefox tells the page nothing of the press, so it places the
                // next link by itself.
                if (browser.browserType().name() !== "firefox") {
                    const shown = await lookIntoFrame(page, "a", 9);
                    assert.ok(shown.hasFocus, "the next link has no focus");
                    assert.ok(
                        shown.y >= 80 && shown.y + shown.height <= strip,
                        JSON.stringify({ shown, strip })
                    );
                }
                if (again) {
                    const rest = await walkTo(page, "Tab", ".vinunft-footer a");
                    const after = rest.find((at) => !at.inFrame && !at.isFrame);
                    assert.equal(isUnder(after), false, JSON.stringify(after));
                }
            } finally {
                fail();
                await context.close();
            }
        }
    );
}

/** A simulated pen can stay down while the keyboard moves into a frame. */
const pen = (page, type, buttons) =>
    page.evaluate(
        ([type, buttons]) => {
            document.body.dispatchEvent(
                new PointerEvent(type, {
                    pointerId: 17,
                    pointerType: "pen",
                    buttons,
                    bubbles: true,
                })
            );
        },
        [type, buttons]
    );

test(
    "Tab into a text NFT during a pen press waits for release",
    { skip: !hasBuild },
    async () => {
        const { page, context, links, fail } = await openTextNft({
            width: 1280,
            height: 650,
        });
        try {
            await pen(page, "pointerdown", 1);
            const top = await tabIntoFrame(page, links.first());
            assert.ok(top < 80, `pen moved link to ${top}`);
            await pen(page, "pointerup", 0);
            await scrolledTo(page);
            const link = await lookIntoFrame(page, "a", 0);
            assert.ok(link.hasFocus && link.y >= 80, JSON.stringify(link));
        } finally {
            fail();
            await context.close();
        }
    }
);

for (const order of [
    "press first",
    "Tab repeats",
    "mouse up before Tab up",
    "two pointers",
    "a wheel scroll before release",
]) {
    test(
        `a mouse press with Tab under an open error: ${order}`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openMint({
                width: 414,
                height: 896,
            });
            const menu = page.locator(".vinunft-header__menu.is-active");
            const field = page.locator('input[name="title"]');
            try {
                const burger = page.locator(".vinunft-header__burger");
                await burger.click();
                await burger.focus();
                if (
                    order === "Tab repeats" ||
                    order === "mouse up before Tab up"
                ) {
                    await page.keyboard.down("Tab");
                    await scrolledTo(page);
                }
                // Under the open menu, and above the error.
                await field.evaluate((node) =>
                    scrollBy(0, node.getBoundingClientRect().top - 680)
                );
                const before = await scrolledTo(page);
                assert.equal(await coveredBy(field), null);
                const { x, y } = await field.boundingBox();
                await page.mouse.move(x + 20, y + 10);
                await page.mouse.down();
                // A touch remains down while the mouse button comes up.
                const touch = (type) =>
                    field.evaluate((node, type) => {
                        node.dispatchEvent(
                            new PointerEvent(type, {
                                pointerType: "touch",
                                pointerId: 42,
                                bubbles: true,
                                buttons: type === "pointerdown" ? 1 : 0,
                            })
                        );
                    }, type);
                if (order === "two pointers") await touch("pointerdown");
                assert.ok(
                    await field.evaluate(
                        (node) => node === document.activeElement
                    )
                );
                // Only a keydown during the press moves focus past the title.
                const tabbed = order !== "mouse up before Tab up";
                if (tabbed) {
                    await page.keyboard.press("Tab");
                    assert.equal(
                        await page.evaluate(() => document.activeElement.name),
                        "description"
                    );
                }
                const held = await scrolledTo(page);
                assert.equal(await menu.count(), 1, "menu closed during press");
                assert.equal(held, before, "page moved during press");
                const isWheel = order === "a wheel scroll before release";
                const next = page.locator('input[name="description"]:focus');
                if (isWheel) {
                    // It takes the focused field under the header, 80px high.
                    const top = await next.evaluate((node) => {
                        const top = () => node.getBoundingClientRect().top;
                        node.dispatchEvent(
                            new WheelEvent("wheel", { bubbles: true })
                        );
                        scrollBy(0, top() - 40);
                        return top();
                    });
                    assert.ok(Math.abs(top - 40) < 1, `it is at ${top}`);
                }
                await page.mouse.up();
                if (order === "two pointers") {
                    await page.mouse.move(x + 21, y + 10);
                    const touched = await scrolledTo(page);
                    assert.equal(
                        await menu.count(),
                        1,
                        "menu closed during touch"
                    );
                    assert.equal(touched, before, "page moved during touch");
                    await touch("pointercancel");
                }
                if (!tabbed) await page.keyboard.up("Tab");
                const released = await scrolledTo(page);
                // The menu closes above the field, and the browser scrolls to keep
                // the field in place. WebKit rounds that to a pixel.
                if (isWheel) {
                    const { y } = await next.boundingBox();
                    assert.ok(Math.abs(y - 40) < 2, `scroll undone: ${y}`);
                }
                assert.equal(
                    await menu.count(),
                    tabbed ? 0 : 1,
                    "menu after release"
                );
                if (!tabbed) assert.equal(released, before);
                else {
                    assert.equal(await next.count(), 1);
                    if (!isWheel) assert.equal(await coveredBy(next), null);
                }
            } finally {
                await context.close();
            }
        }
    );
}

for (const end of ["pointerup", "lostpointercapture", "pointerout"]) {
    test(
        `Tab during a pen press under an open error reveals the field after ${end}`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openMint({
                width: 1280,
                height: 650,
            });
            try {
                await pen(page, "pointerdown", 1);
                if (end !== "pointerup") await pen(page, end, 1);
                const field = page.locator('input[name="title"]');
                await field.evaluate((node) => {
                    document.activeElement.dispatchEvent(
                        new KeyboardEvent("keydown", {
                            key: "Tab",
                            bubbles: true,
                        })
                    );
                    node.focus({ preventScroll: true });
                    scrollBy(0, node.getBoundingClientRect().top - 40);
                });
                await scrolledTo(page);
                const top = async () => (await field.boundingBox()).y;
                assert.ok((await top()) < 80, "field moved while pen held");
                await pen(page, end, 0);
                await scrolledTo(page);
                assert.ok(
                    await field.evaluate(
                        (node) => node === document.activeElement
                    )
                );
                assert.ok(
                    (await top()) >= 80,
                    "field still under header after release"
                );
                assert.equal(await coveredBy(field), null);
            } finally {
                await context.close();
            }
        }
    );
}

// Run the input and the wait in the same browser turn to catch even the
// first frame. A separate timer still fires if rendering stops.
const installFrameWait = (page) =>
    page.evaluate(() => {
        window.waitForFrames = (count) =>
            new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    cancelAnimationFrame(frame);
                    reject(new Error("animation frames timed out"));
                }, 5000);
                const tick = () => {
                    if (--count) frame = requestAnimationFrame(tick);
                    else {
                        clearTimeout(timer);
                        resolve();
                    }
                };
                let frame = requestAnimationFrame(tick);
            });
    });

for (const action of ["a mouse press", "a wheel scroll", "Page Down"])
    test(
        `${action} right after Tab moves nothing under an open error`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openMint({
                width: 1280,
                height: 650,
            });
            try {
                await installFrameWait(page);
                // In the page: only there is it sure to be quick enough. In the
                // first frame the focus has moved and nothing else has. In the
                // third the page has scrolled, and is still looking.
                for (const frames of [1, 3]) {
                    const moved = await page.evaluate(
                        async ([frames, action]) => {
                            const send = (Type, type, init) =>
                                document.activeElement.dispatchEvent(
                                    new Type(type, { bubbles: true, ...init })
                                );
                            const field = document.querySelector(
                                'input[name="title"]'
                            );
                            // Its top is under the header, 80px high.
                            const hide = () =>
                                scrollBy(
                                    0,
                                    field.getBoundingClientRect().top - 40
                                );
                            document.activeElement.blur();
                            hide();
                            send(KeyboardEvent, "keydown", { key: "Tab" });
                            field.focus({ preventScroll: true });
                            await window.waitForFrames(frames);
                            if (action === "a mouse press")
                                send(PointerEvent, "pointerdown", {
                                    buttons: 1,
                                });
                            else if (action === "Page Down")
                                send(KeyboardEvent, "keydown", {
                                    key: "PageDown",
                                });
                            else send(WheelEvent, "wheel", { deltaY: 48 });
                            hide();
                            const before = scrollY;
                            await new Promise((done) => setTimeout(done, 300));
                            // A slow machine can draw none in that time.
                            await window.waitForFrames(3);
                            if (action === "a mouse press")
                                send(PointerEvent, "pointerup");
                            return scrollY - before;
                        },
                        [frames, action]
                    );
                    assert.equal(moved, 0, `after ${frames} frames`);
                }
            } finally {
                await context.close();
            }
        }
    );

for (const [what, name, key, stays] of [
    ["a space in a field", "input", " ", false],
    ["Space on a button", "button", " ", false],
    ["End on a checkbox", "checkbox", "End", true],
    ["Space on a card's link", "card", " ", true],
])
    test(
        `Tab ${
            stays
                ? "leaves the page to"
                : "still brings a control into view after"
        } ${what} pressed at once`,
        { skip: !hasBuild },
        async () => {
            const { page, context } =
                name === "card"
                    ? await openFull("/")
                    : await openMint({
                          width: 1280,
                          height: 650,
                          fails: false,
                      });
            try {
                if (name === "card") await settledCards(6)(page);
                await installFrameWait(page);
                const node = {
                    input: page.locator('input[name="title"]'),
                    button: page.locator("button", { hasText: /^Mint$/ }),
                    checkbox: page.locator('input[type="checkbox"]').first(),
                    card: page.getByRole("link", { name: "View Page" }),
                }[name];
                // The button is disabled until the form is valid.
                await node.click({ trial: true });
                // Room to scroll the last button under the header.
                await page.evaluate(
                    () => (document.body.style.paddingBottom = "1000px")
                );
                for (const frames of [0, 1]) {
                    // Its top goes under the header, 80px high. Firefox can
                    // move the page once more after that.
                    await node.evaluate((node) => {
                        document.activeElement.blur();
                        scrollBy(0, node.getBoundingClientRect().top - 40);
                    });
                    await scrolledTo(page);
                    const { from, to, hasFocus } = await node.evaluate(
                        async (node, [key, frames]) => {
                            const send = (key) =>
                                document.activeElement.dispatchEvent(
                                    new KeyboardEvent("keydown", {
                                        key,
                                        bubbles: true,
                                    })
                                );
                            const top = () => node.getBoundingClientRect().top;
                            send("Tab");
                            node.focus({ preventScroll: true });
                            if (frames) await window.waitForFrames(frames);
                            // The first frame may already have moved it.
                            scrollBy(0, top() - 40);
                            const from = top();
                            send(key);
                            await new Promise((done) => setTimeout(done, 300));
                            await window.waitForFrames(3);
                            const hasFocus = document.activeElement === node;
                            return { from, to: top(), hasFocus };
                        },
                        [key, frames]
                    );
                    const what = `${from} to ${to} after ${frames} frames`;
                    assert.ok(hasFocus, `${what}, without the focus`);
                    assert.ok(from < 80, what);
                    // The place on screen: the browser corrects the scroll when
                    // something above changes its height.
                    if (stays) assert.ok(Math.abs(to - from) < 1, what);
                    else assert.ok(to >= 80, what);
                }
            } finally {
                await context.close();
            }
        }
    );

test(
    "Tab in a text NFT respects a wheel scroll over the focused frame",
    { skip: !hasBuild },
    async () => {
        const { page, context, links, fail } = await openTextNft({
            width: 1280,
            height: 650,
        });
        try {
            await tabIntoFrame(page, links.first());
            await page.mouse.move(400, 350);
            const link = await lookIntoFrame(page, "a", 1);
            await page.evaluate((y) => scrollBy(0, y - 40), link.y);
            await page.keyboard.press("Tab");
            // Scroll as soon as the second link clears the sticky header.
            await page.waitForFunction(
                () => {
                    const frame = document.activeElement;
                    const doc = frame.contentDocument;
                    const second = doc.querySelectorAll("a")[1];
                    return (
                        doc.activeElement === second &&
                        frame.getBoundingClientRect().top +
                            frame.clientTop +
                            second.getBoundingClientRect().top >=
                            80
                    );
                },
                null,
                { timeout: CONDITION_TIMEOUT }
            );
            const before = await page.evaluate(() => scrollY);
            await page.mouse.wheel(0, 60);
            const after = await scrolledTo(page);
            assert.ok(
                after > before + 15,
                `wheel reversed: ${before} to ${after}`
            );
        } finally {
            fail();
            await context.close();
        }
    }
);

test(
    "a wheel scroll on the page under an open error keeps the next Tab in a text NFT working",
    { skip: !hasBuild },
    async () => {
        const { page, context, links, fail } = await openTextNft({
            width: 1280,
            height: 650,
        });
        try {
            await tabIntoFrame(page, links.first());
            const before = await page.evaluate(() => {
                const frame = document.activeElement;
                frame.dispatchEvent(
                    new WheelEvent("wheel", { bubbles: true, deltaY: 80 })
                );
                const link = frame.contentDocument.querySelectorAll("a")[1];
                scrollBy(
                    0,
                    frame.getBoundingClientRect().top +
                        frame.clientTop +
                        link.getBoundingClientRect().top -
                        40
                );
                return scrollY;
            });
            assert.equal(await scrolledTo(page), before, "wheel scroll undone");
            assert.ok((await lookIntoFrame(page, "a", 1)).y < 80);
            await page.keyboard.press("Tab");
            await scrolledTo(page);
            const next = await lookIntoFrame(page, "a", 1);
            assert.ok(next.hasFocus && next.y >= 80, JSON.stringify(next));
        } finally {
            fail();
            await context.close();
        }
    }
);

test(
    "Tab and blur on the old page leave no work after navigation",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openMint({
            width: 1280,
            height: 650,
            fails: false,
        });
        try {
            // Hold only the frames queued by these events until Gatsby
            // replaces the header, leaving navigation itself free to render.
            await page.evaluate(() => {
                const request = window.requestAnimationFrame;
                const cancel = window.cancelAnimationFrame;
                const pending = new Map();
                window.requestAnimationFrame = (callback) => {
                    const id = request(() => {});
                    pending.set(id, callback);
                    return id;
                };
                window.cancelAnimationFrame = (id) => {
                    pending.delete(id);
                    cancel(id);
                };
                document.body.dispatchEvent(
                    new KeyboardEvent("keydown", { key: "Tab", bubbles: true })
                );
                window.dispatchEvent(new Event("blur"));
                window.requestAnimationFrame = request;
                window.oldFrames = pending;
                window.framesQueued = pending.size;
                window.oldHeader = document.querySelector(
                    ".vinunft-header-shell"
                );
                window.___navigate("/");
            });
            assert.ok(
                (await page.evaluate(() => window.framesQueued)) > 0,
                "nothing was queued"
            );
            await page.waitForFunction(
                () => window.oldHeader && !window.oldHeader.isConnected
            );
            await scrolledTo(page);
            assert.equal(
                await page.evaluate(() => window.oldFrames.size),
                0,
                "frames survived navigation"
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "an open error keeps the toast reachable at 375 by 60",
    { skip: !hasBuild },
    async () => {
        const { page, context, error } = await openMint({
            width: 375,
            height: 60,
        });
        try {
            const box = page.locator(".Toastify__toast-container");
            const dismiss = box
                .getByRole("button", { name: "Dismiss notification" })
                .first();
            await dismiss.waitFor({ state: "attached" });
            const strip = await error.boundingBox();
            const toast = await box.boundingBox();
            assert.ok(toast && toast.height >= 24, "toast clipped away");
            assert.ok(toast.y >= 0 && toast.y + toast.height <= strip.y);
            await dismiss.click({ timeout: CONDITION_TIMEOUT });
            await box.waitFor({ state: "hidden", timeout: CONDITION_TIMEOUT });
            assert.ok(await error.isVisible());
        } finally {
            await context.close();
        }
    }
);

test(
    "an open error keeps its buttons in reach in a very short window",
    { skip: !hasBuild },
    async () => {
        const { page, context, error } = await openMint({
            width: 375,
            height: 180,
            network: "0x1",
        });
        const toggle = error.locator("[aria-expanded]");
        try {
            // The header with the alert reaches behind the error.
            const header = page.locator(".vinunft-header-shell");
            assert.ok((await header.boundingBox()).height > 180);
            for (const [height, isOpen] of [
                [180, false],
                [180, true],
                [100, true],
                [100, false],
                [120, true],
                [60, false],
                [60, true],
            ]) {
                await page.setViewportSize({ width: 375, height });
                if (
                    (await toggle.getAttribute("aria-expanded")) !== `${isOpen}`
                )
                    await toggle.click();
                const strip = await error.boundingBox();
                assert.ok(strip.height <= height * 0.4, `${strip.height}px`);
                assert.ok(
                    (await error.locator(".message-body").boundingBox())
                        .height >= 20,
                    "one line of text"
                );
                for (const button of [toggle, error.locator(".delete")]) {
                    assert.equal(await coveredBy(button), null);
                    const { width, height } = await button.boundingBox();
                    assert.deepEqual([width, height], [24, 24]);
                }
            }
        } finally {
            await context.close();
        }
    }
);

test(
    "Tab from the browser's own bar brings a control into view, and switching browser tabs moves nothing",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openMint({
            width: 1280,
            height: 650,
            fails: false,
        });
        /** Focus a field and put its top under the header, 80px high. */
        const hide = async (name) => {
            await page.locator(`input[name="${name}"]`).evaluate((node) => {
                node.focus({ preventScroll: true });
                scrollBy(0, node.getBoundingClientRect().top - 40);
            });
            return scrolledTo(page);
        };
        try {
            // The page gets only the end of the key. A context menu can keep
            // the end of a press from it, before the focus goes to the bar.
            await page.evaluate(() => {
                document.body.dispatchEvent(
                    new PointerEvent("pointerdown", { bubbles: true })
                );
                window.dispatchEvent(new Event("blur"));
            });
            await scrolledTo(page);
            const before = await hide("title");
            await page.keyboard.up("Tab");
            assert.notEqual(await scrolledTo(page), before);
            const { y } = await page
                .locator('input[name="title"]')
                .boundingBox();
            assert.ok(y >= 80, `the field is at ${y}`);

            // Ctrl+Tab away and back: the window loses the focus in between.
            const away = await hide("description");
            await page.evaluate(() => window.dispatchEvent(new Event("blur")));
            await page.keyboard.up("Tab");
            assert.equal(await scrolledTo(page), away);
        } finally {
            await context.close();
        }
    }
);

// It is reached from the title field. `lands` names the field that has the focus
// afterwards, if any.
for (const [how, lands, moves] of [
    ["Enter", "title", true],
    // A screen reader can send the same events.
    ["a mouse", "title", false],
    // Its click names no pointer: Safari before 18.2, Firefox before 129.
    ["an older browser's mouse", "title", false],
    ["a tap", null, false],
    ["a tap on an iPhone", null, false],
    ["Enter after a click on the page", null, false],
    ["a mouse after another field and a click on the page", null, false],
    ["assistive technology from another field", "description", false],
])
    test(
        `closing an open error by ${how} leaves the focus on ${
            lands ? `the ${lands}` : "no field"
        } and ${moves ? "brings it into view" : "keeps the page still"}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, error } = await openMint({
                width: 375,
                height: 540,
            });
            const field = page.locator('input[name="title"]');
            const close = error.locator(".delete");
            try {
                await field.evaluate((node) => {
                    node.focus({ preventScroll: true });
                    scrollBy(0, node.getBoundingClientRect().top - 40);
                });
                const before = await scrolledTo(page);
                const focusClose = () =>
                    close.evaluate((node) =>
                        node.focus({ preventScroll: true })
                    );
                const other = page.locator('input[name="description"]');
                const leave = () =>
                    page.evaluate(() => document.activeElement.blur());
                if (how !== "a mouse") await focusClose();
                if (how === "Enter")
                    // What the browser sends when the visitor goes to another
                    // window and comes back.
                    await close.evaluate((node) => {
                        for (const type of ["focusout", "focusin"])
                            node.dispatchEvent(
                                new FocusEvent(type, { bubbles: true })
                            );
                    });
                if (how.includes("another field"))
                    await other.evaluate((node) =>
                        node.focus({ preventScroll: true })
                    );
                if (how.startsWith("a mouse")) {
                    if (how !== "a mouse") await leave();
                    await close.click();
                } else if (how.startsWith("an older"))
                    await close.evaluate((node) =>
                        node.dispatchEvent(
                            new MouseEvent("click", {
                                bubbles: true,
                                detail: 1,
                            })
                        )
                    );
                else if (how.startsWith("assistive"))
                    await close.evaluate((node) => node.click());
                else if (how.startsWith("a tap"))
                    await close.evaluate((node, isPhone) => {
                        // An iPhone says "mouse" for the click alone.
                        if (isPhone)
                            window.matchMedia = (query) => ({
                                matches: query === "(pointer: coarse)",
                            });
                        for (const type of [
                            "pointerdown",
                            "pointerup",
                            "click",
                        ])
                            node.dispatchEvent(
                                new PointerEvent(type, {
                                    bubbles: true,
                                    detail: type === "click" ? 1 : 0,
                                    pointerId: 42,
                                    pointerType:
                                        isPhone && type === "click"
                                            ? "mouse"
                                            : "touch",
                                })
                            );
                    }, how.endsWith("iPhone"));
                else {
                    if (how !== "Enter") {
                        await leave();
                        await focusClose();
                    }
                    await page.keyboard.press("Enter");
                }
                await error.waitFor({ state: "detached" });
                const after = await scrolledTo(page);
                assert.equal(
                    await page.evaluate(
                        () => document.activeElement.name || null
                    ),
                    lands
                );
                const { y } = await field.boundingBox();
                if (moves) assert.ok(y >= 80, `the field is at ${y}`);
                else assert.equal(after, before);
            } finally {
                await context.close();
            }
        }
    );

test(
    "a mouse press as an open error closes by keyboard keeps the page still",
    { skip: !hasBuild },
    async () => {
        const { page, context, error } = await openMint({
            width: 375,
            height: 540,
        });
        try {
            await page.locator('input[name="title"]').focus();
            await error.locator(".delete").focus();
            // In the same event turn as Enter's click, before the next frame.
            // Press the restored control itself so a focus check alone won't do.
            await page.evaluate(() => {
                document.addEventListener(
                    "click",
                    () => {
                        const field = document.activeElement;
                        scrollBy(0, field.getBoundingClientRect().top - 70);
                        field.dispatchEvent(
                            new PointerEvent("pointerdown", {
                                bubbles: true,
                                buttons: 1,
                            })
                        );
                        field.dataset.pressedAt = scrollY;
                    },
                    { once: true }
                );
            });
            await page.keyboard.press("Enter");
            await error.waitFor({ state: "detached" });
            const before = await page
                .locator('input[name="title"]')
                .evaluate((field) => Number(field.dataset.pressedAt));
            assert.ok(before > 0, "press missed the restored field");
            assert.equal(
                await scrolledTo(page),
                before,
                "scroll after dismissal during press"
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "an open error in a window that grows needs no button to open it, and the focus stays in it",
    { skip: !hasBuild },
    async () => {
        const { page, context, error } = await openMint({
            ...PHONE,
            reason: "the contract refused this ".repeat(10),
        });
        const toggle = error.locator("[aria-expanded]");
        try {
            await toggle.focus();
            await page.setViewportSize({ width: 1280, height: 800 });
            await toggle.waitFor({ state: "detached" });
            assert.ok(
                await error
                    .locator(".message-body")
                    .evaluate((node) => node === document.activeElement)
            );
        } finally {
            await context.close();
        }
    }
);

for (const [what, type, selector] of [
    ["the Markdown editor", "text/markdown", ".w-md-editor-text-input"],
    ["any text box", "text/plain", "textarea.textarea"],
]) {
    test(
        `Tab that stays in ${what} does not move the page`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openMint({
                width: 1280,
                height: 650,
                fails: false,
            });
            try {
                await page.locator("select#content").selectOption(type);
                const box = page.locator(selector);
                await box.fill("One\nTwo\nThree");
                if (type === "text/plain") {
                    // The editor also hides the key from the page. This does
                    // not, and keeps the focus in the same way.
                    await box.evaluate((node) =>
                        node.addEventListener("keydown", (event) =>
                            event.preventDefault()
                        )
                    );
                }
                // Its top goes under the header, 80px high.
                await box.evaluate((node) => {
                    node.focus({ preventScroll: true });
                    scrollBy(0, node.getBoundingClientRect().top - 40);
                });
                const before = await scrolledTo(page);
                assert.ok(before > 0);
                assert.ok(
                    (await box.boundingBox()).y < 80,
                    "it is not under the header"
                );
                await page.keyboard.press("Tab");
                assert.equal(await scrolledTo(page), before);
                assert.ok(
                    await box.evaluate(
                        (node) => node === document.activeElement
                    )
                );
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "Tab in an open dialog does not move the page behind it",
    { skip: !hasBuild },
    async () => {
        const { page, context, mint, error } = await openMint({
            width: 568,
            height: 320,
            reason: LONG_REASON,
        });
        try {
            await error.locator("[aria-expanded]").click();
            // With no description, minting asks first.
            await page.locator('input[name="description"]').fill("");
            await mint.evaluate((node) => node.click());
            await page.locator(".modal button", { hasText: "Yes" }).waitFor();
            await page.evaluate(() => scrollTo(0, 200));
            const before = await scrolledTo(page);
            assert.equal(before, 200);
            const { y } = await error.boundingBox();
            const bottoms = [];
            for (const key of ["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
                await page.keyboard.press(key);
                assert.equal(await scrolledTo(page), before, key);
                bottoms.push(
                    await page.evaluate(() => {
                        const node = document.activeElement;
                        return node.closest(".modal")
                            ? node.getBoundingClientRect().bottom
                            : null;
                    })
                );
            }
            assert.ok(!bottoms.includes(null), "the focus left the dialog");
            // In the page, a control this low would have to scroll.
            assert.ok(
                Math.max(...bottoms) > y,
                `nothing in the dialog reaches the error: ${bottoms}, ${y}`
            );
        } finally {
            await context.close();
        }
    }
);

test(
    "Tab out of the page's last link does not move the page",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openMint({
            width: 1280,
            height: 650,
            fails: false,
        });
        try {
            const last = page.locator(".vinunft-footer a").last();
            // A browser can remember the active link while its own bar
            // has focus. Check that the page has focus as well.
            const onLastLink = () =>
                last.evaluate(
                    (node) =>
                        document.hasFocus() && node === document.activeElement
                );
            await last.focus();
            const before = await scrolledTo(page);
            assert.ok(await onLastLink(), "the last link never got focus");
            await page.keyboard.press("Tab");
            const after = await scrolledTo(page);
            // Headless Firefox keeps focus on the last link when Tab is pressed.
            if (browser.browserType().name() !== "firefox") {
                assert.ok(
                    !(await onLastLink()),
                    "focus stayed on the last link"
                );
            }
            assert.equal(after, before, "scroll after leaving the last link");
        } finally {
            await context.close();
        }
    }
);

for (const { how, menu, ...options } of [
    { how: "with the alert", width: 1280, height: 650, network: "0x1" },
    { how: "in a short window", width: 568, height: 320 },
    { how: "with the menu open", width: 414, height: 896, menu: true },
]) {
    test(
        `a mouse press moves nothing under an open error ${how}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, mint } = await openMint(options);
            try {
                if (menu) await page.locator(".vinunft-header__burger").click();
                await installFrameWait(page);
                const frames = () =>
                    page.evaluate(() => window.waitForFrames(5));
                const places = async () =>
                    steady([
                        await mint.boundingBox(),
                        await page
                            .locator(".vinunft-header-shell")
                            .boundingBox(),
                    ]);
                // On another network the page checks the wallet, and sends nothing.
                const asked = options.network
                    ? "eth_accounts"
                    : "eth_sendTransaction";
                let pressed = 0;
                const timesAsked = async () =>
                    (await walletCalls(page)).filter(
                        ({ method }) => method === asked
                    ).length;
                for (const y of [40, 100, 140, 200, 240, 600]) {
                    // A visitor typed in a field, then scrolled to the button.
                    await page
                        .locator('input[name="title"]')
                        .evaluate((node) =>
                            node.focus({ preventScroll: true })
                        );
                    await mint.evaluate((node, y) => {
                        const { top, height } = node.getBoundingClientRect();
                        scrollBy(0, top + height / 2 - y);
                    }, y);
                    await frames();
                    if ((await coveredBy(mint)) !== null) continue;

                    const count = await timesAsked();
                    const before = await places();
                    const [{ x, y: top, width, height }] = before;
                    await page.mouse.move(x + width / 2, top + height / 2);
                    await page.mouse.down();
                    await frames();
                    assert.deepEqual(await places(), before, `at ${y}`);
                    assert.equal(await coveredBy(mint), null, `at ${y}`);
                    await page.mouse.up();
                    await waitForWalletCalls(page, asked, count + 1, {
                        timeout: 10000,
                    });
                    pressed++;
                    await waitUntil(() => mint.isEnabled(), {
                        label: "the button to be ready again",
                    });
                }
                assert.ok(pressed > 0, "the button was never in view");
                assert.equal(
                    await page
                        .locator(".vinunft-header__menu.is-active")
                        .count(),
                    menu ? 1 : 0
                );
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "the header stays at the top of the window only from 540px high",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await routeOffline(page, origin);
            await page.goto(`${origin}/mint/`);
            await waitForHydration(page);
            const tops = [];
            for (const height of [539, 540]) {
                await page.setViewportSize({ width: 1280, height });
                tops.push(
                    await page.evaluate(() => {
                        scrollTo(0, 100);
                        return document
                            .querySelector(".vinunft-header-shell")
                            .getBoundingClientRect().top;
                    })
                );
            }
            assert.deepEqual(tops, [-100, 0]);
        } finally {
            await context.close();
        }
    }
);

test(
    "an open error on a phone keeps a long toast off the header, and stays under the menu",
    { skip: !hasBuild },
    async () => {
        const { page, context, error } = await openMint({
            ...PHONE,
            // In words: a toast does not wrap a long one, so stays low.
            reason: "the contract refused this ".repeat(40),
        });
        const toasts = page.locator(".Toastify__toast-container");
        try {
            // It slides in from the side.
            await waitUntil(
                async () => (await toasts.boundingBox())?.height > 200,
                { label: "the long toast" }
            );
            const { y, height } = await toasts.boundingBox();
            const header = await page
                .locator(".vinunft-header-shell")
                .boundingBox();
            const strip = await error.boundingBox();
            assert.ok(
                y >= header.height && y + height <= strip.y,
                JSON.stringify({ y, height, header, strip })
            );

            await page
                .getByRole("button", { name: "Dismiss notification" })
                .click();
            await page.locator(".Toastify__toast").waitFor({ state: "hidden" });
            await error.locator("[aria-expanded]").click();
            await page.locator(".vinunft-header__burger").click();
            await menuLinksInReach(page);
            // The last in the menu, and low enough to meet the error.
            const wallet = page.locator(".vinunft-header__menu button");
            const box = await wallet.boundingBox();
            const opened = await error.boundingBox();
            assert.ok(box.y + box.height / 2 > opened.y, "they are apart");
            assert.equal(await coveredBy(wallet), null);
        } finally {
            await context.close();
        }
    }
);

test(
    "an open error does not push a toast onto the menu of a phone",
    { skip: !hasBuild },
    async () => {
        // Four lines of a toast, as an ordinary error has.
        const { page, context } = await openMint({
            ...PHONE,
            reason: "a contract can give a reason that takes a few lines of a toast on the screen of a phone, like this one does",
        });
        try {
            const toast = page.locator(".Toastify__toast");
            await waitForTextMatch(toast, /like this one does/);
            await page.locator(".vinunft-header__burger").click();
            await waitUntil(async () => (await coveredBy(toast)) === null, {
                label: "the toast to slide in",
            });
            await menuLinksInReach(page);
        } finally {
            await context.close();
        }
    }
);

// On a phone toasts are as wide as the window, and three do not fit above the
// error. From 560px, such as a phone on its side, they fit beside it.
for (const { toasts = 1, ...viewport } of [
    PHONE,
    { width: 375, height: 553, toasts: 3 },
    { width: 568, height: 320 },
    { width: 667, height: 375, toasts: 2 },
    { width: 1280, height: 800 },
]) {
    test(
        `an error on /mint/ moves nothing and leaves the page usable at ${viewport.width}x${viewport.height}, toasts: ${toasts}`,
        { skip: !hasBuild },
        async () => {
            const context = await browser.newContext();
            const page = await context.newPage();
            try {
                await installMockWallet(page, {
                    reject: ["eth_sendTransaction"],
                });
                await routeOffline(page, origin);
                await page.goto(`${origin}/mint/`);
                await connectWallet(page);
                await page.setViewportSize(viewport);
                await page.locator("select#content").selectOption("text/plain");
                await page.locator('input[name="title"]').fill("Declined");
                await page.locator("textarea.textarea").fill("Hello");
                // The form's own last change, a line above the button.
                await page.getByText("Estimated network fee").waitFor();
                const places = async () =>
                    steady(
                        await page.evaluate(() =>
                            ["h1", "footer"].map(
                                (s) =>
                                    document
                                        .querySelector(s)
                                        .getBoundingClientRect().top + scrollY
                            )
                        )
                    );
                const settled = await places();
                // Where the library puts toasts while no error is open.
                const toastPlace = await page.evaluate(() => {
                    const probe = document.createElement("div");
                    probe.className =
                        "Toastify__toast-container Toastify__toast-container--bottom-right";
                    document.body.append(probe);
                    const { bottom } = getComputedStyle(probe);
                    probe.remove();
                    return bottom;
                });
                const mint = page.locator("button", { hasText: /^Mint$/ });
                const yes = page.locator(".modal button", { hasText: "Yes" });
                const error = page.locator(ERROR_BANNER);
                const burger = page.locator(".vinunft-header__burger");
                const allToasts = page.locator(".Toastify__toast");
                const countToasts = (n) =>
                    waitUntil(async () => (await allToasts.count()) === n, {
                        label: `${n} toasts`,
                    });

                // No description, so minting asks first. The wallet then says
                // no, which raises the error and a toast together.
                // Pressed from script: the last toast can lie on them. A real
                // click would also take the focus out of the text area.
                await page.evaluate(() => document.activeElement.blur());
                for (let n = 1; n <= toasts; n++) {
                    for (const button of [mint, yes]) {
                        await button.evaluate((node) => node.click());
                    }
                    await countToasts(n);
                    await error.waitFor({ timeout: CONDITION_TIMEOUT });
                    await mint.waitFor();
                }
                assert.deepEqual(await places(), settled, "it opened");
                // The newest is on top.
                const toast = allToasts.first();
                await waitForTextMatch(toast, /failed/i);
                const dismissToast = toast.getByRole("button", {
                    name: "Dismiss notification",
                });
                // The toast slides in. Then both are whole and apart.
                let boxes;
                await waitUntil(
                    async () => {
                        const a = await error.boundingBox();
                        const b = await toast.boundingBox();
                        boxes = JSON.stringify({ error: a, toast: b });
                        const whole = [a, b].every(
                            (box) =>
                                box.x >= 0 &&
                                box.y >= 0 &&
                                box.x + box.width <= viewport.width &&
                                box.y + box.height <= viewport.height
                        );
                        return whole && apart(a, b);
                    },
                    {
                        timeout: 10000,
                        label: "the error and the toast to be apart",
                    }
                ).catch((cause) => {
                    throw new Error(`not whole and apart: ${boxes}`, { cause });
                });
                await page.evaluate(() => scrollTo(0, 0));
                const header = await page
                    .locator(".vinunft-header-shell")
                    .boundingBox();
                const { y } = await toast.boundingBox();
                if (viewport.height >= 540) {
                    assert.ok(
                        y >= header.y + header.height,
                        `the toasts reach the header: ${y}`
                    );
                }
                for (const part of [
                    error.locator(".delete"),
                    error.locator(".message-body"),
                    toast,
                    dismissToast,
                    ...((await burger.isVisible()) ? [burger] : []),
                ]) {
                    assert.equal(await coveredBy(part), null);
                }

                // At 400% zoom there is still room for both.
                const placeOfToasts = () =>
                    page
                        .locator(".Toastify__toast-container")
                        .evaluate((node) => getComputedStyle(node).bottom);
                if (viewport.width < 560) {
                    assert.notEqual(await placeOfToasts(), toastPlace);
                    await page.setViewportSize({ width: 320, height: 256 });
                    const above = await toast.boundingBox();
                    assert.ok(above.y >= 0, JSON.stringify(above));
                    assert.ok(apart(above, await error.boundingBox()));
                    await page.setViewportSize(viewport);
                }

                // This message is short. The end of the page also clears the
                // tallest error there can be, 35% of the window and its gap.
                const last = await page.evaluate(() => {
                    scrollTo(0, document.documentElement.scrollHeight);
                    return document
                        .querySelector(".vinunft-footer__inner")
                        .getBoundingClientRect().bottom;
                });
                assert.ok(
                    last <= viewport.height * 0.65 - 12,
                    `the page ends at ${last}`
                );

                // With an error or without, more than one toast reaches the
                // buttons of a dialog on a phone.
                let shown = toasts;
                while (viewport.width < 560 && shown > 1) {
                    await dismissToast.click();
                    await countToasts(--shown);
                }
                // Pressed between the header and the toast. Playwright's own
                // click can scroll it under either.
                if (viewport.width < 560) {
                    const middle =
                        (header.height + (await toast.boundingBox()).y) / 2;
                    await mint.evaluate((node, to) => {
                        const { top, height } = node.getBoundingClientRect();
                        scrollBy(0, top + height / 2 - to);
                    }, middle);
                    assert.equal(await coveredBy(mint), null);
                    const { x, width } = await mint.boundingBox();
                    await page.mouse.click(x + width / 2, middle);
                } else {
                    await mint.click();
                }
                await yes.waitFor();
                assert.ok(
                    // Whatever a toast covers there.
                    await error.evaluate((node) => {
                        // A page made inert behind a dialog is in no hit test.
                        const inert = node.closest("[inert]");
                        if (inert) inert.inert = false;
                        const { left, top, width, height } =
                            node.getBoundingClientRect();
                        const layers = document.elementsFromPoint(
                            left + width / 2,
                            top + height / 2
                        );
                        if (inert) inert.inert = true;
                        const dialog = layers.findIndex((n) =>
                            n.closest(".modal")
                        );
                        return (
                            dialog >= 0 &&
                            dialog < layers.findIndex((n) => node.contains(n))
                        );
                    }),
                    "the dialog is not on top of the error"
                );
                for (const name of ["Yes", "No"]) {
                    const button = page.locator(".modal button", {
                        hasText: name,
                    });
                    assert.equal(await coveredBy(button), null, name);
                    const place = await button.boundingBox();
                    for (const one of await allToasts.all()) {
                        const box = await one.boundingBox();
                        assert.ok(
                            apart(place, box),
                            `a toast lies on ${name}: ${JSON.stringify([
                                place,
                                box,
                            ])}`
                        );
                    }
                }

                // The wallet picker is above both.
                await page.locator(".modal button", { hasText: "No" }).click();
                // Further down, the page's end pushes a header this tall away.
                await page.evaluate(() => scrollTo(0, 0));
                const inMenu = await burger.isVisible();
                if (viewport.height < 600 && viewport.width < 560) {
                    // The menu reaches the corner of a window this short, so a
                    // toast lies on its last links. It does without an error.
                    await dismissToast.click();
                    await countToasts(--shown);
                }
                if (inMenu) await burger.click();
                if (viewport.width < 560) await menuLinksInReach(page);
                await addSafePal(page);
                await page
                    .locator("button", { hasText: "Change Wallet" })
                    .first()
                    .click();
                const wallets = await walletsInReach(page);
                assert.equal(await burger.getAttribute("aria-expanded"), "false");
                await page.mouse.click(5, viewport.height - 5);
                await wallets.first().waitFor({ state: "hidden" });

                // Each can be dismissed, and the toasts go back to their place.
                await error.locator(".delete").click();
                await error.waitFor({ state: "detached" });
                assert.deepEqual(await places(), settled, "it closed");
                if (shown > 0) {
                    assert.equal(await placeOfToasts(), toastPlace);
                    // It is above toasts without an error too.
                    if (inMenu) await burger.click();
                    await page
                        .locator("button", { hasText: "Change Wallet" })
                        .first()
                        .click();
                    await walletsInReach(page);
                    await page.keyboard.press("Escape");
                    await wallets.first().waitFor({ state: "hidden" });
                }
                for (let left = shown - 1; left >= 0; left--) {
                    await dismissToast.click();
                    await countToasts(left);
                }
            } finally {
                await context.close();
            }
        }
    );
}

// --- landmarks, names and contrast, by axe ----------------------------------

const AXE = readFileSync(
    createRequire(import.meta.url).resolve("axe-core"),
    "utf8"
);

/**
 * What axe finds. `label-content-name-mismatch` is off by default, but
 * Lighthouse runs it. An NFT's own HTML is its creator's, so frames stay out.
 */
async function axe(page) {
    await page.evaluate(AXE);
    const found = await page.evaluate(async () => {
        const { violations, passes } = await window.axe.run(document, {
            iframes: false,
            rules: { "label-content-name-mismatch": { enabled: true } },
        });
        const list = (results) =>
            results.flatMap(({ id, impact, nodes }) =>
                nodes.map((node) => ({
                    id,
                    impact: node.impact ?? impact,
                    target: node.target.join(" "),
                    html: node.html,
                }))
            );
        return { violations: list(violations), passes: list(passes) };
    });
    return {
        serious: found.violations
            .filter(({ impact }) => /serious|critical/.test(impact))
            .map(({ id, target }) => `${id}: ${target}`),
        rules: [...new Set(found.violations.map(({ id }) => id))],
        /** Elements with `text` in their tag that passed the contrast rule. */
        contrastPassed: (text) =>
            found.passes.filter(
                ({ id, html }) => id === "color-contrast" && html.includes(text)
            ).length,
    };
}

/** At both widths, because the menu and the grids differ. */
async function axeFindsNothingSerious(page, label) {
    for (const size of [DESKTOP, PHONE]) {
        await page.setViewportSize(size);
        const { serious } = await axe(page);
        assert.deepEqual(serious, [], `${label} at ${size.width}px`);
    }
}

const ALL_ROUTES = [...ROUTES, ["/vault/", "Vault"], ["/404.html", "Not found"]];

for (const [path, label] of ALL_ROUTES) {
    test(
        `${label} (${path}): axe finds nothing serious or critical`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path);
            try {
                await axeFindsNothingSerious(page, path);
            } finally {
                await context.close();
            }
        }
    );

    test(
        `${label} (${path}) has one main landmark, and a link that skips to it`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await open(path);
            try {
                assert.deepEqual(
                    await page.evaluate(() => ({
                        mains: [
                            ...document.querySelectorAll("main, [role=main]"),
                        ].map(({ id }) => id),
                        footerInside: Boolean(
                            document.querySelector("main footer")
                        ),
                        footers: document.querySelectorAll("footer").length,
                    })),
                    { mains: ["main"], footerInside: false, footers: 1 }
                );

                const skip = page.getByRole("link", {
                    name: "Skip to main content",
                });
                const top = async () => (await skip.boundingBox()).y;
                assert.ok((await top()) < 0, "the link shows without focus");
                await page.keyboard.press("Tab");
                assert.equal(
                    await skip.evaluate((n) => n === document.activeElement),
                    true,
                    "the link is not the first stop"
                );
                assert.ok((await top()) >= 0, "the focused link is hidden");
                assert.equal(await coveredBy(skip), null);

                await page.keyboard.press("Enter");
                // The 404 page has no header, so there the browser follows
                // the link by itself and may not move the focus.
                if (path !== "/404.html") {
                    assert.deepEqual(
                        await page.evaluate(() => {
                            const node = document.activeElement;
                            return {
                                inMain: Boolean(node.closest("#main")),
                                inHeader: Boolean(node.closest("header")),
                            };
                        }),
                        { inMain: true, inHeader: false },
                        "the link does not go to the content"
                    );
                }
                await page.keyboard.press("Tab");
                const next = await page.evaluate(() => {
                    const node = document.activeElement;
                    return {
                        isPage: node === document.body,
                        inHeader: Boolean(node.closest("header")),
                        isSkip: node.matches(".skip-link"),
                    };
                });
                if (path === "/404.html") {
                    assert.equal(
                        await page.evaluate(() =>
                            Boolean(document.activeElement.closest("#main"))
                        ),
                        true,
                        "the next stop is not in the content"
                    );
                }
                assert.deepEqual(
                    next,
                    { isPage: false, inHeader: false, isSkip: false },
                    "the next stop is not past the navigation"
                );
            } finally {
                await context.close();
            }
        }
    );
}

const OTHER = "0x90e839B02e0285bf3dC52FaeB96a967352e4f2f4";
const THIRD = "0xf10f35Cc6c326F5d7C79Ecab22c2297ebCc87A0b";

/** One of every kind of token, and a listing in every state. */
function fullChain() {
    const { text, image, marketplace } = appConfig.contractAddresses.v1;
    const { usdt, wvc } = appConfig.tokens;
    const unknownToken = ethers.utils.getAddress(`0x${"de".repeat(20)}`);
    const zero = ethers.constants.AddressZero;
    let block = Math.max(...Object.values(appConfig.firstBlocks.v1));
    const mint = (which, address, id, units) =>
        rawLog(
            which,
            address,
            "TransferSingle",
            [TEST_ACCOUNT, zero, TEST_ACCOUNT, id, units],
            ++block
        );
    const list = (id, units, token, index = 0) =>
        rawLog(
            "marketplace",
            marketplace,
            "TokenListed",
            [text, id, TEST_ACCOUNT, index, units, token, 5000000],
            ++block
        );
    const logs = [
        ...[1, 2, 3, 4, 5].map((id) => mint("text", text, id, 5)),
        mint("image", image, 1, 1),
        list(1, 2, wvc.address), // fulfillable
        list(2, 9, usdt.address), // more than the seller holds
        list(6, 1, wvc.address), // never minted, so the balance is unknown
        list(3, 1, unknownToken), // no price
    ];
    assert.ok(block < Number(BLOCK), "a log is past the head");

    const uris = {
        // One long line, so the item page has to scroll it.
        1: {
            name: "Plain",
            description: "d",
            text_uri: `data:text/plain,${"wide".repeat(100)}`,
        },
        2: { name: "Marked", text_uri: "data:text/markdown,hello" },
        3: { name: "Page", text_uri: "data:text/html,<p>hello</p>" },
        4: { description: "No name", text_uri: "data:text/plain,hi" },
        5: { name: "Odd", text_uri: "ftp://refused.example/a" },
        6: { name: "Listed", text_uri: "data:text/plain,hi" },
    };
    const picture = onChain({
        name: "Pic",
        image: `data:image/png;base64,${PIXEL.toString("base64")}`,
    });
    const balances = { [TEST_ACCOUNT]: 5, [OTHER]: 0, [THIRD]: 1 };
    const answers = {
        ...chainAnswers([
            { to: "text", fn: "lastTokenId", returns: [5] },
            { to: "image", fn: "lastTokenId", returns: [1] },
            { to: "text", fn: "authorOf", returns: [TEST_ACCOUNT] },
            { to: "image", fn: "authorOf", returns: [TEST_ACCOUNT] },
            {
                to: "text",
                fn: "textURI",
                returns: ["data:text/markdown,hello"],
            },
            { to: "text", fn: "balanceOf", returns: [1] },
            { to: "image", fn: "balanceOf", returns: [1] },
            ...Object.entries(uris).map(([id, metadata]) => ({
                to: "text",
                fn: "uri",
                args: [id],
                returns: [onChain(metadata)],
            })),
        ]),
        ...nftPageAnswers({ id: 2, uri: onChain(uris[2]), balances }),
        ...nftPageAnswers({ id: 3, uri: onChain(uris[3]), balances }),
        ...nftPageAnswers({
            uri: onChain(uris[1]),
            listings: [TEST_ACCOUNT, OTHER, THIRD].map((seller) => ({
                seller,
                paymentToken: "wvc",
                price: "7",
                amount: 2,
            })),
            balances,
        }),
        ...nftPageAnswers({
            nftType: "image",
            uri: picture,
            listings: [
                { seller: OTHER, paymentToken: "usdt", price: "1", amount: 1 },
            ],
            balances,
        }),
    };
    return { answers, logs };
}

/** `beforeCall` can hold back or fail a read of the chain. */
async function openFull(
    path,
    { wallet = false, beforeCall, beforeGoto } = {}
) {
    const { answers, logs } = fullChain();
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    if (wallet) {
        await installMockWallet(page, { chain: { answers, blockNumber: BLOCK } });
    }
    await routeOffline(page, origin, {
        rpc: {
            eth_blockNumber: BLOCK,
            eth_call: async (body) => {
                await beforeCall?.(body);
                return answerCall(answers, body);
            },
            eth_getLogs: (body) => answerLogs(logs, body),
        },
    });
    await beforeGoto?.(page);
    await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    if (wallet) await connectWallet(page);
    return { page, context };
}

const PROFILE = `/address/?address=${TEST_ACCOUNT}`;
// A preview that needs the sanitiser arrives after its card, and moves what is
// below it.
const settledCards = (n) => (page) =>
    waitUntil(
        async () =>
            (await page.locator(".card").count()) >= n &&
            (await page.locator(".card .react-loading-skeleton").count()) === 0 &&
            (await page.locator(".card").getByText("Loading content...").count()) ===
                0,
        { label: `${n} loaded cards` }
    );
const settledItem = (page) =>
    waitUntil(
        async () =>
            (await page.locator("main .react-loading-skeleton").count()) === 0,
        { label: "the item page to load" }
    );

for (const [path, ready, options] of [
    ["/", settledCards(6)],
    ["/marketplace/", (page) => page.locator(".has-text-danger").waitFor()],
    ["/activity/", (page) => page.getByText("[tx]").first().waitFor()],
    [PROFILE, settledCards(6)],
    ["/nft/?type=text&id=1", settledItem],
    ["/nft/?type=text&id=1", settledItem, { wallet: true }],
    ["/nft/?type=text&id=2", settledItem],
    ["/nft/?type=text&id=3", settledItem],
    ["/nft/?type=image&id=1", settledItem],
    ["/vault/", settledCards(6), { wallet: true }],
]) {
    test(
        `${path}${options ? " with a wallet" : ""}: axe finds nothing serious or critical in the loaded page`,
        { skip: !hasBuild },
        async () => {
            const { page, context } = await openFull(path, options);
            try {
                await ready(page);
                await axeFindsNothingSerious(page, path);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "axe finds nothing serious or critical while the page error is open",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openWithRoutes("/", (page) =>
            page.route("**rpc.vinuchain.org**", (route) => route.abort())
        );
        try {
            await page.locator(ERROR_BANNER).waitFor();
            await axeFindsNothingSerious(page, "the error");
        } finally {
            await context.close();
        }
    }
);

test(
    "the item page's tabs, headings and tags pass axe",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openFull("/nft/?type=text&id=1", {
            wallet: true,
        });
        try {
            await settledItem(page);
            await page.getByRole("heading", { name: "Other Listings" }).waitFor();
            for (const tab of ["Owners", "History"]) {
                await page.getByRole("tab", { name: tab }).click();
                assert.deepEqual(
                    await page
                        .getByRole("tab")
                        .evaluateAll((tabs) =>
                            tabs.map((node) => [
                                node.textContent,
                                node.getAttribute("aria-selected"),
                            ])
                        ),
                    [
                        ["Owners", String(tab === "Owners")],
                        ["History", String(tab === "History")],
                    ]
                );
                const { rules, contrastPassed } = await axe(page);
                for (const rule of [
                    "aria-required-children",
                    "aria-required-parent",
                    "listitem",
                    "list",
                    "heading-order",
                    "color-contrast",
                ]) {
                    assert.ok(!rules.includes(rule), `${rule} on ${tab}`);
                }
                // "plaintext" and "Unfulfillable". Not left undecided by axe.
                assert.equal(contrastPassed("tag is-info"), 1);
                assert.equal(contrastPassed("tag is-danger"), 1);
            }
            await page.goto(`${origin}/nft/?type=image&id=1`);
            await settledItem(page);
            assert.equal((await axe(page)).contrastPassed("tag is-success"), 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "axe finds nothing serious or critical in the mint form with a wallet",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openFull("/mint/", { wallet: true });
        try {
            await page.locator("select#content").selectOption("text/plain");
            await page.locator('input[name="title"]').fill("Title");
            await page.locator('input[name="description"]').fill("Text");
            await page.locator("textarea.textarea").fill("Hello");
            const mint = page.getByRole("button", { name: "Mint", exact: true });
            await waitUntil(() => mint.isEnabled(), { label: "a valid form" });
            await axeFindsNothingSerious(page, "the mint form");
            // Axe skips a disabled button, so this one has to be judged.
            assert.equal((await axe(page)).contrastPassed("button is-primary"), 1);

            await page.locator('input[name="editionSize"]').fill("0");
            await page.locator(".help.is-danger").waitFor();
            await axeFindsNothingSerious(page, "the mint form with an error");
            assert.equal((await axe(page)).contrastPassed("help is-danger"), 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "axe finds nothing serious or critical in the bridge with a route and a wallet",
    { skip: !hasBuild },
    async () => {
        const context = await browser.newContext({ viewport: DESKTOP });
        try {
            const page = await context.newPage();
            await installMockWallet(page);
            await routeOffline(page, origin);
            const end = (chainType, chainName, chainId, decimals, byte) => [
                { chainType, chainName, chainId },
                {
                    symbol: "USDT",
                    decimals,
                    address: ethers.utils.getAddress(`0x${byte.repeat(20)}`),
                },
            ];
            const [fromChain, fromToken] = end("VC", "VinuChain", 207, 6, "aa");
            const [toChain, toToken] = end("BNB", "BNB Chain", 56, 18, "55");
            const fee = { value: "0", isPercent: false };
            await page.route(`${origin}/api/**`, (route) => {
                const url = route.request().url();
                // Never answered, so the page keeps saying what it waits for.
                if (url.includes("create-tx")) return;
                const json = url.includes("token-pairs")
                    ? {
                          routes: buildVinuChainRoutes([
                              {
                                  tokenPairID: "1",
                                  symbol: "USDT",
                                  fromChain,
                                  fromToken,
                                  toChain,
                                  toToken,
                              },
                          ]),
                      }
                    : {
                          success: true,
                          data: {
                              minQuota: "1000000",
                              maxQuota: "1000000000",
                              networkFee: fee,
                              operationFee: fee,
                          },
                      };
                return route.fulfill({ json });
            });
            await page.goto(`${origin}/bridge/?direction=out`);
            await connectWallet(page);
            await page.locator(".bridge-metrics").waitFor();
            await page.locator("input").first().fill("5");
            await page
                .getByRole("button", { name: /Bridge with WanBridge/i })
                .click();
            await page.getByText("Preparing WanBridge transaction").waitFor();
            await axeFindsNothingSerious(page, "the bridge");
            const { contrastPassed } = await axe(page);
            assert.equal(contrastPassed("notification is-success"), 1);
            assert.equal(contrastPassed("notification is-info"), 1);
        } finally {
            await context.close();
        }
    }
);

test(
    "the item page's long text is reached by Tab and scrolled by arrow keys",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openFull("/nft/?type=text&id=1");
        try {
            await settledItem(page);
            const text = page.getByRole("region", {
                name: "Text content of this NFT",
            });
            const focused = () =>
                text.evaluate((node) => node === document.activeElement);
            assert.equal(await text.evaluate((node) => node.scrollLeft), 0);
            for (let i = 0; i < 30 && !(await focused()); i++) {
                await page.keyboard.press("Tab");
            }
            assert.equal(await focused(), true, "Tab never reached the text");
            assert.equal(
                await text.evaluate((node) => {
                    const { outlineStyle, outlineWidth } =
                        getComputedStyle(node);
                    return `${outlineStyle} ${outlineWidth}`;
                }),
                "solid 2px"
            );
            await page.keyboard.press("ArrowRight");
            await waitUntil(
                () => text.evaluate((node) => node.scrollLeft > 0),
                { label: "the text to scroll sideways" }
            );
        } finally {
            await context.close();
        }
    }
);

for (const [path, wallet] of [
    ["/", false],
    ["/vault/", true],
]) {
    test(
        `${path} skips no heading level while it loads more`,
        { skip: !hasBuild },
        async () => {
            const answers = chainAnswers([
                { to: "text", fn: "lastTokenId", returns: [60] },
                { to: "image", fn: "lastTokenId", returns: [0] },
                { to: "text", fn: "authorOf", returns: [TEST_ACCOUNT] },
                { to: "text", fn: "uri", returns: [onChain({ name: "One" })] },
                { to: "text", fn: "balanceOf", returns: [1] },
            ]);
            const context = await browser.newContext({ viewport: DESKTOP });
            try {
                const page = await context.newPage();
                await installMockWallet(page, { chain: { answers } });
                await routeOffline(page, origin, {
                    rpc: { eth_call: (body) => answerCall(answers, body) },
                });
                await page.goto(`${origin}${path}`);
                if (wallet) await connectWallet(page);
                await page.locator(".card").nth(19).waitFor();
                await page.getByText("Loading...", { exact: true }).waitFor();
                const { rules } = await axe(page);
                assert.ok(!rules.includes("heading-order"), rules.join());
            } finally {
                await context.close();
            }
        }
    );
}

// --- cards are links ---------------------------------------------------------

test(
    "each home card is one crawlable link, with the preview outside it",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openFull("/");
        try {
            await settledCards(6)(page);
            const cards = await page.locator(".card").evaluateAll((nodes) =>
                nodes.map((card) => {
                    const links = [...card.querySelectorAll("a")];
                    return {
                        hrefs: links.map((a) => a.getAttribute("href")),
                        name: links[0]?.getAttribute("aria-label"),
                        title: card.querySelector(".title")?.textContent,
                        controls: card.querySelectorAll("[role], [tabindex]")
                            .length,
                        framesInLinks: card.querySelectorAll("a iframe").length,
                        frame: card.querySelector("iframe")?.title ?? null,
                    };
                })
            );
            const card = (type, id, title, frame) => ({
                hrefs: [`/nft/?type=${type}&id=${id}`],
                name: `View ${title}`,
                title,
                controls: 0,
                framesInLinks: 0,
                frame: frame ? `Preview of ${title}` : null,
            });
            assert.deepEqual(
                cards.sort((a, b) => a.hrefs[0].localeCompare(b.hrefs[0])),
                [
                    card("image", 1, "Pic"),
                    card("text", 1, "Plain"),
                    card("text", 2, "Marked", true),
                    card("text", 3, "Page", true),
                    card("text", 4, "text NFT #4"),
                    card("text", 5, "Odd"),
                ]
            );
            assert.equal(await page.locator('[role="link"]').count(), 0);
        } finally {
            await context.close();
        }
    }
);

test(
    "a card opens in the app by a click or Enter, and in a new tab by Ctrl or Cmd",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openFull("/");
        try {
            await settledCards(6)(page);
            const at = new RegExp(`/nft/?\\?type=text&id=3$`);
            const link = page.getByRole("link", { name: "View Page" });
            const preview = page.locator('iframe[title="Preview of Page"]');
            await page.evaluate(() => (window.__sameDocument = true));
            const back = async () => {
                await page.waitForURL(at);
                assert.equal(
                    await page.evaluate(() => window.__sameDocument),
                    true,
                    "the page was loaded again"
                );
                await page.goBack();
                await settledCards(6)(page);
            };

            const clickPreview = async (modifiers) => {
                await preview.scrollIntoViewIfNeeded();
                const { x, y } = await preview.boundingBox();
                for (const key of modifiers) await page.keyboard.down(key);
                await page.mouse.click(x + 20, y + 20);
                for (const key of modifiers) await page.keyboard.up(key);
            };
            const opened = context.waitForEvent("page", { timeout: 5000 });
            await clickPreview(["ControlOrMeta"]);
            const tab = await opened;
            await tab.waitForURL(at);
            await tab.close();
            assert.equal(new URL(page.url()).pathname, "/");

            await clickPreview([]);
            await back();

            await link.focus();
            await page.keyboard.press("Shift+Tab");
            await page.keyboard.press("Tab");
            assert.equal(
                await link.evaluate((node) => {
                    const ring = getComputedStyle(node, "::after");
                    const card = node.closest(".card").getBoundingClientRect();
                    return (
                        node === document.activeElement &&
                        ring.outlineStyle === "solid" &&
                        parseFloat(ring.outlineWidth) >= 2 &&
                        Math.abs(parseFloat(ring.width) - card.width) < 2 &&
                        Math.abs(parseFloat(ring.height) - card.height) < 2
                    );
                }),
                true,
                "the focus is not visible around the card"
            );
            await page.keyboard.press("Enter");
            await back();
        } finally {
            await context.close();
        }
    }
);

/** Resolves once every card shows `what`, a part of the card that arrived. */
const everyCardShows = (what) => (page) =>
    waitUntil(
        async () => {
            const cards = await page.locator(".card").count();
            return (
                cards >= 6 &&
                (await page.locator(".card").filter({ has: page.locator(what) }).count()) === cards
            );
        },
        { label: `${what} in every card`, timeout: 60000 }
    );
const NO_BARS = ":not(:has(.react-loading-skeleton))";
for (const [state, reads, outcome, ready] of [
    ["before anything arrives", ["uri", "authorOf"], "waits", ".nft-card__author"],
    ["before its metadata arrives", ["uri"], "waits", `.nft-card__author${NO_BARS}`],
    ["before its creator arrives", ["authorOf"], "waits", `.nft-card__title${NO_BARS}`],
    ["when its metadata cannot be read", ["uri"], "fails", `.nft-card__author${NO_BARS}`],
    ["when its creator cannot be read", ["authorOf"], "fails", ".nft-media-unavailable"],
]) {
    test(
        `a card with loading bars opens wherever it is clicked, ${state}`,
        { skip: !hasBuild },
        async () => {
            let release;
            const held = new Promise((resolve) => (release = resolve));
            const selectors = reads.map((fn) => ifaces.text.getSighash(fn));
            const { page, context } = await openFull("/", {
                beforeCall: async ({ params: [{ data }] }) => {
                    if (!selectors.includes(data.slice(0, 10))) return;
                    if (outcome === "fails") throw new Error("busy");
                    await held;
                },
            });
            try {
                await everyCardShows(ready)(page);
                if (outcome === "fails") {
                    await page.locator(ERROR_BANNER).waitFor({ timeout: 60000 });
                }
                // The title's own bar is inside the link.
                const bars = ".react-loading-skeleton:not(.nft-card__title *)";
                const found = await page.locator(".card").evaluateAll(
                    (cards, bars) =>
                        cards.map((card) => {
                            card.scrollIntoView({ block: "center" });
                            const nodes = [...card.querySelectorAll(bars)];
                            const title = card.querySelector(".nft-card__title");
                            const covered = nodes.filter((node) => {
                                const box = node.getBoundingClientRect();
                                return (
                                    document.elementFromPoint(
                                        box.x + box.width / 2,
                                        box.y + box.height / 2
                                    ) !== title
                                );
                            });
                            return [nodes.length > 0, covered.length];
                        }),
                    bars
                );
                assert.deepEqual(
                    found,
                    found.map(() => [true, 0]),
                    "for each card: has bars, and how many cover its link"
                );

                const bar = page.locator(".card").first().locator(bars).first();
                await bar.evaluate((node) =>
                    node.scrollIntoView({ block: "center" })
                );
                const { x, y, height } = await bar.boundingBox();
                await page.mouse.click(x + 20, y + height / 2);
                await page.waitForURL(/\/nft\/?\?type=/);
            } finally {
                release();
                await context.close();
            }
        }
    );
}

test(
    "a link in the app leaves modified and handled clicks alone",
    { skip: !hasBuild },
    async () => {
        const { page, context } = await openFull("/");
        try {
            await settledCards(6)(page);
            // React listens below the window, so its answer is known there. The
            // browser itself must not follow these clicks in this test.
            const click = (init, isHandled) =>
                page.getByRole("link", { name: "View Page" }).evaluate(
                    (link, [init, isHandled]) => {
                        let prevented;
                        const stop = (e) => e.preventDefault();
                        const look = (e) => {
                            prevented = e.defaultPrevented;
                            e.preventDefault();
                        };
                        if (isHandled) {
                            link.addEventListener("click", stop, { once: true });
                        }
                        window.addEventListener("click", look, { once: true });
                        link.dispatchEvent(
                            new MouseEvent("click", {
                                bubbles: true,
                                cancelable: true,
                                ...init,
                            })
                        );
                        return prevented;
                    },
                    [init, isHandled]
                );
            for (const init of [
                { shiftKey: true },
                { altKey: true },
                { ctrlKey: true },
                { metaKey: true },
                { button: 1 },
            ]) {
                assert.equal(await click(init), false, JSON.stringify(init));
            }
            assert.equal(await click({}, true), true);
            // Long enough for a route change, which the last click shows.
            await page.waitForTimeout(500);
            assert.equal(new URL(page.url()).pathname, "/");

            assert.equal(await click({}), true);
            await page.waitForURL(/\/nft\/?\?type=text&id=3$/);
        } finally {
            await context.close();
        }
    }
);

const CREATOR_RULE = { scope: "address", key: TEST_ACCOUNT };
const HIDDEN = "text NFT #17";
const SHOWN = "Fixture title";
for (const [rule, entry, before, after] of [
    ["a hidden token", { scope: "token", key: "text/17" }, HIDDEN, HIDDEN],
    ["a hidden creator", CREATOR_RULE, SHOWN, HIDDEN],
    ["a creator with a warning", { ...CREATOR_RULE, action: "warn" }, SHOWN, SHOWN],
    ["no rule", null, SHOWN, SHOWN],
]) {
    test(
        `a card's title and link name agree for ${rule}`,
        { skip: !hasBuild },
        async () => {
            const entries = entry
                ? [{ action: "hide", category: "c", reason: "r", ...entry }]
                : [];
            const answers = chainAnswers([
                { to: "text", fn: "lastTokenId", returns: [17] },
                { to: "image", fn: "lastTokenId", returns: [0] },
                { to: "text", fn: "authorOf", returns: [TEST_ACCOUNT] },
                // The other 16 cards are not hidden, so they have no media.
                { to: "text", fn: "uri", returns: [onChain({ name: "Other" })] },
                {
                    to: "text",
                    fn: "uri",
                    args: [17],
                    returns: [
                        onChain({ name: SHOWN, text_uri: `ipfs://${HERO_CID}` }),
                    ],
                },
            ]);
            const authorOf = selectorOf("authorOf(uint256)");
            let release;
            const held = new Promise((resolve) => (release = resolve));
            const context = await browser.newContext({ viewport: DESKTOP });
            try {
                const page = await context.newPage();
                const media = [];
                page.on("request", (request) => {
                    if (request.url().includes(HERO_CID)) {
                        media.push(request.url());
                    }
                });
                await routeOffline(page, origin, {
                    rpc: {
                        eth_call: async (body) => {
                            if (body.params[0].data.startsWith(authorOf)) {
                                await held;
                            }
                            return answerCall(answers, body);
                        },
                    },
                });
                // The shipped list is empty and built in. Put the rule in the
                // script that carries it.
                let swapped = 0;
                await page.route(`${origin}/**/*.js`, async (route) => {
                    const response = await route.fetch();
                    const body = (await response.text()).replace(
                        /(=\{\w+:)\[\](\};const \w+="https:\/\/github\.com\/VinuChain\/VinuNFT-Frontend\/issues\/new\?template=content-report)/,
                        (_, start, end) => {
                            swapped++;
                            return start + JSON.stringify(entries) + end;
                        }
                    );
                    await route.fulfill({ response, body });
                });
                await page.goto(`${origin}/`);
                const card = page.locator(".card", {
                    has: page.locator('a[href="/nft/?type=text&id=17"]'),
                });
                const reads = async () => ({
                    title: await card.locator(".title").textContent(),
                    name: await card.locator("a").getAttribute("aria-label"),
                });
                const shows = async (title) => {
                    await waitForTextMatch(
                        card.locator(".title"),
                        new RegExp(`^${title}$`)
                    );
                    assert.deepEqual(await reads(), {
                        title,
                        name: `View ${title}`,
                    });
                };

                // The metadata has landed in both cases: a card without it
                // has no type tag.
                await card.locator(".tag").waitFor();
                await shows(before);
                assert.equal(swapped, 1, "the built-in list was not found");
                assert.deepEqual(media, [], "media read before the creator");

                release();
                await waitForTextMatch(
                    card.locator(".nft-card__author"),
                    /by\s/
                );
                await shows(after);
                if (after === HIDDEN) {
                    await page.waitForTimeout(500);
                    assert.deepEqual(media, [], "a hidden card read its media");
                    assert.ok(
                        !(await card.innerHTML()).includes(SHOWN),
                        "the hidden name is still in the card"
                    );
                } else {
                    await waitUntil(() => media.length > 0, {
                        label: "the media, once the creator is known",
                    });
                }
            } finally {
                release();
                await context.close();
            }
        }
    );
}

// --- the profile's failure, and the marketplace's filters --------------------

test(
    "a profile that could not load says why, and Retry loads it",
    { skip: !hasBuild },
    async () => {
        const { answers, logs } = fullChain();
        let failing = true;
        let release;
        const held = new Promise((resolve) => (release = resolve));
        const context = await browser.newContext({ viewport: DESKTOP });
        try {
            const page = await context.newPage();
            await routeOffline(page, origin, {
                rpc: {
                    eth_blockNumber: BLOCK,
                    eth_call: (body) => answerCall(answers, body),
                    eth_getLogs: async (body) => {
                        await held;
                        return answerLogs(logs, body);
                    },
                },
            });
            await page.route("**rpc.vinuchain.org**", (route) =>
                failing ? route.abort() : route.fallback()
            );
            await page.goto(`${origin}${PROFILE}`);
            const loading = page.getByText("Loading indexed address profile");
            await loading.waitFor();
            const error = page.locator("main .notification.is-danger");
            await error.waitFor({ timeout: 60000 });
            const message = await error.locator("p").innerText();
            assert.match(
                message,
                /^VinuChain's public RPC is busy, so the index could not load\./
            );
            assert.doesNotMatch(message, /requestBody|https?:|[{}]/);
            assert.equal(await page.getByText("None in the index.").count(), 0);
            await axeFindsNothingSerious(page, "the failed profile");

            const retry = page.getByRole("button", { name: "Retry" });
            await retry.focus();
            assert.deepEqual(
                await retry.evaluate((node) => {
                    const { outlineStyle, outlineWidth, outlineColor } =
                        getComputedStyle(node);
                    return [outlineStyle, outlineWidth, outlineColor];
                }),
                ["solid", "2px", "rgb(255, 255, 255)"],
                "the focus is hard to see on the red"
            );

            failing = false;
            await retry.press("Enter");
            await loading.waitFor();
            assert.equal(await error.count(), 0);
            assert.equal(await page.getByText("None in the index.").count(), 0);
            assert.equal(
                await page.evaluate(() =>
                    document.activeElement.getAttribute("aria-label")
                ),
                "Address profile",
                "the focus went back to the top of the page"
            );
            release();
            await settledCards(6)(page);
        } finally {
            release();
            await context.close();
        }
    }
);

for (const [label, viewport] of [
    ["a phone", PHONE],
    ["a desktop", DESKTOP],
]) {
    for (const fails of [false, true]) {
        test(
            `the marketplace filters stay in place when the data ${fails ? "fails" : "arrives"} on ${label}`,
            { skip: !hasBuild },
            async () => {
                const { answers, logs } = fullChain();
                let release;
                const held = new Promise((resolve) => (release = resolve));
                const context = await browser.newContext({ viewport });
                try {
                    const page = await context.newPage();
                    await routeOffline(page, origin, {
                        rpc: {
                            eth_blockNumber: BLOCK,
                            eth_call: (body) => answerCall(answers, body),
                            eth_getLogs: async (body) => {
                                await held;
                                if (fails) throw new Error("the node is down");
                                return answerLogs(logs, body);
                            },
                        },
                    });
                    await page.goto(`${origin}/marketplace/`);
                    await waitForHydration(page);
                    await page.evaluate(() => document.fonts.ready);
                    await page.getByText("Loading listings...").waitFor();
                    const places = () =>
                        page
                            .locator(
                                ".marketplace-filters, .marketplace-filters .field"
                            )
                            .evaluateAll((nodes) =>
                                nodes.map((node) => {
                                    const { x, y, width, height } =
                                        node.getBoundingClientRect();
                                    return [x, y + scrollY, width, height];
                                })
                            );
                    const before = await places();
                    assert.ok(before.length > 1);
                    release();
                    await page
                        .locator(
                            fails
                                ? "main .notification.is-danger"
                                : ".marketplace-listings__count"
                        )
                        .waitFor({ timeout: 60000 });
                    assert.deepEqual(await places(), before);
                } finally {
                    release();
                    await context.close();
                }
            }
        );
    }
}

// --- card previews while the sanitiser is loading, or has failed ------------

/** The home page with the sanitiser's scripts held or failed. */
async function openGatedCards(mode) {
    const gate = {
        mode,
        held: [],
        release(mode = "pass") {
            gate.mode = mode;
            for (const go of gate.held.splice(0)) go();
        },
    };
    const opened = await openFull("/", {
        beforeGoto: (page) =>
            page.route(
                (url) =>
                    url.origin === origin &&
                    url.pathname.endsWith(".js") &&
                    // Only the sanitiser's scripts hold this.
                    readFileSync(`public${url.pathname}`, "utf8").includes(
                        "clobberPrefix"
                    ),
                async (route) => {
                    if (gate.mode === "hold") {
                        await new Promise((go) => gate.held.push(go));
                    }
                    if (gate.mode === "fail") return route.abort();
                    return route.fallback();
                }
            ),
    });
    const card = (name) =>
        opened.page
            .locator(".card")
            .filter({ has: opened.page.getByRole("link", { name }) });
    return { ...opened, gate, card };
}

const clickAt = async (page, locator) => {
    await locator.scrollIntoViewIfNeeded();
    const { x, y, width, height } = await locator.boundingBox();
    await page.mouse.click(x + width / 2, y + height / 2);
};

for (const name of ["Marked", "Page"]) {
    test(
        `the ${name} card opens its token while its preview is loading`,
        { skip: !hasBuild },
        async () => {
            const { page, context, gate, card } = await openGatedCards("hold");
            try {
                const loading = card(`View ${name}`).getByText(
                    "Loading content..."
                );
                await loading.waitFor();
                assert.equal(await card(`View ${name}`).locator("iframe").count(), 0);
                await clickAt(page, loading);
                await page.waitForURL(/\/nft\/?\?type=text&id=\d/);
            } finally {
                gate.release();
                await context.close();
            }
        }
    );

    for (const how of ["click", "keyboard"]) {
        test(
            `the ${name} card's failed preview is retried by ${how}, without leaving the page`,
            { skip: !hasBuild },
            async () => {
                const { page, context, gate, card } =
                    await openGatedCards("fail");
                try {
                    const own = card(`View ${name}`);
                    const retry = own.getByRole("button", {
                        name: `Try again: Preview of ${name}`,
                    });
                    await retry.waitFor();
                    gate.mode = "pass";
                    if (how === "click") {
                        await clickAt(page, retry);
                    } else {
                        // The button comes just before the card's link.
                        await own.getByRole("link").focus();
                        await page.keyboard.press("Shift+Tab");
                        assert.equal(
                            await retry.evaluate(
                                (node) => node === document.activeElement
                            ),
                            true
                        );
                        await page.keyboard.press("Enter");
                    }
                    await own.locator("iframe").waitFor();
                    assert.equal(new URL(page.url()).pathname, "/");
                } finally {
                    await context.close();
                }
            }
        );
    }

    test(
        `the ${name} card opens its token when its preview has failed`,
        { skip: !hasBuild },
        async () => {
            const { page, context, card } = await openGatedCards("fail");
            try {
                const text = card(`View ${name}`).getByText(
                    "This content couldn't be loaded."
                );
                await text.waitFor();
                await clickAt(page, text);
                await page.waitForURL(/\/nft\/?\?type=text&id=\d/);
            } finally {
                await context.close();
            }
        }
    );
}

test(
    "a card preview that fails again after its retry says so, and only it",
    { skip: !hasBuild },
    async () => {
        const {
            page: opened,
            context,
            gate,
            card,
        } = await openGatedCards("fail");
        try {
            const marked = card("View Marked");
            const other = card("View Page");
            const retry = marked.getByRole("button", { name: /^Try again/ });
            await retry.waitFor();
            await other.getByRole("button", { name: /^Try again/ }).waitFor();
            // Every alert the card shows while the retry is out.
            await marked.evaluate((node) => {
                window.alerts = 0;
                new MutationObserver(() => {
                    if (node.querySelector('[role="alert"]')) window.alerts += 1;
                }).observe(node, {
                    attributes: true,
                    childList: true,
                    subtree: true,
                });
            });
            gate.mode = "hold";
            await retry.click();
            await waitUntil(() => gate.held.length > 0, {
                label: "the second request",
            });
            await marked.getByText("Loading content...").waitFor();
            assert.equal(await opened.evaluate(() => window.alerts), 0);
            gate.release("fail");
            await marked
                .getByRole("alert")
                .filter({ hasText: "This content couldn't be loaded." })
                .waitFor();
            assert.equal(await other.getByRole("alert").count(), 0);
        } finally {
            gate.release();
            await context.close();
        }
    }
);

test(
    "one retry brings back every failed card preview, and none of them alerts",
    { skip: !hasBuild },
    async () => {
        const { context, gate, card } = await openGatedCards("fail");
        try {
            const marked = card("View Marked");
            const other = card("View Page");
            const retry = marked.getByRole("button", { name: /^Try again/ });
            await retry.waitFor();
            await other.getByRole("button", { name: /^Try again/ }).waitFor();
            assert.equal(await marked.getByRole("alert").count(), 0);
            assert.equal(await other.getByRole("alert").count(), 0);
            gate.mode = "pass";
            await retry.click();
            await marked.locator("iframe").waitFor();
            await other.locator("iframe").waitFor();
        } finally {
            await context.close();
        }
    }
);
