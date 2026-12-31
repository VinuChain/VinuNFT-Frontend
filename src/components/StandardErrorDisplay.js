import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRecoilState } from "recoil";
import {
    forgetReadErrors,
    isReadError,
    standardErrorState,
} from "../common/error";
import { keepInViewNextFrame } from "../common/keepInView";

function PageError({ message, onClose }) {
    const strip = useRef(null);
    const body = useRef(null);
    const text = useRef(null);
    const toggle = useRef(null);
    const closeButton = useRef(null);
    const cameFrom = useRef(null);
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

    const close = ({ detail, nativeEvent }) => {
        // Moving the focus out of here clears it.
        const from = cameFrom.current;
        const active = document.activeElement;
        if (active !== document.body && !strip.current.contains(active)) {
            // Assistive technology can press the button from elsewhere on the
            // page. The focus stays there.
        } else if (detail === 0) {
            // After a key, whose click has no count, the focus goes back to
            // where it came from, or to the top of the page if that is gone or
            // hidden.
            from?.focus();
            if (document.activeElement !== from) {
                document.querySelector(".vinunft-header__home")?.focus();
            }
            keepInViewNextFrame(document.activeElement);
        } else if (
            !["touch", "pen"].includes(nativeEvent.pointerType) &&
            // An iPhone calls the click of a tap a mouse's: WebKit bug 282988.
            !window.matchMedia("(pointer: coarse)").matches
        ) {
            // A screen reader can send the same click as a mouse. The focus
            // goes back, but the page stays where it is. After a tap it does
            // not: in a field it would open the phone's keyboard.
            from?.focus({ preventScroll: true });
        }
        onClose();
    };

    return (
        <article
            ref={strip}
            className={"message is-danger" + (isOpen ? " is-open" : "")}
            onFocus={({ currentTarget, relatedTarget }) => {
                // Null when the window gets its focus back, for example.
                if (relatedTarget && !currentTarget.contains(relatedTarget)) {
                    cameFrom.current = relatedTarget;
                }
            }}
            onBlur={({ currentTarget, target, relatedTarget }) => {
                // When the window loses its focus, the control stays the
                // active one.
                if (
                    !currentTarget.contains(relatedTarget) &&
                    document.activeElement !== target
                ) {
                    cameFrom.current = null;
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
            {/* Safari on a Mac focuses a clicked button only with a tabindex. */}
            <div className="page-error__buttons">
                {isLong ? (
                    <button
                        type="button"
                        ref={toggle}
                        tabIndex={0}
                        className="page-error__toggle"
                        aria-label="Show the whole message"
                        aria-expanded={isOpen}
                        onClick={() => setOpen(!isOpen)}
                    ></button>
                ) : null}
                <button
                    type="button"
                    ref={closeButton}
                    tabIndex={0}
                    className="delete"
                    aria-label="Close the error"
                    onClick={close}
                ></button>
            </div>
        </article>
    );
}

export default function StandardErrorDisplay() {
    const [standardError, setStandardError] =
        useRecoilState(standardErrorState);

    // What the last page could not read. This one can fail to read too, and says
    // so itself. Other errors, such as one about a transaction, come along.
    const [left, setLeft] = useState(() =>
        isReadError(standardError) ? standardError : null
    );
    useEffect(() => {
        if (left) setStandardError((now) => (now === left ? null : now));
    }, []);
    useEffect(() => {
        if (standardError) return;
        forgetReadErrors();
        setLeft(null);
    }, [standardError]);

    return standardError && standardError !== left ? (
        <PageError
            message={standardError}
            onClose={() => setStandardError(null)}
        />
    ) : (
        <></>
    );
}
