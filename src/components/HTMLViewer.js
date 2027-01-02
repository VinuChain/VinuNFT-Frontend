import React, { useEffect, useMemo, useRef, useState } from "react";

const loadHtmlSanitizer = () =>
    import("../common/sanitize").then((module) => module.sanitizeHtml);

export default function HTMLViewer({
    source,
    title = "HTML content of this NFT",
}) {
    return (
        <SandboxedContent
            source={source}
            title={title}
            loadSanitizer={loadHtmlSanitizer}
        />
    );
}

// Sanitisers already fetched, so the next viewer renders without waiting.
const sanitizers = new Map();

const PADDING = 1.25; // rem

const convertRemToPixels = (rem) =>
    rem * parseFloat(getComputedStyle(document.documentElement).fontSize);

/**
 * Both viewers' frame. The sanitiser is fetched when the first viewer renders,
 * so a page with no HTML or Markdown token never downloads it. Token content
 * reaches the page only as its output.
 */
export function SandboxedContent({ source, title, loadSanitizer }) {
    // Held in an object, because a function given to a state setter is called.
    const [loaded, setLoaded] = useState(() => ({
        sanitize: sanitizers.get(loadSanitizer),
    }));
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [height, setHeight] = useState("0px");
    const [shown, setShown] = useState(false);
    const box = useRef();
    const ref = useRef();
    const { sanitize } = loaded;

    useEffect(() => {
        if (sanitize) return undefined;
        let replaced = false;
        setFailed(false);
        loadSanitizer().then(
            (fetched) => {
                sanitizers.set(loadSanitizer, fetched);
                if (!replaced) setLoaded({ sanitize: fetched });
            },
            (error) => {
                console.log(error);
                if (!replaced) setFailed(true);
            }
        );
        return () => {
            replaced = true;
        };
    }, [attempt]);

    const html = useMemo(
        () => (sanitize ? sanitize(source) : null),
        [sanitize, source]
    );

    const onLoad = () => {
        if (typeof window !== "undefined") {
            setHeight(
                parseFloat(
                    ref.current.contentWindow.document.body.scrollHeight
                ) +
                    convertRemToPixels(PADDING * 2) +
                    "px"
            );
            setShown(true);
        }
    };

    const retry = () => {
        // The button goes away, and would take the focus with it.
        const node = box.current;
        node.tabIndex = -1;
        node.focus({ preventScroll: true });
        node.addEventListener("blur", () => node.removeAttribute("tabindex"), {
            once: true,
        });
        setAttempt((count) => count + 1);
    };

    return (
        <div ref={box}>
            {failed ? (
                <div className="nft-viewer-failed" role="alert">
                    <p>This content couldn't be loaded.</p>
                    <button
                        type="button"
                        className="button is-small nft-viewer-retry"
                        aria-label={`Try again: ${title}`}
                        onClick={retry}
                    >
                        Try again
                    </button>
                </div>
            ) : (
                <>
                    {/* Kept until the frame has its height, so the page below
                        moves once. */}
                    {!shown && (
                        <p className="nft-viewer-loading">Loading content...</p>
                    )}
                    {html === null ? null : (
                        <iframe
                            title={title}
                            ref={ref}
                            onLoad={onLoad}
                            height={height}
                            style={{ width: "100%", overflow: "auto" }}
                            srcDoc={html}
                            // WHY a value and not a bare `sandbox`: React drops `sandbox={true}`
                            // for a string attribute, so the built page shipped an iframe with no
                            // sandbox at all — the second layer this repo documents did not exist.
                            // `allow-same-origin` and nothing else: scripts, forms, popups,
                            // downloads and top-level navigation stay off, while the frame keeps
                            // the parent origin so onLoad can measure its height. Adding
                            // allow-scripts would hand attacker-authored markup a same-origin
                            // script context; it must never be added.
                            sandbox="allow-same-origin"
                        />
                    )}
                </>
            )}
        </div>
    );
}
