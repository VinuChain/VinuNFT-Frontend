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
 * It looks again for some frames: Firefox undoes a scroll that comes while it
 * is still scrolling to the control itself.
 *
 * CSS cannot do this: Firefox does not scroll to a control that is partly in
 * view, and Chromium applies `scroll-padding` to the header's own buttons too,
 * which would move the page behind them.
 */
export function keepInView(node, frames = 10) {
    const header = document.querySelector(".vinunft-header-shell");
    if (
        node !== document.activeElement ||
        node === document.body ||
        header?.contains(node) ||
        isFixed(node)
    ) {
        return;
    }
    const error = document.querySelector(".message.is-danger");
    const { top, bottom } = node.getBoundingClientRect();
    // At its full height: the end of the page pushes a sticky header up, and it
    // comes down again as this scrolls.
    const under = !header
        ? 0
        : getComputedStyle(header).position === "sticky"
        ? header.offsetHeight
        : Math.max(0, header.getBoundingClientRect().bottom);
    const over = error?.getBoundingClientRect().top ?? window.innerHeight;
    const down = top - under - GAP;
    const up = bottom - over + GAP;
    // Less than a pixel is rounding.
    if (down < -1) {
        window.scrollBy(0, down);
    } else if (up > 1) {
        window.scrollBy(0, Math.min(up, down));
    }
    if (frames > 1) {
        requestAnimationFrame(() => keepInView(node, frames - 1));
    }
}
