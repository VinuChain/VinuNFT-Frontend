import { useCallback, useRef } from "react";
import { keepInViewNextFrame } from "./keepInView";

/** The page moves only if something covers it, or it is out of the window. */
export function focusInPlace(node) {
    node.focus({ preventScroll: true });
    keepInViewNextFrame(node);
}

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
                if (instead?.current) focusInPlace(instead.current);
                else {
                    previous
                        .closest('[role="dialog"], [role="region"]')
                        ?.focus({ preventScroll: true });
                }
            }
            button.current = node;
        },
        [instead]
    );
};
