import React from "react";
import { navigate } from "gatsby-link";

export default function RoutingLink({ href, children, ...props }) {
    const handleClick = (e) => {
        // The browser opens these in a new tab or window, or downloads them.
        if (
            e.defaultPrevented ||
            e.button !== 0 ||
            e.ctrlKey ||
            e.metaKey ||
            e.shiftKey ||
            e.altKey
        ) {
            return;
        }
        e.preventDefault();
        navigate(href);
    };

    return (
        <a href={href} onClick={handleClick} {...props}>
            {children}
        </a>
    );
}
