import { useEffect, useRef } from "react";
import coverPage from "./coverPage";

// Everything a browser puts in the tab order that a modal can contain. Order
// matters: querySelectorAll returns document order, which is what Tab follows.
const FOCUSABLE =
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/**
 * Make a modal behave like a dialog for someone without a mouse: focus moves
 * into it, the page behind it is inert, Tab wraps between its first and last
 * control, Escape closes it, and focus returns to whatever opened it.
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
        const focusable = () => [...card.querySelectorAll(FOCUSABLE)];
        (focusable()[0] ?? card).focus();

        // Safari skips buttons, links and checkboxes by default, so Tab could
        // otherwise leave from the middle of the dialog.
        const uncoverPage = coverPage(card.parentElement);

        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                dismissRef.current();
                return;
            }
            if (event.key !== "Tab") return;

            const active = document.activeElement;
            const nodes = focusable();
            const first = nodes[0] ?? card;
            const last = nodes[nodes.length - 1] ?? card;
            // Wrapping only at the ends leaves the browser's own tab order
            // intact in between, so nothing here has to model focus semantics.
            // The card itself has focus after a click on its plain text.
            if (
                !card.contains(active) ||
                active === card ||
                active === (event.shiftKey ? first : last)
            ) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        };

        document.addEventListener("keydown", onKeyDown, true);
        return () => {
            document.removeEventListener("keydown", onKeyDown, true);
            uncoverPage();
            // The modals unmount on close, so restoring here covers every exit
            // — Escape, the close button, the backdrop and the action buttons.
            if (opener && document.contains(opener)) {
                opener.focus();
            }
        };
    }, []);

    return cardRef;
}
