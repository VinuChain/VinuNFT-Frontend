import React, { useEffect, useRef, useState } from "react";
import { useReadProvider, useWalletProvider } from "../common/provider";
import { NFTCard } from "../components";
import InfiniteScroll from "react-infinite-scroll-component";
import config from "../config";
import { v1 } from "../common/abi";
import { ethers } from "ethers";
import { Header } from "../components";
import { Helmet } from "react-helmet";
import { useRecoilState } from "recoil";
import { asReadError, formatError, standardErrorState } from "../common/error";
import { useReturnFocus } from "../common/returnFocus";
import StandardErrorDisplay from "../components/StandardErrorDisplay";

import "bulma/css/bulma.min.css";
import "bulma-extensions/dist/css/bulma-extensions.min.css";
import "../styles/globals.css";

export default function Vault() {
    const [walletProvider] = useWalletProvider();
    const [readProvider] = useReadProvider(walletProvider);
    const [session, setSession] = useState(null);
    const [, setStandardError] = useRecoilState(standardErrorState);
    const [limit, setLimit] = useState(20);
    const [attempt, setAttempt] = useState(0);
    const [failed, setFailed] = useState(false);
    const ownershipError = useRef(null);
    const retryButton = useReturnFocus();
    const clearOwnershipError = () => {
        const previous = ownershipError.current;
        if (previous == null) return;
        ownershipError.current = null;
        setStandardError((message) => (message === previous ? null : message));
    };
    const retry = () => {
        clearOwnershipError();
        setFailed(false);
        if (!current) setAttempt((n) => n + 1);
    };
    const fail = (error) => {
        setFailed(true);
        // A card can report the very same RPC error after this one. Give
        // ownership failures their own context in the shared banner.
        ownershipError.current = `Could not check ownership. ${formatError(
            error
        )}`;
        setStandardError(asReadError(ownershipError.current));
    };
    const current =
        session &&
        session.walletProvider === walletProvider &&
        session.readProvider === readProvider
            ? session
            : null;
    const filteredNfts = current?.cards ?? [];
    const hasMore = !current?.done;

    useEffect(() => {
        setSession(null);
        setFailed(false);
        setLimit(20);
        if (!walletProvider || !readProvider) return;
        let active = true;
        async function start() {
            try {
                const address = await walletProvider.getSigner().getAddress();
                if (!active) return;
                const collections = await Promise.all(
                    ["text", "image"].map(async (type) => {
                        const contract = new ethers.Contract(
                            config.contractAddresses.v1[type],
                            v1[type],
                            readProvider
                        );
                        const last = await contract.lastTokenId();
                        return { type, contract, last: last.toNumber() };
                    })
                );
                if (active)
                    setSession({
                        walletProvider,
                        readProvider,
                        address,
                        collections,
                        offset: 0,
                        cards: [],
                    });
            } catch (error) {
                if (active) fail(error);
            }
        }
        start();
        return () => {
            active = false;
            clearOwnershipError();
        };
    }, [walletProvider, readProvider, attempt]);

    // Scrolling can raise the limit while a sparse batch is in flight. Keep
    // that batch running until the session changes or it returns its cards.
    const needsBatch =
        !failed && current && !current.done && current.cards.length < limit;
    useEffect(() => {
        if (!needsBatch) return;
        let active = true;
        const { collections, offset, address } = current;
        const end = offset + 20;
        const batch = [];
        for (let index = offset; index < end; index++) {
            for (const { type, contract, last } of collections) {
                const id = last - index;
                if (id > 0)
                    batch.push(
                        contract
                            .balanceOf(address, id)
                            .then((balance) =>
                                balance.gt(0) ? [type, id] : null
                            )
                    );
            }
        }
        Promise.all(batch).then(
            (results) => {
                if (!active) return;
                setSession({
                    ...current,
                    offset: end,
                    done: collections.every(({ last }) => end >= last),
                    cards: [...current.cards, ...results.filter(Boolean)],
                });
            },
            (error) => {
                if (active) fail(error);
            }
        );
        return () => {
            active = false;
        };
    }, [current, needsBatch]);

    return (
        <div>
            <Helmet>
                <title>Vault - VinuNFT</title>
            </Helmet>
            <Header />
            <StandardErrorDisplay />
            <div className="columns m-4">
                <div
                    role="region"
                    aria-label="Owned NFTs"
                    tabIndex={-1}
                    className="column"
                >
                    <h1 className="title has-text-centered">Owned NFTs</h1>
                    {!walletProvider ? (
                        <p className="has-text-centered">
                            Connect a wallet to view owned NFTs
                        </p>
                    ) : !readProvider ? (
                        <p>Checking wallet network…</p>
                    ) : !current ? (
                        !failed && <p>Loading...</p>
                    ) : (
                        <InfiniteScroll
                            dataLength={filteredNfts.length}
                            next={() => setLimit(filteredNfts.length + 20)}
                            hasMore={hasMore}
                            loader={!failed && <h4>Loading...</h4>}
                            endMessage={
                                <p style={{ textAlign: "center" }}>
                                    <b>That's all folks!</b>
                                </p>
                            }
                        >
                            <div
                                className="is-flex is-flex-direction-row is-flex-wrap-wrap"
                                style={{
                                    display: "flex",
                                    flexDirection: "column",
                                    justifyContent: "center",
                                }}
                            >
                                {filteredNfts.map(([type, id]) => (
                                    <NFTCard
                                        id={id}
                                        key={type + "-" + id}
                                        type={type}
                                    />
                                ))}
                            </div>
                        </InfiniteScroll>
                    )}
                    {walletProvider && failed && (
                        <button
                            ref={retryButton}
                            type="button"
                            className="button"
                            onClick={retry}
                        >
                            Check ownership again
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}
