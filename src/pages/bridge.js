import React, {
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { ethers } from "ethers";
import { Helmet } from "react-helmet";
import { Header, WalletButton } from "../components";
import StandardErrorDisplay from "../components/StandardErrorDisplay";
import { formatError, isTransportFailure } from "../common/error";
import {
    forgetPendingBridge,
    onPendingBridges,
    readPendingBridges,
    storePendingBridge,
} from "../common/pendingBridge";
import { focusInPlace } from "../common/returnFocus";
import { createWalletProvider, useWalletProvider } from "../common/provider";
import { holdReload } from "../common/reloadHold";
import { waitForSuccess } from "../common/transaction_status";
import {
    decimalAmountToRaw,
    feeLabel,
    formatRawTokenAmount,
    getBridgeEvmChain,
    isAmountWithinQuota,
    isEvmBridgeChain,
    isKnownBridgeTarget,
    isPositiveDecimalAmount,
    nativeFeeDecimalsForChain,
    nativeFeeSymbolForChain,
    priorityRank,
    quotaIsUnavailable,
    tokenKey,
    toHexChainId,
    validateBridgeTx,
    WANBRIDGE_WEB_URL,
} from "../common/wanbridge";
import {
    canValidateDestinationChain,
    isDestinationAccount,
} from "../common/wanbridgeValidation";

import "bulma/css/bulma.min.css";
import "bulma-extensions/dist/css/bulma-extensions.min.css";
import "../styles/globals.css";
import { apiRoute } from "../common/apiRoute";

const APPROVE_ABI = [
    "function allowance(address owner, address spender) view returns (uint256)",
    "function approve(address spender, uint256 amount) returns (bool)",
];

/** How long a sent transaction may take before the page says to look it up. */
const UNCONFIRMED_MS = 2 * 60 * 1000;

const FEATURED_SYMBOLS = ["USDT", "VINU", "VC"];

function responseHasMessage(value) {
    return Boolean(value && typeof value.message === "string");
}

/** What a wallet's rejection means on this page, which isn't only VinuChain's. */
function walletReason(error) {
    if (error?.code === -32002) {
        return "Your wallet already has a request open. Answer it there, then try again.";
    }
    if (isTransportFailure(error)) {
        return "Your wallet or the network did not answer. Check your wallet, then try again.";
    }
    return formatError(error);
}

function getErrorMessage(error) {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === "string") {
        return error;
    }
    // Wallets reject with plain objects.
    return walletReason(error);
}

function isWalletAddChainError(error) {
    return (
        error?.code === 4902 ||
        (typeof error?.message === "string" &&
            /unrecognized|not added|unknown chain/i.test(error.message))
    );
}

async function switchToBridgeChain(walletProvider, chain) {
    const provider = walletProvider?.provider;
    if (!provider?.request) {
        throw new Error("Wallet provider does not expose request.");
    }

    const chainId = toHexChainId(chain.chainId);
    try {
        await provider.request({
            method: "wallet_switchEthereumChain",
            params: [{ chainId }],
        });
    } catch (error) {
        if (!isWalletAddChainError(error)) {
            throw error;
        }

        await provider.request({
            method: "wallet_addEthereumChain",
            params: [
                {
                    chainId,
                    chainName: chain.name,
                    nativeCurrency: {
                        name: chain.currency,
                        symbol: chain.currency,
                        decimals: 18, // TODO: derive from chain when a non-18-decimal EVM chain is added
                    },
                    rpcUrls: [chain.rpcUrl],
                    blockExplorerUrls: [chain.explorerUrl],
                },
            ],
        });
    }
}

function buildTokenOptions(routes, direction) {
    const options = new Map();
    for (const route of routes) {
        if (route.direction !== direction) {
            continue;
        }

        const key = tokenKey(route.vcToken);
        const current = options.get(key);
        if (current) {
            current.routeCount += 1;
            continue;
        }

        options.set(key, {
            key,
            symbol: route.vcToken.symbol,
            name: route.vcToken.name,
            routeCount: 1,
            priorityRank: priorityRank(route.vcToken.symbol),
        });
    }

    return [...options.values()].sort((left, right) => {
        if (left.priorityRank !== right.priorityRank) {
            return left.priorityRank - right.priorityRank;
        }

        return left.symbol.localeCompare(right.symbol);
    });
}

function sortRoutes(routes) {
    return [...routes].sort((left, right) => {
        if (left.supportsInAppSigning !== right.supportsInAppSigning) {
            return left.supportsInAppSigning ? -1 : 1;
        }

        const leftBnb = left.remoteChain.chainType === "BNB" ? 0 : 1;
        const rightBnb = right.remoteChain.chainType === "BNB" ? 0 : 1;
        if (leftBnb !== rightBnb) {
            return leftBnb - rightBnb;
        }

        return left.remoteChain.chainName.localeCompare(
            right.remoteChain.chainName
        );
    });
}

function routeDescription(route, canSign) {
    if (!route) {
        return "Loading live WanBridge routes.";
    }
    if (!route.supportsInAppSigning) {
        return `${route.fromChain.chainName} source wallets continue in the official WanBridge app.`;
    }
    if (!canSign) {
        return `VinuNFT cannot check that a ${route.toChain.chainName} destination address is well formed, so this route continues in the official WanBridge app.`;
    }
    return `This signs on ${route.fromChain.chainName} and delivers ${route.toToken.symbol} on ${route.toChain.chainName}.`;
}

// One quota read, used by the route effect and again immediately before submit.
// `no-store` because the proxy answers with s-maxage=30/stale-while-revalidate,
// and a re-check served from that cache re-checks nothing.
async function fetchQuota(route, signal) {
    const params = new URLSearchParams({
        fromChainType: route.fromChain.chainType,
        toChainType: route.toChain.chainType,
        tokenPairID: route.tokenPairID,
        symbol: route.symbol,
    });
    const response = await fetch(
        apiRoute("wanbridge-quota-and-fee", params.toString()),
        { signal, cache: "no-store" }
    );
    const payload = await response.json();
    if (!response.ok || responseHasMessage(payload)) {
        throw new Error(
            responseHasMessage(payload)
                ? payload.message
                : "Could not load bridge quota"
        );
    }
    if (!payload.success) {
        throw new Error(payload.error || "WanBridge quota unavailable");
    }
    return payload.data;
}

function validateDestination(route, value) {
    if (!route) {
        return false;
    }

    return isDestinationAccount(value.trim(), route.toChain.chainType);
}

const EARLIER_RESULT = {
    confirmed: "and it was confirmed:",
    failed: "and it failed, or was cancelled or replaced:",
};

export default function Bridge({ location }) {
    const query = useMemo(
        () => new URLSearchParams(location.search),
        [location.search]
    );
    const queryToken = (query.get("token") || "").trim().toUpperCase();
    const queryDirection =
        query.get("direction") === "out" || query.get("direction") === "into"
            ? query.get("direction")
            : "into";

    const [walletProvider] = useWalletProvider();
    const routeStatus = useRef(null);
    const [walletAddress, setWalletAddress] = useState(null);
    const [catalog, setCatalog] = useState(null);
    const [catalogError, setCatalogError] = useState(null);
    // Null in the prerendered page, which has no query string: marking a
    // direction there would mark the wrong one for half the links.
    const [direction, setDirection] = useState(null);
    useEffect(() => setDirection(queryDirection), [queryDirection]);
    const [selectedTokenKey, setSelectedTokenKey] = useState("");
    const [selectedRouteId, setSelectedRouteId] = useState("");
    const [amount, setAmount] = useState("");
    const [destination, setDestination] = useState("");
    const [quota, setQuota] = useState(null);
    const [quotaLoading, setQuotaLoading] = useState(false);
    const [quotaError, setQuotaError] = useState(null);
    const [busy, setBusy] = useState(false);
    // From the first send until the last transaction has its result.
    const [sending, setSending] = useState(false);
    const [actionMessage, setActionMessage] = useState(null);
    const [lastTx, setLastTx] = useState(null);
    const [lastSubmission, setLastSubmission] = useState(null);
    // Sent by this tab before a reload, or by a run that the user has left. What
    // this page sends itself is in `actionMessage`.
    const [earlier, setEarlier] = useState([]);
    const ownHashes = useRef(new Set());
    const directionRef = useRef(null);
    useEffect(() => {
        const show = () =>
            setEarlier(
                readPendingBridges().filter(
                    ({ hash, chainType }) =>
                        getBridgeEvmChain(chainType) &&
                        !ownHashes.current.has(hash)
                )
            );
        show();
        return onPendingBridges(show);
    }, []);

    // A run that the user has left goes on waiting, but sends nothing more.
    const isOpen = useRef(false);
    useEffect(() => {
        isOpen.current = true;
        return () => {
            isOpen.current = false;
        };
    }, []);

    // A layout effect, to be in place before the wallet answers the switch.
    useLayoutEffect(() => {
        holdReload(busy);
        // Also when the user leaves the page, where a wait may never end.
        return () => holdReload(false);
    }, [busy]);

    useEffect(() => {
        if (!sending) return undefined;
        const ask = (event) => {
            event.preventDefault();
            // Some browsers only ask if this is set.
            event.returnValue = true;
        };
        window.addEventListener("beforeunload", ask);
        return () => window.removeEventListener("beforeunload", ask);
    }, [sending]);

    useEffect(() => {
        let cancelled = false;

        async function loadWalletAddress() {
            if (!walletProvider) {
                setWalletAddress(null);
                return;
            }

            try {
                const address = await walletProvider.getSigner().getAddress();
                if (!cancelled) {
                    setWalletAddress(address);
                }
            } catch (e) {
                if (!cancelled) {
                    setWalletAddress(null);
                }
            }
        }

        loadWalletAddress();
        return () => {
            cancelled = true;
        };
    }, [walletProvider]);

    useEffect(() => {
        const controller = new AbortController();

        async function loadCatalog() {
            try {
                setCatalogError(null);
                const response = await fetch(
                    apiRoute("wanbridge-token-pairs"),
                    {
                        signal: controller.signal,
                    }
                );
                const payload = await response.json();
                if (!response.ok || responseHasMessage(payload)) {
                    throw new Error(
                        responseHasMessage(payload)
                            ? payload.message
                            : "Could not load routes"
                    );
                }
                setCatalog(payload);
            } catch (error) {
                if (!controller.signal.aborted) {
                    setCatalogError(getErrorMessage(error));
                }
            }
        }

        loadCatalog();
        return () => controller.abort();
    }, []);

    const routes = catalog?.routes || [];
    const tokenOptions = useMemo(
        () => buildTokenOptions(routes, direction),
        [routes, direction]
    );
    const selectedToken = tokenOptions.find(
        (option) => option.key === selectedTokenKey
    );
    const tokenRoutes = useMemo(
        () =>
            sortRoutes(
                routes.filter(
                    (route) =>
                        route.direction === direction &&
                        tokenKey(route.vcToken) === selectedTokenKey
                )
            ),
        [routes, direction, selectedTokenKey]
    );
    const selectedRoute =
        tokenRoutes.find((route) => route.id === selectedRouteId) ||
        tokenRoutes[0] ||
        null;
    const featuredRoutes = useMemo(
        () =>
            FEATURED_SYMBOLS.map((symbol) => {
                const candidates = sortRoutes(
                    routes.filter(
                        (route) =>
                            route.direction === "into" &&
                            route.vcToken.symbol.toUpperCase() === symbol
                    )
                );
                return (
                    candidates.find(
                        (route) => route.remoteChain.chainType === "BNB"
                    ) ||
                    candidates[0] ||
                    null
                );
            }).filter(Boolean),
        [routes]
    );

    useEffect(() => {
        if (!tokenOptions.length) {
            setSelectedTokenKey("");
            return;
        }

        if (!tokenOptions.some((option) => option.key === selectedTokenKey)) {
            const queryMatch = tokenOptions.find(
                (option) => option.symbol.toUpperCase() === queryToken
            );
            setSelectedTokenKey((queryMatch || tokenOptions[0]).key);
        }
    }, [selectedTokenKey, tokenOptions, queryToken]);

    useEffect(() => {
        if (!tokenRoutes.length) {
            setSelectedRouteId("");
            return;
        }

        if (!tokenRoutes.some((route) => route.id === selectedRouteId)) {
            setSelectedRouteId(tokenRoutes[0].id);
        }
    }, [selectedRouteId, tokenRoutes]);

    useEffect(() => {
        if (!selectedRoute) {
            setDestination("");
            return;
        }

        if (
            isEvmBridgeChain(selectedRoute.toChain.chainType) &&
            walletAddress
        ) {
            setDestination(walletAddress);
            return;
        }

        setDestination("");
    }, [walletAddress, selectedRoute?.id]);

    useEffect(() => {
        if (!selectedRoute) {
            setQuota(null);
            setQuotaError(null);
            return;
        }

        const controller = new AbortController();
        setQuota(null);

        async function loadQuota() {
            try {
                setQuotaLoading(true);
                setQuotaError(null);
                setQuota(await fetchQuota(selectedRoute, controller.signal));
            } catch (error) {
                if (!controller.signal.aborted) {
                    setQuota(null);
                    setQuotaError(getErrorMessage(error));
                }
            } finally {
                if (!controller.signal.aborted) {
                    setQuotaLoading(false);
                }
            }
        }

        loadQuota();
        return () => controller.abort();
    }, [selectedRoute]);

    // A route is only signable here if the destination chain is one this app
    // can validate an account for. XPL (Plasma) is live in the WanBridge catalog
    // and in neither chain list, so its destination is hand-typed and, before
    // isDestinationAccount was made to fail closed, unchecked.
    const canSign = Boolean(
        selectedRoute?.supportsInAppSigning &&
            canValidateDestinationChain(selectedRoute.toChain.chainType)
    );
    const amountValid = isPositiveDecimalAmount(amount);
    const destinationValid = validateDestination(selectedRoute, destination);
    const routeUnavailable = quotaIsUnavailable(quota);
    const withinQuota =
        selectedRoute && quota
            ? isAmountWithinQuota(
                  amount,
                  selectedRoute.fromToken.decimals,
                  quota
              )
            : false;
    const canSubmit =
        canSign &&
        !busy &&
        !routeUnavailable &&
        amountValid &&
        destinationValid &&
        withinQuota;

    const primaryLabel = (() => {
        if (!selectedRoute) {
            return "Loading WanBridge routes";
        }
        if (!canSign) {
            return "Open WanBridge";
        }
        if (!walletProvider) {
            return "Connect wallet";
        }
        if (busy) {
            return "Bridge transaction running";
        }
        return "Bridge with WanBridge";
    })();

    async function handlePrimaryAction() {
        if (!selectedRoute) {
            return;
        }

        if (!canSign) {
            window.open(WANBRIDGE_WEB_URL, "_blank", "noopener,noreferrer");
            return;
        }

        if (!walletProvider || !walletAddress) {
            setActionMessage("Connect a wallet before bridging.");
            return;
        }

        if (!canSubmit) {
            setActionMessage(
                "Enter an amount and destination inside the live WanBridge quota."
            );
            return;
        }

        const sourceChain = getBridgeEvmChain(
            selectedRoute.fromChain.chainType
        );
        if (!sourceChain) {
            setActionMessage("This source chain is not signable in VinuNFT.");
            return;
        }

        setBusy(true);
        setActionMessage("Preparing WanBridge transaction...");
        setLastTx(null);
        setLastSubmission(null);

        try {
            await switchToBridgeChain(walletProvider, sourceChain).catch(
                (e) => {
                    throw new Error(
                        `The network was not switched, so nothing was sent. ${walletReason(
                            e
                        )}`
                    );
                }
            );

            // ethers refuses a provider made before the switch.
            const provider = createWalletProvider(
                walletProvider.provider,
                walletAddress
            );
            const { isCurrent } = provider.page;
            provider.page.isCurrent = () => isOpen.current && isCurrent();

            // Re-read the active chain after the switch to guard against the
            // wallet ignoring or rejecting the switch request silently.
            const activeNetwork = await provider.getNetwork();
            if (Number(activeNetwork.chainId) !== Number(sourceChain.chainId)) {
                throw new Error(
                    `Wallet is on chain ${activeNetwork.chainId}, expected ${sourceChain.chainId} (${sourceChain.name}), so nothing was sent. Switch networks and retry.`
                );
            }

            // The displayed quota was fetched when the route was picked and the
            // proxy caches for 30s on top of that. A floor or ceiling that moved
            // in between would otherwise be committed to against a number the
            // user was never shown.
            const freshQuota = await fetchQuota(selectedRoute);
            setQuota(freshQuota);
            if (
                quotaIsUnavailable(freshQuota) ||
                !isAmountWithinQuota(
                    amount,
                    selectedRoute.fromToken.decimals,
                    freshQuota
                )
            ) {
                throw new Error(
                    "The WanBridge quota for this route changed while you were on this page. Check the updated minimum and maximum, then try again."
                );
            }

            const createResponse = await fetch(
                apiRoute("wanbridge-create-tx"),
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        fromChain: selectedRoute.fromChain.chainType,
                        toChain: selectedRoute.toChain.chainType,
                        fromToken: selectedRoute.fromToken.address,
                        toToken: selectedRoute.toToken.address,
                        fromAccount: walletAddress,
                        toAccount: destination.trim(),
                        amount: amount.trim(),
                    }),
                }
            );
            const createPayload = await createResponse.json();

            if (!createResponse.ok || responseHasMessage(createPayload)) {
                throw new Error(
                    responseHasMessage(createPayload)
                        ? createPayload.message
                        : "WanBridge transaction generation failed"
                );
            }

            if (!createPayload.success) {
                throw new Error(
                    createPayload.error || "WanBridge returned no transaction"
                );
            }

            const txData = createPayload.data;
            if (!txData.tx) {
                throw new Error(
                    "WanBridge returned no EVM transaction for this route"
                );
            }

            setLastTx(txData);

            // The route the user picked is local ground truth; the token and the
            // addresses in this response are not.
            const rejection = validateBridgeTx(selectedRoute, txData);
            if (rejection) {
                throw new Error(rejection);
            }

            setActionMessage("Checking bridge allowance...");

            const signer = provider.getSigner();
            // { did, notSent, hash } of the last confirmed approval.
            let confirmed = null;

            // The user can switch the wallet's network or account while the page
            // waits. An approval that was confirmed by then has to be named.
            const send = async (request) => {
                const chainId = Number(sourceChain.chainId);
                try {
                    // Before the gas estimate, which would fail on another
                    // network, and once more when the wallet is asked.
                    await provider.checkWallet(chainId);
                    return await signer.sendUncheckedTransaction({
                        ...request,
                        from: walletAddress,
                        chainId,
                    });
                } catch (e) {
                    if (e?.code !== "NOT_SENT") throw e;
                    const reason = e.moved
                        ? `Your wallet is on another ${e.moved} now, so nothing was sent. Switch back to ${sourceChain.name} and account ${walletAddress}, then try again.`
                        : e.message;
                    throw new Error(
                        confirmed
                            ? `${reason.replace(", so nothing was sent", "")} ${
                                  confirmed.did
                              } on ${sourceChain.name}, but ${
                                  confirmed.notSent
                              } not sent. Transaction: ${confirmed.hash}`
                            : reason
                    );
                }
            };

            const sendAndWait = async (what, request, onSent = () => {}) => {
                let timer;
                let sent = null;
                let ended = {};
                setSending(true);
                try {
                    const mined = await waitForSuccess(
                        send(request),
                        provider,
                        (hash) => {
                            sent = {
                                hash,
                                chainType: sourceChain.chainType,
                                what,
                            };
                            if (isOpen.current) ownHashes.current.add(hash);
                            storePendingBridge(sent);
                            onSent(hash);
                            timer = setTimeout(
                                () =>
                                    setActionMessage(
                                        `Still not confirmed on ${sourceChain.name}. Look for it in your wallet's activity or on the explorer before you try again. Transaction: ${hash}. This page keeps checking while your wallet is on ${sourceChain.name}.`
                                    ),
                                UNCONFIRMED_MS
                            );
                        }
                    );
                    ended = { hash: mined, result: "confirmed" };
                    return mined;
                } catch (e) {
                    // The receipt is of what was mined in its place.
                    ended = {
                        hash: e?.receipt?.transactionHash ?? sent?.hash,
                        result: "failed",
                    };
                    throw e;
                } finally {
                    // Once sent, it ends only with a result.
                    if (sent) forgetPendingBridge(sent.hash);
                    if (sent && !isOpen.current) {
                        // Also if its note was dismissed: the result is news.
                        storePendingBridge({ ...sent, ...ended });
                    }
                    clearTimeout(timer);
                }
            };

            if (txData.approveCheck) {
                const approveCheck = txData.approveCheck;

                // Both the token and the spender arrive from the WanBridge API.
                // The allowlist check used to run only AFTER the approvals had
                // been signed, and against a different address (the bridge tx
                // target), so an unlimited-looking approval to an arbitrary
                // spender was the one prompt the user got no disclosure for.
                // Both approvals below — the reset-to-zero and the real one —
                // are downstream of this gate.
                // validateBridgeTx already rejected a spender that is on a
                // populated allowlist's wrong side; what is left is the honest
                // "no allowlist exists for this chain" case.
                const knownSpender = isKnownBridgeTarget(
                    sourceChain.chainType,
                    approveCheck.to
                );
                // No allowlist for this chain yet, so the honest position is
                // that this app cannot vouch for the address it is about to ask
                // you to trust with your tokens. Held rather than shown here:
                // it has to be the text on screen when the wallet prompt opens,
                // and every message between here and there would overwrite it.
                const spenderNotice =
                    knownSpender === null
                        ? `Approving a token spender this app cannot verify. Token: ${approveCheck.token} - Spender: ${approveCheck.to} - Amount: ${approveCheck.amount}. Check both addresses on the explorer before confirming in your wallet.`
                        : null;

                const erc20 = new ethers.Contract(
                    approveCheck.token,
                    APPROVE_ABI,
                    signer
                );
                const currentAllowance = await erc20.allowance(
                    walletAddress,
                    approveCheck.to
                );
                const requiredAllowance = ethers.BigNumber.from(
                    approveCheck.amount
                );

                if (currentAllowance.lt(requiredAllowance)) {
                    const approve = async (amount) => {
                        setActionMessage(
                            spenderNotice ??
                                "Approving WanBridge token spend..."
                        );
                        const hash = await sendAndWait(
                            amount === 0
                                ? "reset of an old approval"
                                : "approval",
                            {
                                to: approveCheck.token,
                                data: erc20.interface.encodeFunctionData(
                                    "approve",
                                    [approveCheck.to, amount]
                                ),
                            }
                        );
                        confirmed =
                            amount === 0
                                ? {
                                      did: "The reset of your old approval was confirmed",
                                      notSent:
                                          "the new approval and the bridge transaction were",
                                      hash,
                                  }
                                : {
                                      did: "Your approval was confirmed",
                                      notSent: "the bridge transaction was",
                                      hash,
                                  };
                    };
                    if (!currentAllowance.isZero()) {
                        await approve(0);
                    }
                    await approve(approveCheck.amount);
                }
            }

            const known = isKnownBridgeTarget(
                sourceChain.chainType,
                txData.tx.to
            );
            // Same reason as the spender notice: it was being set and then
            // immediately overwritten by "Sending bridge transaction...", so the
            // one moment it existed for was the one moment it was not on screen.
            const targetNotice =
                known === null
                    ? `Bridge target: ${
                          txData.tx.to
                      } · Value: ${ethers.BigNumber.from(
                          txData.tx.value || "0"
                      ).toString()} wei. Confirm in your wallet.`
                    : null;

            setActionMessage(targetNotice ?? "Sending bridge transaction...");
            const minedHash = await sendAndWait(
                "bridge transaction",
                {
                    to: txData.tx.to,
                    data: txData.tx.data,
                    value: ethers.BigNumber.from(txData.tx.value || "0"),
                },
                // Shown at once: a user who does not know that it was sent may
                // send it again.
                (hash) =>
                    setActionMessage(
                        `Sent on ${sourceChain.name}, waiting for confirmation. Transaction: ${hash}`
                    )
            );
            setLastSubmission({
                hash: minedHash,
                explorerUrl: sourceChain.explorerUrl,
                toChainName: selectedRoute.toChain.chainName,
            });
            // wait() resolves on source-chain inclusion. The bridge itself has
            // not delivered anything yet, and saying otherwise is the difference
            // between "sent" and "arrived".
            setActionMessage(
                `Confirmed on ${sourceChain.name}. WanBridge still has to deliver on ${selectedRoute.toChain.chainName} - track it in the official WanBridge app.`
            );
        } catch (error) {
            setActionMessage(getErrorMessage(error));
        } finally {
            setSending(false);
            setBusy(false);
        }
    }

    function selectFeatured(route) {
        setDirection(route.direction);
        setSelectedTokenKey(tokenKey(route.vcToken));
        setSelectedRouteId(route.id);
    }

    // `??`, not `||`: a legitimate 0 decimals must not silently become 18.
    const quotaTokenDecimals = selectedRoute?.fromToken.decimals ?? "18";
    // The operation fee is a percentage clamped to a floor and a ceiling, so it
    // is only knowable once an amount exists.
    const quotaRawAmount = decimalAmountToRaw(amount, quotaTokenDecimals);
    const nativeFeeDecimals = selectedRoute
        ? nativeFeeDecimalsForChain(selectedRoute.fromChain.chainType)
        : 18;
    const nativeFeeSymbol = selectedRoute
        ? nativeFeeSymbolForChain(
              selectedRoute.fromChain.chainType,
              selectedRoute.fromChain.chainName
          )
        : "";

    return (
        <div>
            <Helmet>
                <title>Bridge - VinuNFT</title>
                <meta
                    name="description"
                    content="Bridge assets into or out of VinuChain for VinuNFT minting, listing, and buying."
                />
            </Helmet>
            <Header />
            <StandardErrorDisplay pageMessage={actionMessage} />
            <main className="bridge-page">
                <section className="bridge-hero">
                    <div>
                        <p className="vinunft-page__eyebrow">
                            WanBridge on VinuNFT
                        </p>
                        <h1 className="title">
                            Bridge assets for VinuChain NFT trading.
                        </h1>
                        <p>
                            Move USDT, VINU, VC, and other supported assets into
                            or out of VinuChain for minting, listing, and buying
                            NFTs.
                        </p>
                    </div>
                    <div className="bridge-hero__status">
                        <strong>{catalog ? "Live catalog" : "Loading"}</strong>
                        <span>{routes.length || "-"} routes</span>
                        <a
                            href={WANBRIDGE_WEB_URL}
                            target="_blank"
                            rel="noreferrer"
                        >
                            Open official WanBridge
                        </a>
                    </div>
                </section>

                {catalogError ? (
                    <p className="notification is-danger">{catalogError}</p>
                ) : (
                    <></>
                )}

                {featuredRoutes.length > 0 ? (
                    <section className="bridge-featured">
                        {featuredRoutes.map((route) => (
                            <button
                                key={route.id}
                                type="button"
                                className="bridge-featured__button"
                                onClick={() => selectFeatured(route)}
                            >
                                <span>{route.vcToken.symbol}</span>
                                <small>
                                    {route.remoteChain.chainName} to VinuChain
                                </small>
                            </button>
                        ))}
                    </section>
                ) : (
                    <></>
                )}

                <section className="bridge-grid">
                    <div className="bridge-panel">
                        <h2 className="title is-4">Route</h2>
                        {earlier.map(({ hash, chainType, what, result }) => {
                            const chain = getBridgeEvmChain(chainType);
                            return (
                                <div
                                    className="notification is-warning"
                                    key={hash}
                                >
                                    <p>
                                        This tab sent{" "}
                                        {what === "approval" ? "an" : "a"}{" "}
                                        {what} on {chain.name}{" "}
                                        {EARLIER_RESULT[result] ??
                                            "and has not seen its result. Check it before you bridge again:"}{" "}
                                        <a
                                            href={`${chain.explorerUrl}/tx/${hash}`}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            {hash}
                                        </a>
                                    </p>
                                    <button
                                        type="button"
                                        className="button is-small"
                                        onClick={() => {
                                            // This button goes away.
                                            focusInPlace(directionRef.current);
                                            forgetPendingBridge(hash);
                                        }}
                                    >
                                        Dismiss
                                    </button>
                                </div>
                            );
                        })}
                        <div className="bridge-direction">
                            <button
                                type="button"
                                ref={directionRef}
                                className={
                                    direction === "into" ? "is-active" : ""
                                }
                                onClick={() => setDirection("into")}
                            >
                                Into VinuChain
                            </button>
                            <button
                                type="button"
                                className={
                                    direction === "out" ? "is-active" : ""
                                }
                                onClick={() => setDirection("out")}
                            >
                                Out of VinuChain
                            </button>
                        </div>

                        <label className="field">
                            <span className="label">Token</span>
                            <span className="select is-fullwidth">
                                <select
                                    value={selectedTokenKey}
                                    onChange={(event) =>
                                        setSelectedTokenKey(event.target.value)
                                    }
                                >
                                    {tokenOptions.map((option) => (
                                        <option
                                            value={option.key}
                                            key={option.key}
                                        >
                                            {option.symbol} -{" "}
                                            {option.routeCount} routes
                                        </option>
                                    ))}
                                </select>
                            </span>
                        </label>

                        <label className="field">
                            <span className="label">Network</span>
                            <span className="select is-fullwidth">
                                <select
                                    value={selectedRoute?.id || ""}
                                    onChange={(event) =>
                                        setSelectedRouteId(event.target.value)
                                    }
                                >
                                    {tokenRoutes.map((route) => (
                                        <option value={route.id} key={route.id}>
                                            {route.fromChain.chainName} to{" "}
                                            {route.toChain.chainName}
                                        </option>
                                    ))}
                                </select>
                            </span>
                        </label>

                        <label className="field">
                            <span className="label">Amount</span>
                            <input
                                className="input"
                                value={amount}
                                onChange={(event) =>
                                    setAmount(event.target.value)
                                }
                                placeholder="0.0"
                                inputMode="decimal"
                            />
                        </label>

                        <label className="field">
                            <span className="label">Destination address</span>
                            <input
                                className="input"
                                value={destination}
                                onChange={(event) =>
                                    setDestination(event.target.value)
                                }
                                placeholder={
                                    selectedRoute?.targetNeedsCustomAddress
                                        ? "Destination account"
                                        : "0x..."
                                }
                            />
                        </label>

                        <p
                            ref={routeStatus}
                            tabIndex={-1}
                            className={
                                canSign
                                    ? "notification is-success"
                                    : "notification is-warning"
                            }
                        >
                            {walletProvider ? (
                                <span className="is-sr-only">
                                    Wallet connected.{" "}
                                </span>
                            ) : null}
                            {routeDescription(selectedRoute, canSign)}
                        </p>

                        {!walletProvider ? (
                            <div className="bridge-wallet-inline">
                                <WalletButton focusAfter={routeStatus} />
                            </div>
                        ) : (
                            <></>
                        )}

                        <button
                            type="button"
                            className="button is-black bridge-primary"
                            disabled={!selectedRoute || busy}
                            onClick={handlePrimaryAction}
                        >
                            {primaryLabel}
                        </button>
                        <a
                            href={WANBRIDGE_WEB_URL}
                            target="_blank"
                            rel="noreferrer"
                            className="bridge-official-link"
                        >
                            Continue in the official WanBridge app
                        </a>
                        {actionMessage ? (
                            <p className="notification is-info">
                                {actionMessage}
                            </p>
                        ) : (
                            <></>
                        )}
                    </div>

                    <aside className="bridge-panel">
                        <h2 className="title is-4">Quota and fee</h2>
                        {quotaLoading ? (
                            <p>Loading quota/fee...</p>
                        ) : quotaError ? (
                            <p className="notification is-danger">
                                {quotaError}
                            </p>
                        ) : !selectedRoute || !quota ? (
                            <p>Select a live WanBridge route.</p>
                        ) : routeUnavailable ? (
                            <p className="notification is-danger">
                                This WanBridge route is unavailable right now.
                            </p>
                        ) : (
                            <div className="bridge-metrics">
                                <div>
                                    <span>Minimum</span>
                                    <strong>
                                        {formatRawTokenAmount(
                                            quota.minQuota,
                                            quotaTokenDecimals
                                        )}{" "}
                                        {selectedRoute.fromToken.symbol}
                                    </strong>
                                </div>
                                <div>
                                    <span>Maximum</span>
                                    <strong>
                                        {formatRawTokenAmount(
                                            quota.maxQuota,
                                            quotaTokenDecimals
                                        )}{" "}
                                        {selectedRoute.fromToken.symbol}
                                    </strong>
                                </div>
                                <div>
                                    <span>Network fee</span>
                                    <strong>
                                        {feeLabel(
                                            quota.networkFee,
                                            nativeFeeDecimals,
                                            nativeFeeSymbol
                                        )}
                                    </strong>
                                </div>
                                <div>
                                    <span>Operation fee</span>
                                    <strong>
                                        {feeLabel(
                                            quota.operationFee,
                                            quotaTokenDecimals,
                                            selectedRoute.fromToken.symbol,
                                            quotaRawAmount
                                        )}
                                    </strong>
                                </div>
                            </div>
                        )}

                        <div className="bridge-preview">
                            <h3 className="title is-5">Transaction preview</h3>
                            <p>
                                {selectedToken
                                    ? `${selectedToken.symbol} through ${
                                          selectedRoute?.remoteChain
                                              .chainName || "WanBridge"
                                      }`
                                    : "Choose a token to preview the route."}
                            </p>
                            {lastTx ? (
                                <dl>
                                    <dt>Receive amount</dt>
                                    <dd>{lastTx.receiveAmount || "Pending"}</dd>
                                    <dt>Bridge tx target</dt>
                                    <dd>{lastTx.tx?.to || "Pending"}</dd>
                                    {lastSubmission ? (
                                        <>
                                            <dt>Source chain transaction</dt>
                                            <dd>
                                                <a
                                                    href={`${lastSubmission.explorerUrl}/tx/${lastSubmission.hash}`}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                >
                                                    {lastSubmission.hash}
                                                </a>
                                            </dd>
                                            <dt>
                                                Delivery on{" "}
                                                {lastSubmission.toChainName}
                                            </dt>
                                            <dd>
                                                Pending - WanBridge delivers
                                                after the source transaction
                                                confirms.
                                            </dd>
                                        </>
                                    ) : (
                                        <></>
                                    )}
                                </dl>
                            ) : (
                                <p>
                                    A preview appears after WanBridge creates a
                                    transaction.
                                </p>
                            )}
                        </div>
                    </aside>
                </section>
            </main>
        </div>
    );
}
