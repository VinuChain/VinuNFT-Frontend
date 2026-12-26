/** The focus outline reaches 6px out of a control. */
const GAP = 8;

const isFixed = (node) => {
    for (let at = node; at; at = at.offsetParent) {
        if (getComputedStyle(at).position === "fixed") return true;
    }
    return false;
};

// A page has one header. Its error strip can also restore keyboard focus.
let restoreFocus;
export function keepInViewNextFrame(node) {
    restoreFocus?.(node);
}

/**
 * Follow Tab across the page and its text NFT. All work belongs to this
 * header, including the adjustment queued by dismissing the error.
 */
export function followFocus(leaveHeader) {
    const pressed = new Set();
    let last = document.activeElement;
    let tab = false;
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
        target = null;
        last = document.activeElement;
        seen = last?.contentDocument?.activeElement;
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
                adjust(node);
                return;
            }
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
            if (
                type === "keydown" &&
                !["Alt", "Control", "Meta", "Shift"].includes(key)
            )
                holdStill();
            return;
        }
        // Only keyup reaches the page from the browser bar or a frame.
        if (type === "keydown") last = from;
        else if (pressed.size) return;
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
    listen("wheel", holdStill);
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

function scrollClear(node, control) {
    const header = document.querySelector(".vinunft-header-shell");
    // One that does not stick covers nothing, and scrolls like the page.
    const isSticky = header && getComputedStyle(header).position === "sticky";
    if ((isSticky && header.contains(node)) || isFixed(node)) return;
    // The frame itself can have the focus, and a pressed link must not move.
    const isInFrame = control !== node;
    if (isInFrame && !control?.matches(":focus-visible")) return;
    let { top, bottom } = control.getBoundingClientRect();
    if (isInFrame) {
        const start = node.getBoundingClientRect().top + node.clientTop;
        top += start;
        bottom += start;
    }
    const error = document.querySelector(".message.is-danger");
    // At its full height: the end of the page pushes a sticky header up, and it
    // comes down again as this scrolls.
    const under = isSticky ? header.offsetHeight : 0;
    const over = error?.getBoundingClientRect().top ?? window.innerHeight;
    const down = top - under - GAP;
    const up = bottom - over + GAP;
    // Less than a pixel is rounding.
    if (down < -1) {
        window.scrollBy(0, down);
    } else if (up > 1) {
        window.scrollBy(0, Math.min(up, down));
    }
}
