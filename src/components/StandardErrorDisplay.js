import React, { useLayoutEffect, useRef, useState } from "react";
import { useRecoilState } from "recoil";
import { standardErrorState } from "../common/error";
import { keepInViewNextFrame } from "../common/keepInView";

function PageError({ message, onClose }) {
    const body = useRef(null);
    const text = useRef(null);
    const toggle = useRef(null);
    const closeButton = useRef(null);
    const cameFrom = useRef(null);
    const isPressed = useRef(false);
    const [isOpen, setOpen] = useState(false);
    const [isLong, setLong] = useState(false);

    // Another message starts closed.
    useLayoutEffect(() => setOpen(false), [message]);

    // Closed, it shows a few lines. The button to open it is there only when
    // the message has more.
    useLayoutEffect(() => {
        if (isOpen) return;
        body.current.scrollTop = 0;
        const measure = () => {
            const more = text.current.offsetHeight > body.current.clientHeight;
            if (!more && toggle.current === document.activeElement) {
                closeButton.current.focus();
            }
            setLong(more);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(text.current);
        observer.observe(body.current);
        return () => observer.disconnect();
    }, [isOpen, message]);

    const close = (event) => {
        // A mouse click or a tap leaves the page where it is. After a key or
        // assistive technology the focus goes back to where it came from, or
        // to the top of the page if that is gone or hidden. A key's click has
        // no count in `detail`. A screen reader's can have one, but no press.
        if (event.detail === 0 || !isPressed.current) {
            cameFrom.current?.focus();
            if (document.activeElement !== cameFrom.current) {
                document.querySelector(".vinunft-header__home")?.focus();
            }
            keepInViewNextFrame(document.activeElement);
        }
        onClose();
    };

    return (
        <article
            className={"message is-danger" + (isOpen ? " is-open" : "")}
            onFocus={({ currentTarget, relatedTarget }) => {
                // Null when the window gets its focus back, for example.
                if (relatedTarget && !currentTarget.contains(relatedTarget)) {
                    cameFrom.current = relatedTarget;
                }
            }}
        >
            <div
                ref={body}
                className="message-body"
                // Safari scrolls by keyboard only what can have the focus.
                tabIndex={isOpen ? 0 : -1}
                role={isOpen ? "region" : undefined}
                aria-label={isOpen ? "Error message" : undefined}
            >
                <p ref={text} role="alert">
                    <strong>Error:</strong>{" "}
                    <span className="standard-error-body">{message}</span>
                </p>
            </div>
            <div className="page-error__buttons">
                {isLong ? (
                    <button
                        type="button"
                        ref={toggle}
                        className="page-error__toggle"
                        aria-label="Show the whole message"
                        aria-expanded={isOpen}
                        onClick={() => setOpen(!isOpen)}
                    ></button>
                ) : null}
                <button
                    type="button"
                    ref={closeButton}
                    className="delete"
                    aria-label="Close the error"
                    onPointerDown={() => (isPressed.current = true)}
                    onClick={close}
                ></button>
            </div>
        </article>
    );
}

export default function StandardErrorDisplay() {
    const [standardError, setStandardError] =
        useRecoilState(standardErrorState);

    return standardError ? (
        <PageError
            message={standardError}
            onClose={() => setStandardError(null)}
        />
    ) : (
        <></>
    );
}
