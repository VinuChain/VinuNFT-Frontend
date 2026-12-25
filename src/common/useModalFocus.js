import { useEffect, useRef } from "react";

// Everything a browser puts in the tab order that a modal can contain. Order
// matters: querySelectorAll returns document order, which is what Tab follows.
const FOCUSABLE =
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

// Newest last. A screen reader can open a second dialog from behind the first,
// and then only the newest one may handle Tab.
const openCards = [];

/**
 * Make a modal behave like a dialog for someone without a mouse.
 *
 * Every modal in this app authorises a signature, and dismissal was
 * pointer-only: clicking the backdrop. A keyboard user could open one and never
 * leave it, and focus stayed on the page behind, so a screen reader kept
 * reading content the modal had covered.
 *
 * Returns the ref to put on the `.modal-card`. The card itself must carry
 * `tabIndex={-1}` so a dialog with no focusable child still receives focus
 * rather than leaving it outside.
 */
export default function useModalFocus(onDismiss) {
    const cardRef = useRef(null);
    // Held in a ref so the effect can stay mount-scoped: re-running it on every
    // render of a parent would re-record the opener as the modal's own content.
    const dismissRef = useRef(onDismiss);
    dismissRef.current = onDismiss;

    useEffect(() => {
        const card = cardRef.current;
        const opener = document.activeElement;
        openCards.push(card);
        const isNewest = () => openCards[openCards.length - 1] === card;
        const focusable = () => [...card.querySelectorAll(FOCUSABLE)];
        (focusable()[0] ?? card).focus();

        // While Tab is held down: moves focus back into the dialog.
        let wrapTab = null;

        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                dismissRef.current();
                return;
            }
            if (event.key !== "Tab" || !isNewest()) return;

            const active = document.activeElement;
            const nodes = focusable();
            const first = nodes[0] ?? card;
            const last = nodes[nodes.length - 1] ?? card;
            const wrap = () => (event.shiftKey ? last : first).focus();
            // Wrapping only at the ends leaves the browser's own tab order
            // intact in between, so nothing here has to model focus semantics.
            // The card itself has focus after a click on its plain text.
            if (
                !card.contains(active) ||
                active === card ||
                active === (event.shiftKey ? first : last)
            ) {
                event.preventDefault();
                wrap();
                return;
            }
            wrapTab = wrap;
        };

        // Safari skips buttons, links and checkboxes by default, so Tab can
        // leave from the middle of the dialog. A timer in onKeyDown can't catch
        // that: Firefox may move focus after it. Tab can still go to the
        // browser's own controls, because no focusin fires then.
        const onFocusIn = (event) => {
            if (wrapTab && isNewest() && !card.contains(event.target)) {
                wrapTab();
            }
        };
        const onKeyUp = (event) => {
            if (event.key === "Tab") wrapTab = null;
        };

        document.addEventListener("keydown", onKeyDown, true);
        document.addEventListener("focusin", onFocusIn);
        document.addEventListener("keyup", onKeyUp, true);
        return () => {
            document.removeEventListener("keydown", onKeyDown, true);
            document.removeEventListener("focusin", onFocusIn);
            document.removeEventListener("keyup", onKeyUp, true);
            openCards.splice(openCards.indexOf(card), 1);
            // The modals unmount on close, so restoring here covers every exit
            // — Escape, the close button, the backdrop and the action buttons.
            if (opener && document.contains(opener)) {
                opener.focus();
            }
        };
    }, []);

    return cardRef;
}
