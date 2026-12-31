import React, { useState } from "react";
import config from "../config";
import { ethers } from "ethers";
import { v1 } from "../common/abi";
import { useSetRecoilState } from "recoil";
import { asReadError, formatError, standardErrorState } from "../common/error";
import { tokenAddressToId } from "../common/user";

import { currentWalletProvider, useWalletProvider } from "../common/provider";

import BuyModal from "./BuyModal";
import { requireVinuChain } from "../common/sendGuard";
import { useTransactionHelper } from "../common/transaction_status";
import { parseTokenAmount } from "../common/utils";

export default function BuyButton({
    nftType,
    nftId,
    listingId,
    price,
    paymentToken,
    maxAmount,
    sellerBalance,
    onUpdate,
}) {
    const nftAddress = config.contractAddresses.v1[nftType];
    const marketplaceAddress = config.contractAddresses.v1.marketplace;
    const marketplaceABI = v1.marketplace;

    const [walletProvider] = useWalletProvider();
    const active = React.useRef(true);
    React.useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, []);
    const current = () =>
        active.current && currentWalletProvider() === walletProvider;
    const setStandardError = useSetRecoilState(standardErrorState);

    const handleTransaction = useTransactionHelper();

    const [buyModalOpen, setBuyModalOpen] = useState(false);

    const buy = async (amount, buyer) => {
        if (amount === null) {
            setStandardError("Please enter an amount.");
            return;
        }

        if (!nftId) {
            setStandardError("Could not determine the ID of the NFT.");
            return;
        }
        if (!walletProvider) {
            setStandardError("Please connect a wallet.");
            return;
        }

        setStandardError(null);

        const contract = new ethers.Contract(
            marketplaceAddress,
            marketplaceABI,
            walletProvider
        );
        const contractWithSigner = contract.connect(walletProvider.getSigner());

        const parsedPrice = parseTokenAmount(price, paymentToken);

        // Re-read the listing the buyer is actually about to pay for. The
        // price, quantity and the seller's approval on screen are a snapshot
        // that anyone can invalidate between render and signature; this
        // narrows that window and, more importantly, replaces an opaque
        // revert with a reason. The contract's expected-price argument
        // remains the real protection.
        let listingInfo;
        let sellerApproved;
        try {
            await requireVinuChain(walletProvider);
            listingInfo = await contract.getListing(
                nftAddress,
                nftId,
                listingId
            );
            if (!current()) return;
            const nftContract = new ethers.Contract(
                nftAddress,
                v1[nftType],
                walletProvider
            );
            sellerApproved = await nftContract.isApprovedForAll(
                listingInfo.seller,
                marketplaceAddress
            );
            if (!current()) return;
        } catch (e) {
            if (!current()) return;
            setStandardError(
                asReadError(
                    `Could not check the listing before buying: ${formatError(
                        e
                    )}`
                )
            );
            return;
        }

        if (listingInfo.seller === ethers.constants.AddressZero) {
            setStandardError(
                "This listing is no longer available. Refresh and try again."
            );
            return;
        }
        if (
            tokenAddressToId[listingInfo.paymentToken] !== paymentToken ||
            !listingInfo.price.eq(parsedPrice)
        ) {
            setStandardError(
                "The price of this listing changed. Refresh to see the current price."
            );
            return;
        }
        const amountText = String(amount);
        if (listingInfo.amount.lt(amountText)) {
            setStandardError(
                `Only ${listingInfo.amount.toString()} of this listing is left. Refresh and try again.`
            );
            return;
        }
        if (!sellerApproved) {
            setStandardError(
                "The seller has withdrawn the marketplace's permission to move these tokens, so this listing cannot be filled."
            );
            return;
        }

        const transactionFunction = async () =>
            await contractWithSigner.buyToken(
                nftAddress,
                nftId,
                listingId,
                amountText,
                parsedPrice,
                { from: buyer }
            );
        const { success } = await handleTransaction(
            transactionFunction,
            `Buy NFTs #${nftId}`
        );
        if (success && onUpdate) {
            onUpdate();
        }
    };

    return (
        <div>
            <button
                className="button is-black"
                disabled={!sellerBalance}
                onClick={() => setBuyModalOpen(true)}
            >
                Buy
            </button>
            <BuyModal
                nftType={nftType}
                nftId={nftId}
                isOpen={buyModalOpen}
                setIsOpen={setBuyModalOpen}
                onClose={buy}
                maxAmount={maxAmount}
                sellerBalance={sellerBalance}
                price={price}
                paymentToken={paymentToken}
            />
        </div>
    );
}
