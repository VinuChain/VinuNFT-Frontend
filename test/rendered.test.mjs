import assert from "node:assert/strict";
import test from "node:test";
import {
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
    appConfig,
    chainAnswers,
    connectWallet,
    installMockWallet,
    nftPageAnswers,
} from "./helpers/browserHarness.mjs";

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
    await routeOffline(page, origin);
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
                .locator("text=Connect to your MetaMask Wallet")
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
                const cards = page.locator(".card[role=link]");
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
                        card: node.getAttribute("aria-label").slice(0, 40),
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
            wallet: true,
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

/**
 * Open a page that has finished loading, except for one chain read that the
 * test fails when it calls `fail`. The message is as long as real ones get.
 */
async function openWithFailingRead(path, viewport, { wallet = false } = {}) {
    const message = `the node refused this read ${"0x8974168eC4c9".repeat(60)}`;
    const nftType = new URL(path, origin).searchParams.get("type") ?? "text";
    const uri = onChain({ name: "A token", description: "Words" });
    const answers = {
        ...nftPageAnswers({ nftType, id: 1, uri }),
        ...nftPageAnswers({ nftType, id: 2, uri }),
    };
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    if (wallet) await installMockWallet(page);
    await routeOffline(page, origin, {
        rpc: {
            eth_call: (body) => answerCall(answers, body),
            eth_blockNumber: EARLY_BLOCK,
        },
    });
    let refusing = true;
    let fail;
    const held = new Promise((resolve) => (fail = resolve));
    // A read whose refusal opens the error and changes nothing else. The
    // answers are never sent: the table only says which calls to refuse.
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
                    error: { code: -32000, message },
                }),
            })
            .catch(() => {});
    });
    await page.goto(`${origin}${path}`);
    await waitForHydration(page);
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

/**
 * What lies on top of a node, or null for itself. It looks at the middle, or
 * at the given share of the way down.
 */
const coveredBy = (locator, down = 0.5) =>
    locator.evaluate((node, down) => {
        const { left, top, width, height } = node.getBoundingClientRect();
        const hit = document.elementFromPoint(
            left + width / 2,
            top + height * down
        );
        return node.contains(hit)
            ? null
            : hit?.outerHTML.slice(0, 160) ?? "off screen";
    }, down);

/** Positions to a hundredth of a pixel: Firefox's differ by less when scrolled. */
const steady = (value) =>
    JSON.parse(JSON.stringify(value), (_, v) =>
        typeof v === "number" ? Math.round(v * 100) / 100 : v
    );

/** The wallets in the open picker, once nothing lies on any of them. */
async function walletsInReach(page) {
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

        test(
            `an error on ${path} can be read on ${label}`,
            { skip: !hasBuild },
            async () => {
                const { page, context, fail, banner } =
                    await openWithFailingRead(path, viewport);
                try {
                    fail();
                    await banner.waitFor({ timeout: CONDITION_TIMEOUT });
                    const seen = await page.evaluate(`(() => {
                        ${CONTRAST_HELPERS}
                        const banner = document.querySelector("${ERROR_BANNER}");
                        const body = banner.querySelector(".message-body");
                        const close = banner.querySelector(".delete");
                        const box = (n) => {
                            const { top, bottom, left, right, width, height } = n.getBoundingClientRect();
                            return { top, bottom, left, right, width, height };
                        };
                        const contrast = (n) => ratio(parse(getComputedStyle(n).color), backdrop(n));
                        // The close button is a see-through disc on the header.
                        const [r, g, b, a = 1] = parse(getComputedStyle(close).backgroundColor);
                        const under = backdrop(close.parentElement);
                        const disc = [r, g, b].map((v, i) => v * a + under[i] * (1 - a));
                        return {
                            banner: box(banner),
                            close: box(close),
                            title: contrast(banner.querySelector(".message-header p")),
                            message: contrast(body),
                            cross: ratio(parse(getComputedStyle(close, "::before").backgroundColor), disc),
                            scrolls: body.scrollHeight > body.clientHeight,
                            sideways: document.documentElement.scrollWidth > innerWidth,
                        };
                    })()`);
                    const said = JSON.stringify(seen);
                    assert.ok(seen.title >= 4.5, `title contrast: ${said}`);
                    assert.ok(seen.message >= 4.5, `message contrast: ${said}`);
                    assert.ok(seen.cross >= 3, `close icon contrast: ${said}`);
                    assert.ok(
                        seen.banner.height <= viewport.height * 0.4 + 1,
                        said
                    );
                    assert.ok(seen.banner.top >= 0, said);
                    assert.ok(seen.banner.bottom <= viewport.height, said);
                    assert.ok(seen.banner.left >= 0, said);
                    assert.ok(seen.banner.right <= viewport.width, said);
                    assert.equal(seen.sideways, false, said);
                    assert.ok(
                        seen.close.width >= 24 && seen.close.height >= 24,
                        said
                    );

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
                } finally {
                    fail();
                    await context.close();
                }
            }
        );
    }

    test(
        `an open error leaves the menu and the wallet picker usable on ${label}`,
        { skip: !hasBuild },
        async () => {
            const { page, context, fail, banner } = await openWithFailingRead(
                "/",
                viewport,
                { wallet: true }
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

                await connect.click();
                const wallets = await walletsInReach(page);
                // Closed by a click beside it, over the error. The error is
                // still there, and can be closed too.
                await page.mouse.click(20, viewport.height - 20);
                await wallets.first().waitFor({ state: "hidden" });
                if (inMenu) await burger.click();
                const close = banner.locator(".delete");
                assert.equal(await coveredBy(close), null);
                await close.click();
                await banner.waitFor({ state: "detached" });
                // The picker goes back to the library's own layer.
                assert.equal(
                    await page
                        .locator(".web3modal-modal-lightbox")
                        .evaluate((node) => getComputedStyle(node).zIndex),
                    "2"
                );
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
            assert.equal(await roomBelow(page), 800 * 0.4 + 24);
            await banner.locator(".delete").click();
            await banner.waitFor({ state: "detached" });
            assert.equal(await roomBelow(page), 800 * 0.4 + 24);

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
        await page.emulateMedia({ media: "print" });
        assert.deepEqual(
            await banner.evaluate((node) => {
                const body = node.querySelector(".message-body");
                return {
                    position: getComputedStyle(node).position,
                    cut: body.scrollHeight - body.clientHeight,
                };
            }),
            { position: "static", cut: 0 }
        );
        assert.equal(await roomBelow(page), 0);
    } finally {
        fail();
        await context.close();
    }
});

test(
    "a link reached by keyboard is never under an open error",
    { skip: !hasBuild },
    async () => {
        const { page, context, fail, banner } = await openWithFailingRead(
            "/",
            PHONE
        );
        try {
            fail();
            await banner.waitFor({ timeout: CONDITION_TIMEOUT });
            const { y } = await banner.boundingBox();
            const reached = [];
            for (let i = 0; i < 60; i++) {
                await page.keyboard.press("Tab");
                const link = await page.evaluate(() => {
                    const node = document.activeElement;
                    // Past the last link some browsers leave the focus there.
                    const moved = node !== window.__reached;
                    window.__reached = node;
                    return moved && node.closest(".vinunft-footer")
                        ? {
                              href: node.href,
                              bottom: node.getBoundingClientRect().bottom,
                          }
                        : null;
                });
                if (link) reached.push(link);
                else if (reached.length > 0) break;
            }
            // Firefox leaves a link where it is when any of it is in view, so
            // the room for scrolling has to include the tallest one.
            const lowest = await page.evaluate(
                () =>
                    innerHeight -
                    parseFloat(
                        getComputedStyle(document.documentElement)
                            .scrollPaddingBottom
                    ) +
                    Math.max(
                        ...[
                            ...document.querySelectorAll(".vinunft-footer a"),
                        ].map((node) => node.getBoundingClientRect().height)
                    )
            );
            assert.ok(lowest <= y, `a link can end at ${lowest}, under ${y}`);
            const links = await page.locator(".vinunft-footer a").count();
            assert.equal(reached.length, links, JSON.stringify(reached));
            assert.deepEqual(
                reached.filter(({ bottom }) => bottom > y),
                [],
                `the error starts at ${y}`
            );
        } finally {
            fail();
            await context.close();
        }
    }
);

// The header lies over the top of the window. It is 80px high, 181px with the
// alert for a wallet on another network, and taller with the menu left open.
for (const { how, network, menu, ...viewport } of [
    { how: "in a short window", width: 568, height: 320 },
    { how: "at 400% zoom", width: 320, height: 256 },
    { how: "with the alert", width: 1280, height: 650, network: "0x1" },
    { how: "with the menu open", width: 414, height: 896, menu: true },
]) {
    test(
        `a field reached by keyboard is clear of an open error and the header ${how}`,
        { skip: !hasBuild },
        async () => {
            const context = await browser.newContext();
            const page = await context.newPage();
            try {
                await installMockWallet(page, {
                    chainId: network,
                    reject: ["eth_sendTransaction"],
                });
                await routeOffline(page, origin);
                await page.goto(`${origin}/mint/`);
                await connectWallet(page);
                if (network) {
                    await page
                        .locator(".vinunft-header__network-alert")
                        .waitFor();
                }
                await page.setViewportSize(viewport);
                await page.locator("select#content").selectOption("text/plain");
                await page.locator('input[name="title"]').fill("Declined");
                await page
                    .locator('input[name="description"]')
                    .fill("No dialog");
                await page.locator("textarea.textarea").fill("Hello");
                await page.locator("button", { hasText: /^Mint$/ }).click();
                await page
                    .locator(ERROR_BANNER)
                    .waitFor({ timeout: CONDITION_TIMEOUT });

                await page.evaluate(() => scrollTo(0, 0));
                if (menu) await page.locator(".vinunft-header__burger").click();
                await page.locator(".vinunft-header__home").focus();
                const reached = [];
                const inHeader = [];
                for (let i = 0; i < 60; i++) {
                    await page.keyboard.press("Tab");
                    // WebKit scrolls to a text field a moment later.
                    const field = await page.evaluate(async () => {
                        for (let still = 0, last = null; still < 5; ) {
                            await new Promise(requestAnimationFrame);
                            still = scrollY === last ? still + 1 : 0;
                            last = scrollY;
                        }
                        const node = document.activeElement;
                        if (node.closest(".vinunft-footer")) return null;
                        const { top, bottom } = node.getBoundingClientRect();
                        return {
                            what: node.name || node.id || node.textContent,
                            inPage: Boolean(node.closest(".columns")),
                            inHeader: Boolean(
                                node.closest(".vinunft-header-shell")
                            ),
                            scrolled: scrollY,
                            top,
                            bottom,
                            header: document
                                .querySelector(".vinunft-header-shell")
                                .getBoundingClientRect().bottom,
                        };
                    });
                    if (!field) break;
                    if (field.inPage) reached.push(field);
                    if (field.inHeader) inHeader.push(field);
                }
                // The page stays put behind the header and its menu.
                assert.ok(inHeader.length > 0);
                assert.deepEqual(
                    inHeader.filter((f) => f.scrolled !== 0),
                    []
                );
                // The text area can be taller than what the error leaves.
                const fields = reached.filter((f) => f.bottom - f.top <= 60);
                assert.ok(fields.length >= 5, JSON.stringify(reached));
                // This message is short. The tallest takes 40% and a gap.
                const lowest = viewport.height * 0.6 - 12;
                assert.deepEqual(
                    fields.filter(
                        (f) =>
                            f.top < Math.max(f.header, 0) || f.bottom > lowest
                    ),
                    []
                );
                if (!network) return;

                // Clicking into a field scrolls the alert away as well. Its
                // button is back at the top of the page, and by keyboard.
                const button = page.locator(
                    ".vinunft-header__network-alert button"
                );
                const title = page.locator('input[name="title"]');
                const inView = async () => {
                    await waitUntil(
                        async () => (await coveredBy(button)) === null,
                        { timeout: 5000, label: "the button to be in view" }
                    );
                    await button.click({ trial: true });
                };
                await page.locator('input[name="royaltyPercentage"]').click();
                await page.evaluate(() => scrollTo(0, 300));
                assert.equal(await coveredBy(button), "off screen");
                await page.evaluate(() => scrollTo(0, 0));
                await inView();
                await title.focus();
                await page.evaluate(() => scrollTo(0, 300));
                await page.keyboard.press("Shift+Tab");
                assert.ok(
                    await button.evaluate((n) => n === document.activeElement)
                );
                await inView();

                // Far down the page, the header comes back where it is.
                await page.locator('input[name="royaltyPercentage"]').click();
                const far = await page.evaluate(() => {
                    scrollTo(0, 400);
                    return scrollY;
                });
                assert.ok(far > 200, `only ${far}px down`);
                await button.focus();
                await inView();
                assert.equal(await page.evaluate(() => scrollY), far);
            } finally {
                await context.close();
            }
        }
    );
}

// On a phone toasts are as wide as the window, and three do not fit above the
// error. From 560px, such as a phone on its side, they fit beside it. A wallet
// on another network adds an alert to the header.
for (const { toasts = 1, network, ...viewport } of [
    PHONE,
    { ...PHONE, toasts: 3 },
    { width: 375, height: 553, toasts: 2, network: "0x1" },
    { width: 568, height: 320 },
    { width: 667, height: 375, toasts: 2 },
    { width: 1000, height: 800 },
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
                    chainId: network,
                    reject: ["eth_sendTransaction"],
                });
                await routeOffline(page, origin);
                await page.goto(`${origin}/mint/`);
                await connectWallet(page);
                if (network) {
                    await page
                        .locator(".vinunft-header__network-alert")
                        .waitFor();
                }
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
                const header = await page
                    .locator(".vinunft-header-shell")
                    .boundingBox();
                const { y } = await toast.boundingBox();
                assert.ok(
                    y >= header.y + header.height,
                    `the toasts reach the header: ${y}`
                );
                for (const part of [
                    error.locator(".delete"),
                    error.locator(".message-body"),
                    toast,
                    dismissToast,
                    ...((await burger.isVisible()) ? [burger] : []),
                ]) {
                    assert.equal(await coveredBy(part), null);
                }

                // Where not even one toast fits above the error, they stay put.
                const placeOfToasts = () =>
                    page
                        .locator(".Toastify__toast-container")
                        .evaluate((node) => getComputedStyle(node).bottom);
                if (viewport.width < 560) {
                    for (const height of network ? [256, 450] : [256]) {
                        await page.setViewportSize({ width: 320, height });
                        assert.equal(await placeOfToasts(), toastPlace);
                    }
                    await page.setViewportSize(viewport);
                    assert.notEqual(await placeOfToasts(), toastPlace);
                }

                // This message is short. The end of the page also clears the
                // tallest error there can be, 40% of the window and its gap.
                const last = await page.evaluate(() => {
                    scrollTo(0, document.documentElement.scrollHeight);
                    return document
                        .querySelector(".vinunft-footer__inner")
                        .getBoundingClientRect().bottom;
                });
                assert.ok(
                    last <= viewport.height * 0.6 - 12,
                    `the page ends at ${last}`
                );

                // With an error or without, more than one toast reaches the
                // buttons of a dialog on a phone.
                let shown = toasts;
                while (viewport.width < 560 && shown > 1) {
                    await dismissToast.click();
                    await countToasts(--shown);
                }
                // A toast above the error leaves a gap between the two, where a
                // visitor can scroll the button to press it. Playwright only
                // tries the edges of the window.
                if (viewport.width < 560) {
                    const above = await toast.boundingBox();
                    const below = await error.boundingBox();
                    const middle = (above.y + above.height + below.y) / 2;
                    await mint.evaluate((node, to) => {
                        const { top, height } = node.getBoundingClientRect();
                        scrollBy(0, top + height / 2 - to);
                    }, middle);
                    assert.equal(await coveredBy(mint), null);
                }
                await mint.click();
                await yes.waitFor();
                assert.ok(
                    // Near its top left: the toast may lie on the rest.
                    await error.evaluate((node) => {
                        const { left, top, width, height } =
                            node.getBoundingClientRect();
                        return Boolean(
                            document
                                .elementFromPoint(
                                    left + width * 0.1,
                                    top + height * 0.05
                                )
                                .closest(".modal")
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
                if (inMenu) await burger.click();
                if (viewport.width < 560) {
                    const links = page.locator(".vinunft-header__menu a");
                    assert.ok((await links.count()) > 0);
                    for (const link of await links.all()) {
                        assert.equal(await coveredBy(link), null);
                    }
                }
                await page
                    .locator("button", { hasText: "Change Wallet" })
                    .first()
                    .click();
                const wallets = await walletsInReach(page);
                await page.mouse.click(5, viewport.height - 5);
                await wallets.first().waitFor({ state: "hidden" });
                if (inMenu) await burger.click();

                // Each can be dismissed, and the toasts go back to their place.
                await error.locator(".delete").click();
                await error.waitFor({ state: "detached" });
                assert.deepEqual(await places(), settled, "it closed");
                assert.equal(await placeOfToasts(), toastPlace);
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
