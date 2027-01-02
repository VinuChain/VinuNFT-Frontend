const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const read = (relativePath) =>
    fs.readFileSync(path.join(root, relativePath), "utf8");

test("Pinata credentials stay out of the browser bundle", () => {
    const clientIpfs = read("src/common/ipfs.js");
    const uploadFunction = read("src/api/upload-ipfs.js");

    assert.equal(clientIpfs.includes("PinataSDK"), false);
    assert.equal(clientIpfs.includes("GATSBY_PINATA_API_JWT"), false);
    assert.equal(uploadFunction.includes("PINATA_API_JWT"), true);
    assert.equal(uploadFunction.includes("MAX_UPLOAD_BYTES"), true);
    assert.equal(uploadFunction.includes("export const config"), true);
    assert.equal(uploadFunction.includes("verifyMessage"), true);
    assert.equal(uploadFunction.includes("RATE_LIMIT_WINDOW_MS"), true);
    assert.equal(
        uploadFunction.includes("PINATA_ALLOWED_UPLOAD_ADDRESSES"),
        true
    );
    assert.equal(
        uploadFunction.includes("MAX_GLOBAL_UPLOADS_PER_WINDOW"),
        true
    );
    assert.equal(/process\.env\.PINATA_/.test(uploadFunction), false);
});

test("the NFT page declares its social preview tags", () => {
    const nftPage = read("src/pages/nft/index.js");

    assert.equal(nftPage.includes("og:title"), true);
    assert.equal(nftPage.includes("twitter:card"), true);
    assert.equal(nftPage.includes("socialDescription"), true);
});

test("history parsing uses TokenPurchased payment tokens directly", () => {
    const history = read("src/common/history.js");

    assert.equal(
        history.includes("tokenAddressToId[event.args._paymentToken]"),
        true
    );
    assert.equal(history.includes("paymentTokens["), false);
});

test("event scans are bounded and total supply is a direct read", () => {
    const history = read("src/common/history.js");
    const nftPage = read("src/pages/nft/index.js");

    // Every historical scan must go through eventScan.js, which splits it. A raw
    // queryFilter spans millions of blocks and the node rejects it outright
    // ("too wide blocks range"), which silently emptied all history.
    assert.equal(/\.queryFilter\(/.test(history), false);
    assert.equal(history.includes("queryFilterChunked("), true);

    // Total supply is a direct contract read, not a chain-wide mint scan.
    assert.equal(/\.queryFilter\(/.test(nftPage), false);
    assert.equal(nftPage.includes("nftContract.totalSupply(id)"), true);
});

test("buy modal handles loading balances and insufficient funds", () => {
    const buyModal = read("src/components/BuyModal.js");

    assert.equal(buyModal.includes("Your balance: Loading..."), true);
    assert.equal(buyModal.includes("We couldn't read your balance"), true);
    assert.equal(buyModal.includes("Insufficient balance"), true);
});

test("only a WVC deposit carries native value in a purchase", () => {
    // The v1 marketplace is payable but cannot pay VC back out.
    const buyButton = read("src/components/BuyButton.js");
    const call = buyButton.match(/\.buyToken\(([^)]*)\)/)[1];
    assert.deepEqual(
        call.split(",").map((argument) => argument.trim()),
        [
            "nftAddress",
            "nftId",
            "listingId",
            "amountText",
            "parsedPrice",
            // Names the sender only: no native value goes with the call.
            "{ from: buyer }",
        ]
    );

    for (const file of ["BuyButton", "BuyModal"]) {
        const source = read(`src/components/${file}.js`);
        assert.equal(/\bvalue\s*:/.test(source), false, file);
    }
    assert.equal(read("src/common/wrap.js").match(/\bvalue:/g).length, 1);
});

test("nothing keeps a shared copy of the marketplace allowance", () => {
    const sources = fs
        .readdirSync(path.join(root, "src"), { recursive: true })
        .filter((file) => file.endsWith(".js"))
        .map((file) => read(path.join("src", file)));
    assert.ok(sources.length > 50);
    assert.equal(
        sources.some((source) =>
            /tokenAllowancesState|[gG]etTokenAllowances|queryTokenAllowances/.test(
                source
            )
        ),
        false
    );
});

test("provider listener cleanup cannot remove the wrong listener", () => {
    const provider = read("src/common/provider.js");

    assert.equal(provider.includes("splice"), false);
    assert.equal(provider.includes("new Set()"), true);
    assert.equal(provider.includes("listeners.delete(forceUpdate)"), true);
});

test("VinuChain config is normalized", () => {
    const config = read("src/config.js");
    const nativeCurrencyCount = config.match(/nativeCurrency:/g)?.length || 0;

    assert.equal(nativeCurrencyCount, 1);

    // Contract creation blocks. scripts/verify-deployed-truth.mjs re-checks
    // these against the chain.
    assert.equal(config.includes("text: 2234593"), true);
    assert.equal(config.includes("marketplace: 2232125"), true);
    assert.equal(config.includes("image: 2232056"), true);
});

test("NFT ABIs describe the deployed contracts, not newer source", () => {
    // ethers resolves `.totalSupply(id)` by name; a zero-arg overload in the
    // ABI would make that call ambiguous and throw. The deployed contracts do
    // not implement one, so it must not appear in the ABI either.
    for (const name of ["TextNFT", "ImageNFT"]) {
        const { abi } = JSON.parse(read(`src/abis/${name}.json`));
        const supplyFns = abi.filter(
            (x) => x.type === "function" && x.name === "totalSupply"
        );
        assert.equal(
            supplyFns.length,
            1,
            `${name} must declare one totalSupply`
        );
        assert.equal(supplyFns[0].inputs.length, 1);
        assert.equal(supplyFns[0].inputs[0].type, "uint256");
    }
});

test("footer links to the VinuChain ecosystem socials", () => {
    const wrapper = read("src/Wrapper.js");

    assert.equal(
        wrapper.includes('content="width=device-width, initial-scale=1"'),
        true
    );

    [
        "https://github.com/VinuChain",
        "https://twitter.com/vinuchain",
        "https://discord.gg/vinu",
        "https://t.me/vitainu",
        "https://medium.com/vinuchain",
    ].forEach((url) => {
        assert.equal(wrapper.includes(url), true);
    });

    // test/ecosystem.test.mjs asserts no source file outside src/config.js
    // hard-codes the explorer host.
    assert.equal(wrapper.includes("config.blockExplorer.url"), true);
});

test("header exposes branded navigation and accessible mobile menu state", () => {
    const header = read("src/components/Header.js");

    assert.equal(header.includes("VinuChain mainnet"), true);
    assert.equal(header.includes('href: "/marketplace"'), true);
    assert.equal(header.includes('href: "/bridge"'), true);
    assert.equal(header.includes('aria-controls="vinunft-navbar"'), true);
    assert.equal(header.includes("aria-expanded={isActive}"), true);
    assert.equal(header.includes("vinunft-header__nav-link"), true);
});

test("HTML sanitization does not allow style or data URL expansion", () => {
    const schemas = read("src/common/sanitizeSchemas.js");
    const markdownAt = schemas.indexOf("const validMarkdown");
    const htmlAt = schemas.indexOf("const validHTML");
    // A marker that moved must fail here, not slice the wrong text and pass.
    assert.ok(markdownAt >= 0, "validMarkdown not found");
    assert.ok(htmlAt > markdownAt, "validHTML not found after validMarkdown");
    const validMarkdown = schemas.slice(markdownAt, htmlAt);
    const validHtml = schemas.slice(htmlAt);
    const mint = read("src/pages/mint.js");
    const multiEditor = read("src/components/MultiEditor.js");

    assert.equal(validHtml.includes('"style"'), false);
    assert.equal(validHtml.includes('"data"'), false);
    assert.equal(validMarkdown.includes('"style"'), false);
    assert.equal(validMarkdown.includes('"data"'), false);
    assert.equal(mint.includes('value="text/markdown"'), true);
    assert.equal(mint.includes('value="text/html"'), false);
    assert.equal(mint.includes("Markdown is sanitized"), true);
    // MultiEditor.js takes its preview schema from src/common/sanitize.js instead
    // of naming it itself. test/sanitize.test.mjs checks that the preview and the
    // published render agree on one sample and neutralise every hostile fixture.
    assert.equal(multiEditor.includes("markdownRehypePlugins()"), true);
    assert.equal(multiEditor.includes("rehypeSanitize"), false);

    const sanitize = read("src/common/sanitize.js");
    assert.equal(sanitize.includes("sanitizeSchemas.validMarkdown"), true);
    assert.equal(sanitize.includes("sanitizeSchemas.validHTML"), true);

    // Both viewers must go through that module, not build their own pipeline.
    for (const viewer of ["MarkdownViewer", "HTMLViewer"]) {
        const source = read(`src/components/${viewer}.js`);
        assert.equal(
            source.includes("unified()"),
            false,
            `${viewer} must not build its own pipeline`
        );
        assert.equal(source.includes("common/sanitize"), true);
        // Each renders through the one shared frame and builds none itself.
        assert.equal(source.includes("<SandboxedContent"), true);
        assert.equal(source.includes("dangerouslySetInnerHTML"), false);
    }
    {
        const source = read("src/components/HTMLViewer.js");
        assert.equal(source.match(/<iframe\b/g).length, 1);
        assert.equal(source.includes("srcDoc={html}"), true);
        // Sanitised output is still rendered into a sandboxed iframe. The
        // value matters: a bare `sandbox` is `sandbox={true}` in JSX, which
        // React drops for a non-boolean attribute, so the frame shipped with
        // no sandbox at all. test/nftDetail.test.mjs asserts the attribute
        // that actually reaches the DOM; this only stops the source from
        // regressing to a form that silently emits nothing.
        assert.equal(source.includes('sandbox="allow-same-origin"'), true);
    }
});

test("no unread third-party account id ships in the client config", () => {
    // `infura.project_id` was a hardcoded account identifier with no reader
    // anywhere in the repo, inlined verbatim into the browser bundle.
    // tsx transpiles src/config.js to CommonJS, so the default export is
    // where the object lands (same idiom as the .mjs suites).
    const configModule = require("../src/config");
    const { api_keys: apiKeys } = configModule.default || configModule;
    assert.equal(
        "infura" in apiKeys,
        false,
        "no unread third-party account id may ship in the client config"
    );
    for (const [name, value] of Object.entries(apiKeys)) {
        assert.equal(
            typeof value === "string" && value.length > 0,
            false,
            `${name} must come from the environment, not a literal in config.js`
        );
    }

    // GATSBY_ values are compiled into the bundle. Only PINATA_API_JWT carried
    // a warning, so the Alchemy keys read like secrets an operator must guard.
    assert.match(read(".env.example"), /GATSBY_.*public browser bundle/is);
});

test("marketplace discovery reads the index and stays linked", () => {
    const helper = read("src/common/marketplaceDiscovery.js");
    const page = read("src/pages/marketplace.js");
    const header = read("src/components/Header.js");

    // The route reads the index, not a bounded window of recent tokens.
    assert.equal(page.includes("indexLoader"), true);
    assert.equal(page.includes("MARKETPLACE_DISCOVERY_WINDOW"), false);
    assert.equal(helper.includes("queryFilter"), false);
    assert.equal(page.includes("Marketplace - VinuNFT"), true);
    assert.equal(
        page.includes("/nft?type=${listing.nftType}&id=${listing.tokenId}"),
        true
    );
    assert.equal(page.includes("Fulfillable"), true);
    assert.equal(page.includes("No listings"), true);
    assert.equal(header.includes("/marketplace"), true);

    // One filter implementation. The page reached the module's predicates
    // rather than keeping a second copy that disagreed on an unknown balance.
    assert.equal(page.includes("rowMatchesFilters"), true);
    assert.equal(page.includes("pageListings"), true);

    // Analytics live outside the discovery helper.
    assert.equal(helper.includes("marketplaceMetrics"), false);
});

test("address profiles validate addresses and preserve explorer access", () => {
    const helper = read("src/common/addressProfile.js");
    const page = read("src/pages/address.js");
    const address = read("src/components/Address.js");

    assert.equal(helper.includes("loadIndex"), true);
    assert.equal(helper.includes("queryFilter"), false);
    assert.equal(page.includes("Address - VinuNFT"), true);
    assert.equal(page.includes("Invalid address"), true);
    assert.equal(page.includes("ethers.utils.isAddress"), true);
    assert.equal(page.includes("blockExplorer.url"), true);
    assert.equal(page.includes("NFTCard"), true);
    assert.equal(address.includes("disableLink"), true);
    assert.equal(address.includes("/address?address="), true);
    assert.equal(address.includes("blockExplorer.url"), true);
});

test("WanBridge port uses VinuNFT proxies and validated transaction creation", () => {
    const bridge = read("src/pages/bridge.js");
    const model = read("src/common/wanbridge.js");
    const validation = read("src/common/wanbridgeValidation.js");
    const createTx = read("src/api/wanbridge-create-tx.js");
    const tokenPairs = read("src/api/wanbridge-token-pairs.js");
    const quota = read("src/api/wanbridge-quota-and-fee.js");
    const buyModal = read("src/components/BuyModal.js");
    const listModal = read("src/components/ListModal.js");

    assert.equal(bridge.includes("li.finance"), false);
    assert.equal(model.includes('WANBRIDGE_PARTNER = "VinuNFT"'), true);
    assert.equal(model.includes('VINUCHAIN_CHAIN_TYPE = "VC"'), true);
    assert.equal(model.includes("buildVinuChainRoutes"), true);
    // Each bridge call must go through this site's own proxy, never straight to
    // WanChain. The paths are built by apiRoute so they carry the canonical
    // trailing slash and skip the deployment's 308.
    assert.equal(bridge.includes('apiRoute("wanbridge-token-pairs")'), true);
    assert.equal(bridge.includes('apiRoute("wanbridge-quota-and-fee"'), true);
    assert.equal(bridge.includes('apiRoute("wanbridge-create-tx")'), true);
    assert.equal(/fetch\(\s*["'`]https?:\/\//.test(bridge), false);
    assert.equal(bridge.includes("wallet_switchEthereumChain"), true);
    assert.equal(bridge.includes("wallet_addEthereumChain"), true);
    assert.equal(bridge.includes("approveCheck"), true);
    assert.equal(bridge.includes("sendUncheckedTransaction"), true);
    assert.equal(bridge.includes("Bridge with WanBridge"), true);
    assert.equal(bridge.includes("Open WanBridge"), true);
    assert.equal(tokenPairs.includes("applyApiRateLimit"), true);
    assert.equal(quota.includes("applyApiRateLimit"), true);
    assert.equal(createTx.includes("applyApiRateLimit"), true);
    assert.equal(createTx.includes("ethers.utils.isAddress"), true);
    assert.equal(createTx.includes("isDestinationAccount"), true);
    assert.equal(createTx.includes("isTokenIdentifier"), true);
    assert.equal(createTx.includes("isPositiveDecimal"), true);
    assert.equal(validation.includes("isChainType"), true);
    assert.equal(validation.includes("isDestinationAccount"), true);
    assert.equal(validation.includes("isTokenIdentifier"), true);
    assert.equal(buyModal.includes("BridgeShortcut"), true);
    assert.equal(buyModal.includes("Insufficient balance"), true);
    assert.equal(listModal.includes("BridgeShortcut"), true);
    assert.equal(listModal.includes("Buyers can bridge"), true);
});

test("CSP policy in add_csp.js includes required restrictive directives", () => {
    const cspScript = read("add_csp.js");

    // These directives must be present to provide meaningful CSP protection.
    // If any of these regress, the app's Content Security Policy is weakened.
    assert.equal(cspScript.includes("object-src 'none'"), true);
    assert.equal(cspScript.includes("base-uri 'self'"), true);
    assert.equal(cspScript.includes("default-src 'self'"), true);
    // frame-ancestors moved to the vercel.json response header: browsers
    // IGNORE it in a <meta> element, so the copy this script writes protected
    // nothing. It is now DERIVED from that header, and add_csp.js refuses to
    // build without one — test/csp.test.mjs pins the header itself and that the
    // built page's directive matches it byte for byte.
    assert.equal(cspScript.includes("frameAncestorsDirective()"), true);
    assert.match(read("vercel.json"), /"frame-ancestors 'self'"/);
    // img-src must permit blob:, which is how card images and the mint page's
    // preview reach <img>, via URL.createObjectURL.
    assert.equal(cspScript.includes("blob:"), true);

    // connect-src must cover the VinuChain RPC, which is still listed here.
    assert.equal(cspScript.includes("https://rpc.vinuchain.org"), true);
});

test("markdown NFT rendering is sandboxed via MarkdownViewer, not bare MDEditor", () => {
    const nftCard = read("src/components/NFTCard.js");
    const nftPage = read("src/pages/nft/index.js");

    // Both render sites must reference MarkdownViewer (sandboxed iframe)
    assert.equal(nftCard.includes("MarkdownViewer"), true);
    assert.equal(nftPage.includes("MarkdownViewer"), true);

    // Neither render site may use bare MDEditor.Markdown for third-party content
    // (bare MDEditor.Markdown with rehypeSanitize(schemas.validMarkdown) is the old unsandboxed pattern)
    assert.equal(
        nftCard.includes("rehypeSanitize(schemas.validMarkdown)"),
        false
    );
    assert.equal(
        nftPage.includes("rehypeSanitize(schemas.validMarkdown)"),
        false
    );
});

test("NFT preview cards and image detail views stay keyboard and screen-reader accessible", () => {
    const nftCard = read("src/components/NFTCard.js");
    const nftPage = read("src/pages/nft/index.js");

    assert.equal(nftCard.includes("<RoutingLink"), true);
    assert.equal(nftCard.includes('role="link"'), false);
    assert.equal(nftCard.includes("aria-label={`View ${tokenLabel}`}"), true);
    assert.equal(nftCard.includes("imageAltText"), true);
    assert.equal(nftCard.includes("alt={imageAltText}"), true);
    assert.equal(nftPage.includes("imageAltText"), true);
    assert.equal(nftPage.includes("alt={imageAltText}"), true);
});
