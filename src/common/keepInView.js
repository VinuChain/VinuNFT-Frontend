/** The focus outline reaches 6px out of a control. */
const GAP = 8;

const isFixed = (node) => {
    for (let at = node; at; at = at.offsetParent) {
        if (getComputedStyle(at).position === "fixed") return true;
    }
    return false;
};

let next;
let until = 0;

/**
 * Scroll a control that the keyboard reached out from under the header and the
 * page-level error, which lie over the page. The top of one that is too tall
 * for the space between them goes under the header.
 *
 * It looks again for a moment: Firefox undoes a scroll that comes while it is
 * still scrolling to the control itself.
 *
 * In a text NFT the page sees only the frame as focused, which is as tall as
 * its text. The link in it is what counts. The keys go to the frame, and Safari
 * lets nobody listen there, so this looks for the next link until the focus
 * leaves the frame.
 *
 * CSS cannot do this: Firefox does not scroll to a control that is partly in
 * view, and Chromium applies `scroll-padding` to the header's own buttons too,
 * which would move the page behind them.
 */
export function keepInView(node, seen) {
    cancelAnimationFrame(next);
    if (node !== document.activeElement || node === document.body) return;
    const frame = node.contentDocument;
    const control = frame ? frame.activeElement : node;
    if (control !== seen) until = performance.now() + 200;
    const isLooking = performance.now() < until;
    if (isLooking) scrollClear(node, control);
    if (isLooking || frame) {
        next = requestAnimationFrame(() => keepInView(node, control));
    }
}

/** A mouse press must find the page still. */
export function holdStill() {
    until = 0;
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
