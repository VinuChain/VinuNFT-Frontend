import React, { useEffect, useState } from "react";
import { ethers } from "ethers";
import { useReadProvider } from "../common/provider";
import config from "../config";
import { v1 } from "../common/abi";
import TypeTag from "./TypeTag";
import { useRecoilState } from "recoil";
import {
    asReadError,
    formatError,
    isTokenExistenceError,
    standardErrorState,
} from "../common/error";
import HTMLViewer from "./HTMLViewer";
import MarkdownViewer from "./MarkdownViewer";
import Address from "./Address";
import RoutingLink from "./RoutingLink";
import Skeleton from "react-loading-skeleton";
import "react-loading-skeleton/dist/skeleton.css";
import { fetchTokenMetadata, getTokenContent } from "../common/nftInfo";
import { contentDecision } from "../common/contentPolicy";
import ContentNotice from "./ContentNotice";

const styles = {
    card: {
        width: "52ch",
        maxWidth: "90%",
    },
    cardPreview: {
        height: "20ch",
        overflow: "hidden",
        padding: "3ch",
        position: "relative",
    },
    cardShadow: {
        boxShadow: "inset 0 -2em 2em -3em gray",
        position: "absolute",
        top: "0",
        left: "0",
        width: "100%",
        height: "20ch",
    },
};

export default function NFTCard({ id, type }) {
    const [tokenURI, setTokenURI] = useState(null);
    const [tokenData, setTokenData] = useState(null);
    const [tokenAuthor, setTokenAuthor] = useState(null);
    // "Not read yet" and "no author" are both a null author, and the policy
    // has to tell them apart before it can let any media load.
    const [authorRead, setAuthorRead] = useState(false);
    const [readProvider] = useReadProvider();
    const [tokenType, setTokenType] = useState(null);
    const [tokenContent, setTokenContent] = useState(null);
    const [exists, setExists] = useState(true);
    // A card lives in a grid: one token whose media is gone must state its own
    // failure rather than take over the page-level error banner for all of them.
    const [mediaError, setMediaError] = useState(null);
    const [creatorError, setCreatorError] = useState(null);
    const previewError = creatorError
        ? "Creator unavailable, media not checked"
        : mediaError;
    const [_, setStandardError] = useRecoilState(standardErrorState);

    const contractAddress = config.contractAddresses.v1[type];
    const contractABI = v1[type];

    // From the card's own props and the on-chain author, never from metadata.
    // `contentHidden` is a tri-state: null until the author read has landed,
    // and the media gate below waits for a real decision.
    const { status: policyStatus, hidden: contentHidden } = contentDecision(
        { nftType: type, tokenId: id, addresses: [tokenAuthor] },
        { creatorKnown: authorRead }
    );

    // Both contract reads belong to this card and reader. A removed card
    // must not report a late failure in the next account's shared banner.
    const cardReads = React.useRef(0);
    const queryTokenURI = async () => {
        if (!id) return;
        const read = cardReads.current;

        const contract = new ethers.Contract(
            contractAddress,
            contractABI,
            readProvider
        );

        try {
            const tURI = await contract.uri(id);
            if (read === cardReads.current) setTokenURI(tURI);
        } catch (e) {
            if (read !== cardReads.current) return;
            if (isTokenExistenceError(e)) {
                setExists(false);
            } else {
                console.log(e);
                setStandardError(asReadError(formatError(e)));
            }
        }
    };

    const queryTokenAuthor = async () => {
        if (!id) return;
        const read = cardReads.current;

        const contract = new ethers.Contract(
            contractAddress,
            contractABI,
            readProvider
        );

        try {
            const author = await contract.authorOf(id);
            if (read !== cardReads.current) return;
            setTokenAuthor(author);
            if (creatorError) {
                setCreatorError(null);
                setStandardError((message) =>
                    message === creatorError ? null : message
                );
            }
            // Only on a read that landed. A failed one leaves the decision
            // open: an unknown creator is not a creator no entry names, and
            // treating it as one lets a flaky RPC response fetch media that
            // creator-scoped suppression exists to keep off this page.
            setAuthorRead(true);
        } catch (e) {
            if (read !== cardReads.current) return;
            // Cleared with the author it could not read, so the invariant
            // holds here and not only in the effect that starts the read.
            setAuthorRead(false);
            if (isTokenExistenceError(e)) {
                setExists(false);
            } else {
                console.log(e);
                // Other cards and URI reads can report the same RPC error.
                // A successful creator retry clears only this card's message.
                const message = `Could not read the creator of ${type} NFT #${id}. ${formatError(
                    e
                )}`;
                setCreatorError(message);
                setStandardError(asReadError(message));
            }
        }
    };

    const queryTokenData = async () => {
        if (!tokenURI) return;

        try {
            const result = await fetchTokenMetadata(tokenURI);
            setTokenData(result.metadata);
        } catch (e) {
            console.log(e);
            setMediaError("Metadata unavailable");
        }
    };

    const queryTokenContent = async () => {
        if (!type || !tokenData) return;
        // Suppressed media is not fetched at all, not fetched and then hidden.
        // `!== false` and not a falsy check: while the creator read is still in
        // flight the policy has decided nothing, and undecided is not consent.
        // The effect below re-runs this the moment it becomes a decision.
        if (contentHidden !== false) return;
        try {
            const newTokenContent = await getTokenContent(type, tokenData);
            if (newTokenContent.exists) {
                setTokenContent(newTokenContent.content);
                setTokenType(newTokenContent.tokenType);
            } else {
                setMediaError("No media");
            }
        } catch (e) {
            console.log(e);
            setMediaError("Media unavailable");
        }
    };

    useEffect(() => {
        setExists(true);
        // Keep media gated until this card's own author read succeeds.
        setAuthorRead(false);
        queryTokenURI();
        queryTokenAuthor();
        return () => {
            cardReads.current++;
        };
    }, [id, type, readProvider]);
    useEffect(() => {
        queryTokenData();
    }, [tokenURI]);
    // Keyed on the tri-state scalar, never on `policyStatus`: that is a fresh
    // object every render and would loop.
    useEffect(() => {
        queryTokenContent();
    }, [tokenData, contentHidden]);

    const effectiveTokenAuthor = tokenAuthor || null;
    // The title and the link's name. A hidden token's own name is in neither.
    const tokenLabel =
        (!contentHidden && tokenData?.name) || `${type} NFT #${id}`;
    const imageAltText = `${tokenLabel} image preview`;

    if (!exists) {
        return <></>;
    }

    return (
        <div className="card m-3" style={styles.card}>
            <div style={styles.cardPreview}>
                {policyStatus ? (
                    <ContentNotice status={policyStatus} compact />
                ) : previewError ? (
                    <p className="nft-media-unavailable nft-muted">
                        {previewError}
                    </p>
                ) : type === "image" ? (
                    <img
                        src={tokenContent}
                        alt={imageAltText}
                        style={{ objectFit: "contain", width: "100%" }}
                    />
                ) : tokenType && tokenContent !== null ? (
                    tokenType == "text/html" ? (
                        <HTMLViewer
                            source={tokenContent}
                            title={`Preview of ${tokenLabel}`}
                        />
                    ) : tokenType == "text/markdown" ? (
                        <MarkdownViewer
                            source={tokenContent}
                            title={`Preview of ${tokenLabel}`}
                        />
                    ) : (
                        <pre
                            className="nft-plain"
                            style={{ overflow: "hidden" }}
                        >
                            {tokenContent}
                        </pre>
                    )
                ) : (
                    <Skeleton count={10} />
                )}
            </div>
            <div style={styles.cardShadow}></div>
            <div className="card-content">
                <div className="media">
                    <div className="media-content">
                        <p className="title is-4 mb-0">
                            {/* Its ::after covers the whole card (globals.css),
                                so the preview frame stays outside the link. */}
                            <RoutingLink
                                className="nft-card__title"
                                href={`/nft/?type=${type}&id=${id}`}
                                aria-label={`View ${tokenLabel}`}
                            >
                                {contentHidden || tokenData || previewError ? (
                                    tokenLabel
                                ) : (
                                    <Skeleton />
                                )}
                            </RoutingLink>
                        </p>
                        <span className="subtitle is-6 mt-0 nft-card__author">
                            {effectiveTokenAuthor !== null ? (
                                <span>
                                    by{" "}
                                    <Address
                                        address={effectiveTokenAuthor}
                                        shorten
                                        nChar={8}
                                        disableLink
                                    />
                                </span>
                            ) : (
                                <Skeleton />
                            )}
                        </span>
                    </div>
                </div>

                <div className="content is-italic nft-card__description">
                    {contentHidden ? (
                        ""
                    ) : tokenData ? (
                        tokenData.description ?? ""
                    ) : previewError ? (
                        ""
                    ) : (
                        <Skeleton />
                    )}
                </div>
                <div className="has-text-right nft-card__type">
                    <TypeTag
                        type={type === "image" ? "image" : tokenData?.text_uri}
                        isUri={true}
                    />
                </div>
            </div>
        </div>
    );
}
