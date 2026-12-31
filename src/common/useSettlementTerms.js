import { useEffect, useState } from "react";
import { ethers } from "ethers";
import config from "../config";
import { currentReadProvider, defaultReadProvider } from "./provider";
import { withTimeout } from "./wrap";

/** Both rates, through `provider`. Null once the read `isStale`. */
async function readTerms(provider, nftType, nftId, isStale) {
    const { marketplace, [nftType]: nftAddress } = config.contractAddresses.v1;
    const fee = await withTimeout(
        new ethers.Contract(
            marketplace,
            ["function platformFeePercentage() view returns (uint16)"],
            provider
        ).platformFeePercentage()
    );
    if (isStale()) return null;
    // Quoted against a round denominator, so the rate can be applied to any
    // total. The contract quotes it against what is left after the platform fee
    // when a sale settles.
    const [royaltyReceiver, quoted] = await withTimeout(
        new ethers.Contract(
            nftAddress,
            [
                "function royaltyInfo(uint256,uint256) view returns (address,uint256)",
            ],
            provider
        ).royaltyInfo(nftId, 10000)
    );
    return {
        platformFeeBps: Number(fee),
        royaltyBps: Number(quoted),
        royaltyReceiver,
    };
}

/**
 * The fee and royalty rates a sale of this NFT is split by, read from the
 * contracts that perform the split.
 *
 * They are read while `isOpen` only, and again each time it opens. `terms` is
 * null until then, so an earlier opening's rates never pass for current ones.
 * `status` says how the read is going, for a screen reader. It is empty when it
 * failed, because the dialogs show an alert for that.
 */
export function useSettlementTerms({ isOpen, nftType, nftId }) {
    const [attempt, setAttempt] = useState(0);
    const wanted =
        isOpen && nftType && nftId !== undefined && nftId !== null
            ? `${nftType}/${nftId}/${attempt}`
            : null;
    // A new object for every opening and retry. It is replaced while drawing,
    // not in an effect: a dialog reopened at once is drawn before an effect's
    // update, and would show the rates of the opening before.
    const [opening, setOpening] = useState({ wanted });
    if (opening.wanted !== wanted) setOpening({ wanted });
    const [read, setRead] = useState(null);

    useEffect(() => {
        if (!opening.wanted) return undefined;
        let stale = false;
        (async () => {
            const isStale = () => stale;
            // The page can be on the wallet's node because the public one is out.
            const terms = await readTerms(
                defaultReadProvider,
                nftType,
                nftId,
                isStale
            ).catch((error) => {
                const reader = currentReadProvider();
                if (stale || reader === defaultReadProvider) throw error;
                return readTerms(reader, nftType, nftId, isStale);
            });
            if (!stale) setRead({ opening, terms, failed: false });
        })().catch(() => {
            if (!stale) setRead({ opening, terms: null, failed: true });
        });
        return () => {
            stale = true;
        };
    }, [opening]);

    const { terms, failed } =
        read?.opening === opening ? read : { terms: null, failed: false };
    return {
        terms,
        failed,
        status: failed
            ? ""
            : terms
            ? "The platform fee and creator royalty are loaded."
            : "Checking the platform fee and creator royalty.",
        retry: () => setAttempt((count) => count + 1),
    };
}
