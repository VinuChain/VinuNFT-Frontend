import React, { useEffect } from "react";
import { Helmet } from "react-helmet";
import TransactionNotifications from "./components/TransactionNotifications";
// Imported here so every page gets it: 404 and activity did not import it
// individually, so global rules silently did not apply there.
import "./styles/globals.css";
import config from "./config";
import { CONTENT_POLICY_URL, REPORT_URL } from "./common/contentPolicy";
import { focusInPlace } from "./common/returnFocus";

const VINUCHAIN_SOCIAL_LINKS = [
    {
        label: "GitHub",
        shortLabel: "GH",
        href: "https://github.com/VinuChain",
    },
    {
        label: "X",
        shortLabel: "X",
        href: "https://twitter.com/vinuchain",
    },
    {
        label: "Discord",
        shortLabel: "DC",
        href: "https://discord.gg/vinu",
    },
    {
        label: "Telegram",
        shortLabel: "TG",
        href: "https://t.me/vitainu",
    },
    {
        label: "Medium",
        shortLabel: "MD",
        href: "https://medium.com/vinuchain",
    },
];

const FOOTER_LINKS = [
    {
        label: "Contact",
        href: "mailto:hello@vitainu.org",
        external: false,
    },
    {
        // The public issue tracker is the intake queue AND the audit trail: a
        // report, the evidence, the decision and the blocklist pull request all
        // sit on one thread that neither side can quietly edit away. The mailto
        // above stays as the private route for legal correspondence.
        label: "Report content",
        href: REPORT_URL,
        external: true,
    },
    {
        // docs/ is not copied into public/, so this must be the repository blob.
        label: "Content policy",
        href: CONTENT_POLICY_URL,
        external: true,
    },
    {
        // From the one registry, so the footer cannot drift from the explorer
        // links the rest of the app builds.
        label: config.blockExplorer.name,
        href: config.blockExplorer.url,
        external: true,
    },
    {
        label: "VinuChain",
        href: "https://vinuchain.org",
        external: true,
    },
];

/**
 * Each page renders its own header, so the header is inside <main>. Go to what
 * comes after it and the page error. Without a header, or without JavaScript,
 * the link works by its address alone.
 */
function skipToContent(event) {
    let content = document.querySelector(
        "#main .vinunft-header-shell"
    )?.nextElementSibling;
    while (content?.matches(".message")) content = content.nextElementSibling;
    if (!content) return;
    event.preventDefault();
    if (!content.hasAttribute("tabindex")) {
        content.tabIndex = -1;
        // Only for now: a click on the page must not focus it later.
        content.addEventListener(
            "blur",
            () => content.removeAttribute("tabindex"),
            { once: true }
        );
    }
    focusInPlace(content);
}

export default function Wrapper({ children }) {
    // The server HTML is on screen before React has attached a single handler.
    // Effects run once hydration has committed, so this is when buttons start
    // to work; until then globals.css gives them a busy look. On <html>, which
    // React does not render, so nothing re-renders and the mark outlives a
    // client-side navigation.
    useEffect(() => {
        document.documentElement.setAttribute("data-hydrated", "");
    }, []);

    return (
        <div>
            <Helmet>
                <meta charSet="utf-8" />
                <meta
                    name="viewport"
                    content="width=device-width, initial-scale=1"
                />
                <meta name="icon" href="/public/favicon.ico" />
                <meta
                    name="description"
                    content="NFTs by VinuNFT, Vita Inu's premier NFT platform."
                />
                <meta name="keywords" content="vinu, text, NFTs, on-chain" />
            </Helmet>
            {process.env.NODE_ENV !== "development" ? (
                <Helmet>
                    {/* CSP seed: add_csp.js replaces the script-src value at
                        build time with the full expanded policy (default-src,
                        object-src, base-uri, frame-ancestors, img-src,
                        style-src, frame-src, connect-src) plus sha256 hashes
                        for every inline script. Keep this value as the exact
                        template string that add_csp.js targets. */}
                    <meta
                        httpEquiv="Content-Security-Policy"
                        content="script-src 'self'"
                    />
                </Helmet>
            ) : (
                <></>
            )}
            <a className="skip-link" href="#main" onClick={skipToContent}>
                Skip to main content
            </a>
            <div>
                {/* A full screen, so the footer starts below it and nothing
                    visible moves when the page's data arrives. */}
                <main id="main" style={{ minHeight: "100vh" }}>
                    {children}
                </main>
                <TransactionNotifications />
                <footer className="vinunft-footer">
                    <div className="vinunft-footer__inner">
                        <div className="vinunft-footer__content">
                            <div className="vinunft-footer__brand">
                                <img
                                    className="vinunft-footer__logo"
                                    src="/vinunft.png"
                                    alt=""
                                    aria-hidden="true"
                                />
                                <div>
                                    <p className="vinunft-footer__eyebrow">
                                        VinuNFT
                                    </p>
                                    <p className="vinunft-footer__copy">
                                        Collect text and image NFTs on VinuChain
                                        mainnet.
                                    </p>
                                </div>
                            </div>
                            <nav
                                className="vinunft-footer__links"
                                aria-label="VinuNFT links"
                            >
                                {FOOTER_LINKS.map((link) => (
                                    <a
                                        key={link.label}
                                        className="vinunft-footer__link"
                                        href={link.href}
                                        target={
                                            link.external ? "_blank" : undefined
                                        }
                                        rel="noreferrer"
                                    >
                                        {link.label}
                                    </a>
                                ))}
                            </nav>
                        </div>

                        <div className="vinunft-footer__social-block">
                            <p className="vinunft-footer__section-title">
                                VinuChain socials
                            </p>
                            <nav
                                className="vinunft-footer__socials"
                                aria-label="VinuChain social links"
                            >
                                {VINUCHAIN_SOCIAL_LINKS.map((link) => (
                                    <a
                                        key={link.label}
                                        className="vinunft-footer__social"
                                        href={link.href}
                                        target="_blank"
                                        rel="noreferrer"
                                        aria-label={`VinuChain ${link.label}`}
                                    >
                                        <span
                                            className="vinunft-footer__social-mark"
                                            aria-hidden="true"
                                        >
                                            {link.shortLabel}
                                        </span>
                                        <span>{link.label}</span>
                                    </a>
                                ))}
                            </nav>
                        </div>
                    </div>
                </footer>
            </div>
        </div>
    );
}
