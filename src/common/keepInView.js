/** The focus outline reaches 6px out of a control. */
const GAP = 8;

const isFixed = (node) => {
    for (let at = node; at; at = at.offsetParent) {
        if (getComputedStyle(at).position === "fixed") return true;
    }
    return false;
};

/**
 * Scroll a control that the keyboard reached out from under the header and the
 * page-level error, which lie over the page. The top of one that is too tall
 * for the space between them goes under the header.
 *
 * It looks again for a moment: Firefox undoes a scroll that comes while it is
 * still scrolling to the control itself.
 *
 * The page sees only the frame of a text NFT as focused. The link in it is what
 * counts, as the frame is as tall as its text.
 *
 * CSS cannot do this: Firefox does not scroll to a control that is partly in
 * view, and Chromium applies `scroll-padding` to the header's own buttons too,
 * which would move the page behind them.
 */
export function keepInView(node, until = performance.now() + 200) {
    const header = document.querySelector(".vinunft-header-shell");
    if (
        node !== document.activeElement ||
        node === document.body ||
        header?.contains(node) ||
        isFixed(node)
    ) {
        return;
    }
    const frame = node.contentDocument;
    const control = frame ? frame.activeElement : node;
    if (control && control !== frame?.body) {
        const { top, bottom } = control.getBoundingClientRect();
        const start = frame
            ? node.getBoundingClientRect().top + node.clientTop
            : 0;
        scrollClear(start + top, start + bottom, header);
    }
    if (performance.now() < until) {
        requestAnimationFrame(() => keepInView(node, until));
    }
}

function scrollClear(top, bottom, header) {
    const error = document.querySelector(".message.is-danger");
    // At its full height: the end of the page pushes a sticky header up, and it
    // comes down again as this scrolls. One that does not stick covers nothing.
    const isSticky = header && getComputedStyle(header).position === "sticky";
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
