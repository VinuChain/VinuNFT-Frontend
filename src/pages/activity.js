import React, { useEffect, useMemo, useState } from "react";
import { Helmet } from "react-helmet";
import { Header } from "../components";
import StandardErrorDisplay from "../components/StandardErrorDisplay";

import config from "../config";
import { v1 } from "../common/abi";

import { defaultReadProvider } from "../common/provider";
import { ethers } from "ethers";
import { readHead } from "../common/eventScan";
import { getAllEvents, parseHistory, scanToHead } from "../common/history";
import { formatError } from "../common/error";
import { coverageSentence } from "../common/utils";
import NFTHistory from "../components/NFTHistory";

export default function Activity() {
    const [events, setEvents] = useState(null);
    // The scan had no error handling at all: a failed RPC left `events` null
    // forever, and NFTHistory renders null as a skeleton — a page that looks
    // like it is still loading, permanently, with nothing to retry.
    const [error, setError] = useState(null);
    // The feed scans to the head at query time, so the head has moved by the
    // time it renders. Both blocks are read, so the lag shown is measured
    // rather than assumed to be zero.
    const [coverage, setCoverage] = useState(null);

    const queryEvents = async () => {
        setError(null);
        setEvents(null);
        setCoverage(null);

        const textNftContract = new ethers.Contract(
            config.contractAddresses.v1.text,
            v1.text,
            defaultReadProvider
        );

        const imageNftContract = new ethers.Contract(
            config.contractAddresses.v1.image,
            v1.image,
            defaultReadProvider
        );

        const marketplaceContract = new ethers.Contract(
            config.contractAddresses.v1.marketplace,
            v1.marketplace,
            defaultReadProvider
        );
        const firstMarketplaceBlock = config.firstBlocks.v1.marketplace;

        try {
            const headBlock = await scanToHead([
                {
                    contract: marketplaceContract,
                    fromBlock: firstMarketplaceBlock,
                },
                {
                    contract: textNftContract,
                    fromBlock: config.firstBlocks.v1.text,
                },
                {
                    contract: imageNftContract,
                    fromBlock: config.firstBlocks.v1.image,
                },
            ]);
            const textEvents = await getAllEvents(
                textNftContract,
                marketplaceContract,
                config.firstBlocks.v1.text,
                firstMarketplaceBlock,
                headBlock
            );

            const imageEvents = await getAllEvents(
                imageNftContract,
                marketplaceContract,
                config.firstBlocks.v1.image,
                firstMarketplaceBlock,
                headBlock
            );

            const allEvents = [];

            for (const event of textEvents) {
                allEvents.push({ ...event, nftType: "text" });
            }
            for (const event of imageEvents) {
                allEvents.push({ ...event, nftType: "image" });
            }

            allEvents.sort((a, b) => a.blockNumber - b.blockNumber);

            setEvents(allEvents);
            // The feed is complete without this read, which only says how old
            // it is, so its failure leaves the lag unknown and nothing else.
            const newHead = await readHead(defaultReadProvider).catch(
                () => null
            );
            setCoverage({
                scannedThrough: headBlock,
                lag: newHead === null ? null : Math.max(0, newHead - headBlock),
            });
        } catch (e) {
            // Naming the failure is the point: an empty feed and an unreachable
            // node look identical, and only one of them is worth retrying.
            setError(formatError(e));
        }
    };

    useEffect(() => {
        queryEvents();
    }, []);

    // One array per scan: NFTHistory reads its block times when it changes.
    const history = useMemo(() => parseHistory(events), [events]);

    return (
        <>
            <Helmet>
                <title>Activity - VinuNFT</title>
            </Helmet>
            <Header />
            <StandardErrorDisplay />
            <div className="is-flex is-justify-content-center">
                <div
                    className="px-6 is-flex is-flex-direction-column is-justify-content-center"
                    style={{ maxWidth: "100ch", minWidth: "50vw" }}
                >
                    <h1 className="title has-text-centered">Recent Activity</h1>
                    <p className="has-text-centered nft-index-coverage">
                        {error
                            ? "Scan failed - activity coverage is unknown"
                            : coverageSentence(
                                  "every mint, transfer, listing and sale",
                                  coverage?.scannedThrough ?? null,
                                  coverage?.lag
                              )}
                    </p>
                    {error ? (
                        <div className="has-text-centered">
                            <p className="nft-scan-error">
                                Activity could not be loaded: {error}
                            </p>
                            <button
                                className="button is-small"
                                onClick={queryEvents}
                            >
                                Retry
                            </button>
                        </div>
                    ) : (
                        <NFTHistory history={history} />
                    )}
                </div>
            </div>
        </>
    );
}
