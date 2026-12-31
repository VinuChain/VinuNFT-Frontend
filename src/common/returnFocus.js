import { useCallback, useRef } from "react";

/**
 * A ref for a button that can go away while it has the focus. The focus then
 * goes to the dialog or region around it instead of the top of the page.
 */
export const useReturnFocus = () => {
    const button = useRef(null);
    // React detaches the ref before removing the focused button. Leave
    // focus alone if the visitor has already moved to another control.
    return useCallback((node) => {
        const previous = button.current;
        if (!node && previous && previous === document.activeElement) {
            previous
                .closest('[role="dialog"], [role="region"]')
                ?.focus({ preventScroll: true });
        }
        button.current = node;
    }, []);
};
