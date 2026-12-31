import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { RoutingLink, WalletButton } from ".";
import { currentWalletProvider, useWalletProvider } from "../common/provider";
import ignoreHeldKey from "../common/ignoreHeldKey";
import {
    followFocus,
    isInView,
    keepInViewNextFrame,
} from "../common/keepInView";
import { isReloadHeld } from "../common/reloadHold";
import config from "../config";
import { switchToVinuChain } from "../common/network";

const NAV_LINKS = [
    {
        href: "/",
        label: "Home",
    },
    {
        href: "/mint",
        label: "Mint",
    },
    {
        href: "/marketplace",
        label: "Marketplace",
    },
    {
        href: "/bridge",
        label: "Bridge",
    },
    {
        href: "/media",
        label: "Media",
    },
    {
        href: "/activity",
        label: "Activity",
    },
];

export default function Header() {
    const [isActive, setActive] = useState(false);
    const [walletProvider] = useWalletProvider();
    const [chainId, setChainId] = useState(null);

    async function walletProviderChanged() {
        if (!walletProvider) {
            // Forget the chain of a wallet that has gone. The wrong-network
            // alert reads it, and its Switch button has no wallet to act on:
            // left in place, the alert stayed up with a button that did nothing.
            setChainId(null);
            return;
        }

        // As it was when the wallet changed: the bridge may stop while this waits.
        const held = isReloadHeld();
        const network = await walletProvider.getNetwork().catch(() => null);
        // A lookup for a wallet that has since gone or been replaced would
        // write its chain back over the newer state, alert included. A failed
        // one has nothing to write.
        if (!network || currentWalletProvider() !== walletProvider) return;
        const newChainId = network.chainId;

        if (chainId !== null && newChainId !== chainId && !held) {
            // Chain ID changed. Following ethers.js recommendations, reload.
            window.location.reload();
        }

        // The visitor has gone to another page, which has its own header.
        if (!shell.current) return;
        const focused = document.activeElement;
        inView.current = isInView(focused, shell.current) ? focused : null;
        setChainId(newChainId);
    }

    useEffect(() => {
        walletProviderChanged();
    }, [walletProvider]);

    const shell = useRef(null);
    useLayoutEffect(
        () =>
            followFocus((node) => {
                if (!shell.current.contains(node)) {
                    flushSync(() => setActive(false));
                }
            }),
        []
    );

    const isWrongNetwork =
        chainId !== null && chainId !== config.networks.main.chainId;

    // The alert makes the header taller, and can cover the control that has the
    // focus. One that was not all in view stays where the visitor scrolled it.
    const inView = useRef(null);
    useLayoutEffect(() => {
        if (isWrongNetwork && inView.current === document.activeElement) {
            keepInViewNextFrame(inView.current);
        }
    }, [isWrongNetwork]);

    // The wallet picker needs the menu's place, whichever of the page's wallet
    // buttons opens it. The one in the menu goes with it, so the focus moves to
    // the menu's own button, where that is shown.
    const burger = useRef(null);
    useEffect(() => {
        const closeMenu = ({ target }) => {
            const button = target.closest(".vinunft-wallet__button");
            if (!button) return;
            if (shell.current.contains(button)) burger.current.focus();
            ignoreHeldKey();
            setActive(false);
        };
        document.addEventListener("click", closeMenu, true);
        return () => document.removeEventListener("click", closeMenu, true);
    }, []);

    function toggleClass() {
        setActive((current) => !current);
    }

    return (
        <header className="vinunft-header-shell" ref={shell}>
            <nav
                className="navbar vinunft-header"
                role="navigation"
                aria-label="Main navigation"
            >
                <div className="vinunft-header__inner">
                    <div className="navbar-brand vinunft-header__brand">
                        <RoutingLink
                            className="navbar-item vinunft-header__home"
                            href="/"
                        >
                            <span className="vinunft-header__logo-frame">
                                <img
                                    className="vinunft-header__logo"
                                    src="/vinunft.png"
                                    alt=""
                                    aria-hidden="true"
                                />
                            </span>
                            <span className="vinunft-header__title-stack">
                                <span className="vinunft-header__title">
                                    VinuNFT
                                </span>
                                <span className="vinunft-header__subtitle">
                                    VinuChain mainnet
                                </span>
                            </span>
                        </RoutingLink>

                        <button
                            type="button"
                            ref={burger}
                            className={
                                "navbar-burger vinunft-header__burger" +
                                (isActive ? " is-active" : "")
                            }
                            onClick={toggleClass}
                            aria-label="Toggle navigation"
                            aria-expanded={isActive}
                            aria-controls="vinunft-navbar"
                            data-target="vinunft-navbar"
                        >
                            <span aria-hidden="true"></span>
                            <span aria-hidden="true"></span>
                            <span aria-hidden="true"></span>
                        </button>
                    </div>

                    <div
                        id="vinunft-navbar"
                        className={
                            "navbar-menu vinunft-header__menu" +
                            (isActive ? " is-active" : "")
                        }
                    >
                        <div className="navbar-start vinunft-header__nav">
                            {NAV_LINKS.map((link) => (
                                <RoutingLink
                                    key={link.href}
                                    href={link.href}
                                    className="navbar-item vinunft-header__nav-link"
                                >
                                    {link.label}
                                </RoutingLink>
                            ))}

                            {walletProvider ? (
                                <RoutingLink
                                    href="/vault"
                                    className="navbar-item vinunft-header__nav-link"
                                >
                                    Vault
                                </RoutingLink>
                            ) : null}
                        </div>

                        <div className="navbar-end vinunft-header__actions">
                            <div className="navbar-item vinunft-header__wallet">
                                <WalletButton />
                            </div>
                        </div>
                    </div>
                </div>
            </nav>
            {isWrongNetwork ? (
                <div className="notification is-danger vinunft-header__network-alert">
                    <p>
                        Error: please switch to{" "}
                        <strong>{config.networks.main.name}</strong>.
                    </p>
                    <button
                        type="button"
                        className="button is-small mt-2"
                        // The connected wallet, not whatever the page has
                        // injected: Web3Modal also serves Frame and other
                        // non-injected wallets, where the injected object is
                        // absent or is a different wallet entirely.
                        onClick={() =>
                            switchToVinuChain(walletProvider?.provider)
                        }
                    >
                        Switch to {config.networks.main.name}
                    </button>
                </div>
            ) : null}
        </header>
    );
}
