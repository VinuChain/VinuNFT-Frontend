/** The focus outline reaches 6px out of a control. */
const GAP = 8;

const isFixed = (node) => {
    for (let at = node; at; at = at.offsetParent) {
        if (getComputedStyle(at).position === "fixed") return true;
    }
    return false;
};

// Entering a text NFT starts watching its frame on blur. That watch must
// not cancel the first measurement queued by Tab in the same frame.
let pending;
let next;
let until = 0;

/**
 * Scroll a control that the keyboard reached out from under the header and the
 * page-level error, which lie over the page. The top of one that is too tall
 * for the space between them goes under the header.
 *
 * Check again while the browser settles. Firefox can restore the mint text
 * box's position even later, so its initial scroll needs CSS help too.
 *
 * In a text NFT the page sees only the frame as focused, which is as tall as
 * its text. The link in it is what counts. The keys go to the frame, and Safari
 * lets nobody listen there, so this looks for the next link until the focus
 * leaves the frame.
 *
 * CSS alone cannot do this: Firefox can leave a control partly in view, and
 * padding the whole page for every control would move it behind the header
 * when Chromium focuses the header's own buttons.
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

/** Wait for the menu or error to leave before measuring the focused control. */
export function keepInViewNextFrame(node) {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => keepInView(node));
}

/** A press must find the page still. */
export function holdStill() {
    cancelAnimationFrame(pending);
    cancelAnimationFrame(next);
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
