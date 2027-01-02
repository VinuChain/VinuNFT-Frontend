import React, {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";

const loadHtmlSanitizer = () =>
    import("../common/sanitize").then((module) => module.sanitizeHtml);

export default function HTMLViewer({ source, title }) {
    return (
        <SandboxedContent
            source={source}
            title={title ?? "HTML content of this NFT"}
            // The item page gives no title. A failure there is announced; a
            // grid of card previews would all interrupt at once.
            announce={title === undefined}
            loadSanitizer={loadHtmlSanitizer}
        />
    );
}

// Sanitisers already fetched, so the next viewer renders without waiting.
const sanitizers = new Map();
// The retries of the viewers that failed. One script serves them all.
const failedViewers = new Set();

const PADDING = 1.25; // rem

const convertRemToPixels = (rem) =>
    rem * parseFloat(getComputedStyle(document.documentElement).fontSize);

/**
 * Both viewers' frame. The sanitiser is fetched when the first viewer renders,
 * so a page with no HTML or Markdown token never downloads it. Token content
 * reaches the page only as its output.
 */
export function SandboxedContent({ source, title, announce, loadSanitizer }) {
    // Held in an object, because a function given to a state setter is called.
    const [loaded, setLoaded] = useState(() => ({
        sanitize: sanitizers.get(loadSanitizer),
    }));
    const [failed, setFailed] = useState(false);
    // A card that the visitor retried says how that went.
    const [asked, setAsked] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [height, setHeight] = useState("0px");
    const [shown, setShown] = useState(false);
    const box = useRef();
    const ref = useRef();
    const { sanitize } = loaded;

    const retry = useCallback(() => {
        const node = box.current;
        // Gone from the page, and not yet from the set below.
        if (!node) return;
        // The button goes away, and would take the focus with it.
        if (node.contains(document.activeElement)) {
            node.tabIndex = -1;
            node.focus({ preventScroll: true });
            node.addEventListener(
                "blur",
                () => node.removeAttribute("tabindex"),
                { once: true }
            );
        }
        // With the count, so that the old notice is never the one announced.
        setFailed(false);
        setAttempt((count) => count + 1);
    }, []);

    useEffect(() => {
        if (sanitize) return undefined;
        let replaced = false;
        loadSanitizer().then(
            (fetched) => {
                sanitizers.set(loadSanitizer, fetched);
                if (!replaced) setLoaded({ sanitize: fetched });
                const others = [...failedViewers];
                failedViewers.clear();
                for (const again of others) again();
            },
            (error) => {
                console.log(error);
                if (replaced) return;
                setFailed(true);
                failedViewers.add(retry);
            }
        );
        return () => {
            replaced = true;
            failedViewers.delete(retry);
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

    return (
        <div ref={box}>
            {failed ? (
                <div
                    className="nft-muted"
                    role={announce || asked ? "alert" : undefined}
                >
                    <p>
                        This content couldn't be loaded. If trying again doesn't
                        help, reload the page.
                    </p>
                    <button
                        type="button"
                        className="button is-small nft-viewer-retry"
                        aria-label={`Try again: ${title}`}
                        onClick={() => {
                            setAsked(true);
                            retry();
                        }}
                    >
                        Try again
                    </button>
                </div>
            ) : (
                <>
                    {/* Kept until the frame has its height, so the page below
                        moves once. */}
                    {!shown && <p className="nft-muted">Loading content...</p>}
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
