import { useState, useEffect } from "react";
import { ethers } from "ethers";
import config from "../config";
import { withReadDeadline } from "./readDeadline";
import { paceProvider } from "./rpcPacer";
import { guardSends } from "./sendGuard";

// Every call to the public RPC goes through one pacer. ethers would retry a 429
// itself, up to 12 times and unpaced, so that is off and the pacer retries
// instead. The provider is static and told its chain, so ethers does not ask
// for the chain id before each call. ethers' own `cache: "no-cache"` makes the
// browser send a CORS preflight with every call, which doubles the requests.
var defaultReadProvider = paceProvider(
    new ethers.providers.StaticJsonRpcProvider(
        {
            url: config.rpc,
            throttleCallback: async () => false,
            // ethers would wait two minutes. A log range takes well under one
            // second, and a call that gets no answer is retried.
            timeout: 15000,
            fetchOptions: { cache: "default" },
        },
        config.networks.main
    )
);

/** Keeps to `account`, or without one to the first account that it reads. */
export const createWalletProvider = (wallet, account = null) =>
    guardSends(withReadDeadline(new ethers.providers.Web3Provider(wallet)), {
        account,
        // The wallet, not this provider: a network switch replaces the provider
        // while the bridge is still working with the old one.
        isCurrent: () => _walletProvider?.provider === wallet,
        shownAccount: () => _walletProvider?.page.account,
    });

var _readProvider = defaultReadProvider;
var _walletProvider = null;
var _readerForWallet = null;
var _readListeners = new Set();
var _writeListeners = new Set();

const _useForceUpdate = (listeners) => {
    const [, updateState] = useState();
    useEffect(() => {
        const forceUpdate = () => updateState({});
        listeners.add(forceUpdate);
        return () => listeners.delete(forceUpdate);
    });

    return () => {
        for (const listener of Array.from(listeners)) {
            listener();
        }
    };
};

// Account-specific pages can wait for WalletButton's network check. Until
// then the last reader may belong to a different wallet or network.
const useReadProvider = (wallet) => {
    const update = _useForceUpdate(_readListeners);
    const setReadProvider = (newProvider) => {
        _readProvider = newProvider;
        _readerForWallet = _walletProvider;
        update();
    };
    const pending = wallet && wallet !== _readerForWallet;
    return [pending ? null : _readProvider, setReadProvider];
};

const setWalletProvider = (newProvider) => {
    _walletProvider = newProvider;
    // Settles the account that this provider keeps to. If the read fails, the
    // next one does.
    newProvider?.listAccounts().catch((e) => console.log(e));
    for (const listener of Array.from(_writeListeners)) {
        listener();
    }
};

const useWalletProvider = () => {
    _useForceUpdate(_writeListeners);

    return [_walletProvider, setWalletProvider];
};

// The wallet provider as of now, for async work that must not apply its result
// after the wallet has changed or gone while it was waiting.
const currentWalletProvider = () => _walletProvider;

// The reader as of now, for async work. While a new wallet's network is being
// checked, that is the public RPC.
const currentReadProvider = () =>
    _readerForWallet === _walletProvider ? _readProvider : defaultReadProvider;

const restoreDefaultReadProvider = () => {
    _readProvider = defaultReadProvider;
    _readerForWallet = _walletProvider;
    for (const listener of Array.from(_readListeners)) {
        listener();
    }
};

// Not ethers 5's AlchemyProvider: it still targets eth-mainnet.alchemyapi.io,
// which no longer resolves, so every ENS lookup failed. Without a key, the
// keyless public mainnet RPC the CSP already allows.
const ensProvider = new ethers.providers.StaticJsonRpcProvider(
    config.api_keys.alchemy_mainnet
        ? `https://eth-mainnet.g.alchemy.com/v2/${config.api_keys.alchemy_mainnet}`
        : "https://ethereum-rpc.publicnode.com",
    config.networks.ens.chainId
);

export {
    currentReadProvider,
    currentWalletProvider,
    defaultReadProvider,
    ensProvider,
    restoreDefaultReadProvider,
    setWalletProvider,
    useReadProvider,
    useWalletProvider,
};
