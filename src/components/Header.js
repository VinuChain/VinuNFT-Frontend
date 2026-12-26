import React, { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { RoutingLink, WalletButton } from ".";
import { currentWalletProvider, useWalletProvider } from "../common/provider";
import {
    holdStill,
    keepInView,
    keepInViewNextFrame,
} from "../common/keepInView";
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

        const network = await walletProvider.getNetwork().catch(() => null);
        // A lookup for a wallet that has since gone or been replaced would
        // write its chain back over the newer state, alert included. A failed
        // one has nothing to write.
        if (!network || currentWalletProvider() !== walletProvider) return;
        const newChainId = network.chainId;

        if (chainId !== null && newChainId !== chainId) {
            // Chain ID changed. Following ethers.js recommendations, reload.
            window.location.reload();
        }

        setChainId(newChainId);
    }

    useEffect(() => {
        walletProviderChanged();
    }, [walletProvider]);

    // Only Tab closes the menu: that moves the page, which a press or a tap
    // would miss. The first frame has the new focus, the second the new layout.
    // A control can keep Tab, as an editor does to indent: then nothing happens.
    const shell = useRef(null);
    useEffect(() => {
        let last = document.activeElement;
        // A press can move the focus too, while Tab is still down.
        const pressed = new Set();
        let tabDuringPress = false;
        const afterTab = () => {
            const node = document.activeElement;
            if (pressed.size || node === last) return;
            last = node;
            if (node !== document.body && !shell.current?.contains(node)) {
                flushSync(() => setActive(false));
            }
            keepInViewNextFrame(node);
        };
        const onKey = ({ type, key, target }) => {
            if (key !== "Tab") return;
            if (type === "keydown") {
                last = target;
                tabDuringPress = pressed.size > 0;
            }
            if (!pressed.size) requestAnimationFrame(afterTab);
        };
        const onPress = ({ pointerId }) => {
            pressed.add(pointerId);
            holdStill();
        };
        const onRelease = ({ pointerId }) => {
            if (!pressed.delete(pointerId) || pressed.size) return;
            // Only follow a Tab that started during the press. A keyup
            // alone can belong to a Tab from before the pointer moved focus.
            if (tabDuringPress) requestAnimationFrame(afterTab);
            else last = document.activeElement;
            tabDuringPress = false;
        };
        const onMove = (event) => {
            // A release outside the window can go unheard.
            if (pressed.size && event.buttons === 0) onRelease(event);
        };
        // A Tab that comes from the browser's own bar, or out of a text NFT's
        // frame, only ends in the page. So does one that switches back to this
        // browser tab: the focus is then where it was. The window can also lose
        // the focus to such a frame, so this lets afterTab see that move first.
        const onBlur = () => {
            pressed.clear();
            tabDuringPress = false;
            requestAnimationFrame(() => {
                const node = document.activeElement;
                // After a press in such a frame only a later Tab in it counts.
                // Firefox tells the page nothing of that press.
                if (node?.contentDocument) {
                    keepInView(node, node.contentDocument.activeElement);
                }
                last = node;
            });
        };
        // Early, as the Markdown editor keeps the event to itself.
        document.addEventListener("keydown", onKey, true);
        document.addEventListener("keyup", onKey, true);
        document.addEventListener("pointerdown", onPress, true);
        document.addEventListener("pointerup", onRelease, true);
        document.addEventListener("pointercancel", onRelease, true);
        document.addEventListener("pointermove", onMove, true);
        window.addEventListener("blur", onBlur);
        return () => {
            document.removeEventListener("keydown", onKey, true);
            document.removeEventListener("keyup", onKey, true);
            document.removeEventListener("pointerdown", onPress, true);
            document.removeEventListener("pointerup", onRelease, true);
            document.removeEventListener("pointercancel", onRelease, true);
            document.removeEventListener("pointermove", onMove, true);
            window.removeEventListener("blur", onBlur);
        };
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
            {chainId !== null && chainId !== config.networks.main.chainId ? (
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
