import config from "../config";
import {
    isAllowedHttpsUrl,
    maybeFetchIpfs,
    UnsupportedMediaSource,
} from "./ipfs";
import schemas from "./schemas";

// Derive the render MIME type from the on-chain URI — never from the remote
// Content-Type header, which can be attacker-controlled. Exported because the
// marketplace card states the same format the token page renders, and two
// parsers would eventually disagree about the same token.
function deriveTokenType(textUri) {
    if (textUri.startsWith("data:")) {
        // data:<mime>[;base64],<data> — parse the declared MIME
        const mime = textUri.slice(5).split(/[;,]/)[0].trim();
        if (mime === "text/markdown" || mime === "text/html") return mime;
        // Any other data: MIME falls through to plain text
        return "text/plain";
    }
    if (textUri.startsWith("ipfs://") || textUri.startsWith("ipfs%3A%2F%2F")) {
        // IPFS-hosted content is the platform's text/markdown path
        return "text/markdown";
    }
    // Non-ipfs, non-data URLs: render as plain text to prevent renderer hijacking
    return "text/plain";
}

/**
 * Read a token's metadata document, and say where it physically came from.
 *
 * One seam, because both the card and the detail page used to parse this
 * themselves and neither validated it. The returned `metadata` is Joi's
 * stripped value, never the parsed body: validating and then storing the
 * original would leave the hostile field in React state and change nothing.
 *
 * `source` is provenance the page must state — an on-chain `data:` document is
 * as durable as the token itself, an external one is only as available as the
 * gateway serving it, and the viewer cannot tell those apart from the render.
 */
async function fetchTokenMetadata(uri) {
    const response = await maybeFetchIpfs(uri, {
        // Parsed inside the gateway loop, not after it: a gateway answering
        // with an HTML error page still answers 200, and rejecting it here is
        // what lets the next configured gateway serve the document.
        validate: (candidate) => candidate.json(),
    });
    const raw = await response.json();

    const { value, error } = schemas.tokenMetadata.validate(raw);
    if (error) {
        // Deliberately fixed copy: the metadata is attacker-controlled, and
        // Joi's message would quote parts of it back into the page.
        throw new Error(
            "This NFT's metadata does not match the expected format, so it cannot be displayed."
        );
    }

    return {
        metadata: value,
        source: uri.startsWith("data:") ? "on-chain" : "external",
        uri,
    };
}

async function getTokenContent(nftType, tokenData) {
    if (nftType === "text") {
        if (!tokenData?.text_uri) return { exists: false };
        let parsedTextURI = tokenData.text_uri.replaceAll("#", "%23"); //TODO: workaround, togliere con nuovo deploy
        parsedTextURI = parsedTextURI.replace("charset=UTF-8,", "");

        const tokenType = deriveTokenType(tokenData.text_uri);

        const response = await maybeFetchIpfs(parsedTextURI);
        const parsedText = await response.text();
        //console.log("content: " + parsedTextURI)

        return { exists: true, tokenType, content: parsedText };
    } else if (nftType === "image") {
        if (!tokenData?.image) return { exists: false };

        // console.log("Token data URI: ", tokenData.image);

        const response = await maybeFetchIpfs(tokenData.image, {
            // Only enough to tell a gateway's error page from the file, so the
            // next gateway is tried instead of an HTML body becoming a broken
            // blob URL. The header is NOT trusted to decide what is rendered —
            // that comes from the on-chain URI — and the body is not read, so
            // images still stream under the byte cap.
            validate: (candidate) => {
                if (
                    (candidate.headers.get("content-type") ?? "").startsWith(
                        "text/html"
                    )
                ) {
                    throw new Error("Gateway served a page, not the file.");
                }
            },
        });
        // console.log("Token data response:", response);
        const blob = await response.blob();
        // console.log("Blob:", blob);
        const url = URL.createObjectURL(blob);
        // console.log("Final URL:", url);

        return { exists: true, tokenType: "image", content: url };
    } else {
        throw new Error("Unsupported NFT type");
    }
}

/**
 * The item page's hero image, as URLs an `<img>` can try in order.
 *
 * Builds strings and sends nothing: the browser streams, decodes and caches
 * the image itself, where getTokenContent has to download the whole file
 * before it has a `blob:` URL to paint. Returns null when the metadata names
 * no image, and throws UnsupportedMediaSource before anything is rendered.
 *
 * What getTokenContent's bounded fetch protects against, and where each part
 * went for a direct `<img>` (src/components/NFTHeroImage.js):
 *
 * (a) Source allowlist: kept, here. `ipfs://` resolves only to the configured
 *     gateways, an https URL must already be on one of them, `data:` never
 *     leaves the tab, and any other source throws.
 * (b) A gateway answering with an HTML error page: replaced by the `<img>`
 *     `error` event. HTML does not decode as an image, so the next gateway is
 *     tried without reading a Content-Type header. Lost with the fetch: its
 *     status check. A gateway that sends an error status with a real image as
 *     the body has that image shown, because an `<img>` hides the status.
 * (c) `mediaFetchTimeoutMs` and `mediaFallbackAfterMs`: kept, as timers that
 *     cancel the download and move to the next gateway when the image has not
 *     loaded, or has not started to arrive, in that time.
 *     Leaving the item cancels it too. WebKit (Safari) moves on just the same
 *     but lets the abandoned download run to its end: only window.stop() ends
 *     it there, and that would stop the page's chain reads as well. The image
 *     shown is still the right one; only bandwidth is wasted.
 * (d) `maxMediaFetchBytes`: retired for the hero only. It stops
 *     `response.blob()` from buffering an unbounded body in JS memory. An
 *     `<img>` streams into the browser's image decoder with no JS buffer.
 *     Anyone can put a file of any size on IPFS, so what bounds the download
 *     is the time in (c), not the origins in (a). In Safari, where (c) cannot
 *     cancel, that bound is lost until the visitor leaves the site.
 */
function heroImageSources(tokenData) {
    const url = tokenData?.image;
    if (!url) return null;

    if (typeof url === "string") {
        // Minters store SVGs unescaped. The scripted fetch read everything
        // after the comma as the file, but a URL ends at "#" and drops line
        // breaks and tabs, which would cut the image short.
        if (url.startsWith("data:")) {
            return [url.replace(/[#\t\n\r]/g, (c) => encodeURIComponent(c))];
        }
        if (url.startsWith("ipfs://")) {
            const path = url.slice("ipfs://".length).replace(/^ipfs\//, "");
            return config.ipfsGateways.map((gateway) => `${gateway}/${path}`);
        }
        // The parsed URL, so the `<img>` requests exactly what was checked.
        if (isAllowedHttpsUrl(url)) return [new URL(url).href];
    }

    throw new UnsupportedMediaSource(url);
}

/**
 * Decide when to stop waiting for one hero source, with the limits the scripted
 * fetch uses: `mediaFallbackAfterMs` for a gateway that has sent nothing, and
 * `mediaFetchTimeoutMs` for the whole download. The last source gets the whole
 * limit either way, because nothing is left to try. Returns a function that
 * ends the watch.
 */
function watchHeroDownload({ isLast, hasStarted, giveUp }) {
    const limit = setTimeout(giveUp, config.mediaFetchTimeoutMs);
    const silence = isLast
        ? null
        : setTimeout(() => {
              if (!hasStarted()) giveUp();
          }, config.mediaFallbackAfterMs);
    return () => {
        clearTimeout(limit);
        clearTimeout(silence);
    };
}

export {
    deriveTokenType,
    fetchTokenMetadata,
    getTokenContent,
    heroImageSources,
    watchHeroDownload,
};
