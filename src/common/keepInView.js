/** The focus outline reaches 6px out of a control. */
const GAP = 8;

const isFixed = (node) => {
    for (let at = node; at; at = at.offsetParent) {
        if (getComputedStyle(at).position === "fixed") return true;
    }
    return false;
};

/** Whether a key pressed on `node` scrolls the page. */
const scrolls = (key, node) => {
    if (/^Page(Up|Down)$/.test(key)) return true;
    // Space types in a field, and presses the other controls.
    if (key === " ")
        return !node.matches?.(
            "button, input, select, textarea, [role=tab], [role=link]"
        );
    // These move the caret or change the choice, where there is one.
    return (
        /^(Home|End|Arrow.*)$/.test(key) &&
        !node.matches?.(
            "input:not([type=checkbox], [type=file]), select, textarea"
        )
    );
};

// A page has one header. Its error strip can also restore keyboard focus.
let restoreFocus;
export function keepInViewNextFrame(node) {
    restoreFocus?.(node);
}

/** Whether all of the control with the focus is clear of the header and error. */
export function isFocusInView() {
    const node = document.activeElement;
    const { top, bottom, under, over } = measure(
        node,
        node.contentDocument?.activeElement ?? node
    );
    return top >= under && bottom <= over;
}

/**
 * Follow Tab across the page and its text NFT. All work belongs to this
 * header, including the adjustment queued by dismissing the error.
 */
export function followFocus(leaveHeader) {
    const pressed = new Set();
    let last = document.activeElement;
    let tab = false;
    let scrolled = false;
    let blurred = false;
    let seen;
    let target;
    let until = 0;
    let frame;

    function schedule() {
        if (frame == null) frame = requestAnimationFrame(check);
    }

    function adjust(node) {
        target = node;
        until = 0;
        schedule();
    }
    restoreFocus = adjust;

    function holdStill() {
        tab = false;
        scrolled = false;
        target = null;
        last = document.activeElement;
        seen = last?.contentDocument?.activeElement;
    }

    // The visitor scrolls. A Tab still waiting its turn may close the menu, but
    // not move the page.
    function keepScroll() {
        const [isWaiting, before] = [tab, last];
        holdStill();
        if (!isWaiting) return;
        tab = scrolled = true;
        last = before;
    }

    function check() {
        frame = null;
        const node = document.activeElement;
        const inside = node?.contentDocument;
        const control = inside ? inside.activeElement : node;
        if (blurred) {
            blurred = false;
            // Entering a frame blurs the window too. Its document still
            // has focus, and any fingers or pen on the page are still down.
            if (!inside || !document.hasFocus()) {
                pressed.clear();
                holdStill();
                return;
            }
            if (!tab) last = node;
        }

        // Scripts cannot listen inside the sandbox. Watch the focus instead.
        // WebKit loses :active on the pressed link at Tab, but keeps it on
        // the iframe until release. Ignore focus from the press itself.
        if (inside) {
            schedule();
            if (
                seen &&
                control !== seen &&
                control?.matches(":focus-visible")
            ) {
                target = node;
                until = 0;
            }
            seen = control;
        } else {
            seen = null;
        }
        if (
            pressed.size ||
            (inside &&
                (node.matches(":active") || inside.body?.matches(":active")))
        )
            return;

        if (tab) {
            tab = false;
            if (node !== last && node !== document.body) {
                last = node;
                leaveHeader(node);
                // Let the menu close before measuring.
                if (!scrolled) {
                    adjust(node);
                    return;
                }
            }
            scrolled = false;
        }
        if (target !== node || node === document.body) {
            target = null;
            return;
        }
        // Inside the sandbox a wheel or Page Down may scroll the page
        // without sending it an event. Place each new link just once.
        // On the page the browser can restore its scroll after one frame.
        if (!until) until = performance.now() + 200;
        if (performance.now() < until) {
            scrollClear(node, control);
            if (inside) target = null;
            else schedule();
        } else {
            target = null;
        }
    }

    function onKey({ type, key, target: from }) {
        if (key !== "Tab") {
            if (type === "keydown" && scrolls(key, from)) keepScroll();
            return;
        }
        // Only keyup reaches the page from the browser bar or a frame.
        if (type === "keydown") {
            last = from;
            scrolled = false;
        } else if (pressed.size) return;
        tab = true;
        schedule();
    }

    function release({ pointerId }) {
        if (!pressed.delete(pointerId) || pressed.size) return;
        if (!tab) last = document.activeElement;
        schedule();
    }

    function lostRelease(event) {
        // Losing capture or leaving the document can also happen mid-drag.
        if (event.buttons === 0) release(event);
    }

    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const listen = (type, action) =>
        document.addEventListener(type, action, options);
    listen("keydown", onKey);
    listen("keyup", onKey);
    listen("pointerdown", ({ pointerId }) => {
        pressed.add(pointerId);
        holdStill();
    });
    listen("pointerup", release);
    listen("pointercancel", release);
    listen("pointermove", lostRelease);
    listen("pointerout", lostRelease);
    listen("lostpointercapture", lostRelease);
    listen("wheel", keepScroll);
    listen("visibilitychange", () => {
        if (document.hidden) {
            pressed.clear();
            holdStill();
        }
    });
    window.addEventListener(
        "blur",
        () => {
            blurred = true;
            schedule();
        },
        { signal: listeners.signal }
    );

    return () => {
        listeners.abort();
        cancelAnimationFrame(frame);
        if (restoreFocus === adjust) restoreFocus = null;
    };
}

/** The header, if it sticks. If not it covers nothing, and scrolls like the page. */
function stickyHeader() {
    const header = document.querySelector(".vinunft-header-shell");
    return header && getComputedStyle(header).position === "sticky"
        ? header
        : null;
}

/**
 * Where `control` is in the window, and the space between the header and the
 * error. `node` is the control itself, or the frame that holds it.
 */
function measure(node, control) {
    let { top, bottom } = control.getBoundingClientRect();
    if (control !== node) {
        const start = node.getBoundingClientRect().top + node.clientTop;
        top += start;
        bottom += start;
    }
    const error = document.querySelector(".message.is-danger");
    // At its full height: the end of the page pushes a sticky header up, and it
    // comes down again as this scrolls.
    const under = stickyHeader()?.offsetHeight ?? 0;
    const over = error?.getBoundingClientRect().top ?? window.innerHeight;
    return { top, bottom, under, over };
}

function scrollClear(node, control) {
    if (stickyHeader()?.contains(node) || isFixed(node)) return;
    // The frame itself can have the focus, and a pressed link must not move.
    if (control !== node && !control?.matches(":focus-visible")) return;
    const { top, bottom, under, over } = measure(node, control);
    const down = top - under - GAP;
    const up = bottom - over + GAP;
    // Less than a pixel is rounding.
    if (down < -1) {
        window.scrollBy(0, down);
    } else if (up > 1) {
        window.scrollBy(0, Math.min(up, down));
    }
}
