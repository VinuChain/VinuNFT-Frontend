import React, { useRef } from "react";

/**
 * The main button of a dialog. Without `onClick` it only shows its label. It is
 * not `disabled` then: it can have the focus, and a disabled button drops it.
 *
 * What the button does can change under a key or mouse button that is held down.
 * So a press acts only if it began on the action it ends on.
 *
 * `name` is for a screen reader, where the label alone does not say enough.
 */
export default function ActionButton({ label, name, onClick, buttonRef }) {
    const offer = onClick ? label : "";
    // Null when nothing was pressed, as when a screen reader clicks it.
    const pressed = useRef(null);

    return (
        <button
            ref={buttonRef}
            type="button"
            className="button is-black"
            aria-label={name}
            aria-disabled={!onClick}
            onPointerDown={() => {
                pressed.current = offer;
            }}
            onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                // Held down, Enter clicks again and again.
                if (event.repeat) event.preventDefault();
                else pressed.current = offer;
            }}
            onClick={(event) => {
                const began = pressed.current ?? offer;
                pressed.current = null;
                if (onClick && began === offer) onClick(event);
            }}
            style={{
                height: "auto",
                whiteSpace: "normal",
                ...(!onClick && { opacity: 0.5, cursor: "not-allowed" }),
            }}
        >
            {label}
        </button>
    );
}
