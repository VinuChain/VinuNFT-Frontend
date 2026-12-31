import { useCallback, useRef } from "react";

/**
 * A ref for a button that can go away while it has the focus. The focus then
 * goes to `instead`, a ref, or to the dialog or region around the button, and
 * not to the top of the page.
 */
export const useReturnFocus = (instead) => {
    const button = useRef(null);
    // React detaches the ref before removing the focused button. Leave
    // focus alone if the visitor has already moved to another control.
    return useCallback(
        (node) => {
            const previous = button.current;
            if (!node && previous && previous === document.activeElement) {
                const next =
                    instead?.current ??
                    previous.closest('[role="dialog"], [role="region"]');
                next?.focus({ preventScroll: true });
            }
            button.current = node;
        },
        [instead]
    );
};
