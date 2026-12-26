import React from "react";

import BuyButton from "./BuyButton";
import FulfillabilityInfo, { ListingStatus } from "./FulfillabilityInfo";
import EditButton from "./EditButton";
import Listing from "./Listing";

import ListButton from "./ListButton";
import DelistButton from "./DelistButton";
import Address from "../components/Address";

import Skeleton from "react-loading-skeleton";
import "react-loading-skeleton/dist/skeleton.css";

import { tokenAddressToId } from "../common/user";

export default function Listings({
    nftType,
    walletProvider,
    id,
    listingGroups,
    walletAddress,
    userBalance,
    userAvailableAmount,
    retryListings,
    retryingListings,
    onUpdate,
}) {
    const userListingGroup = () =>
        listingGroups
            ? listingGroups.find((group) => group.seller === walletAddress)
            : null;
    const otherListingGroups = () =>
        listingGroups
            ? listingGroups.filter((group) => group.seller !== walletAddress)
            : null;

    return (
        <div role="region" aria-label="Listings" tabIndex={-1}>
            {(retryListings || retryingListings) && (
                <ListingStatus retryListings={retryListings} />
            )}
            {userBalance ? (
                <ListButton
                    nftType={nftType}
                    id={id}
                    userBalance={userBalance}
                    userAvailableAmount={userAvailableAmount()}
                    retryListings={retryListings}
                    onUpdate={onUpdate}
                    walletAddress={walletAddress}
                />
            ) : (
                <></>
            )}
            <div>
                {userListingGroup() ? (
                    <div>
                        <h4 className="title is-4 m-0 mt-2">Your Listings</h4>
                        <div>
                            <FulfillabilityInfo group={userListingGroup()} />
                            {userListingGroup().listings.map((listing) => (
                                <div key={listing.id}>
                                    <Listing
                                        price={listing.price}
                                        amount={listing.amount}
                                        paymentToken={
                                            tokenAddressToId[
                                                listing.paymentToken
                                            ]
                                        }
                                    >
                                        <div
                                            className="is-flex is-justify-content-center mt-2"
                                            style={{ width: "100%" }}
                                        >
                                            <EditButton
                                                nftType={nftType}
                                                nftId={id}
                                                listingId={listing.id}
                                                balance={userBalance}
                                                onUpdate={onUpdate}
                                                oldAmount={listing.amount}
                                                oldPrice={listing.price}
                                                paymentToken={
                                                    tokenAddressToId[
                                                        listing.paymentToken
                                                    ]
                                                }
                                                availableAmount={userAvailableAmount(
                                                    listing.amount
                                                )}
                                                retryListings={retryListings}
                                            />
                                            <DelistButton
                                                nftType={nftType}
                                                nftId={id}
                                                listingId={listing.id}
                                                onUpdate={onUpdate}
                                            />
                                        </div>
                                    </Listing>
                                    <hr />
                                </div>
                            ))}
                        </div>
                    </div>
                ) : (
                    <></>
                )}
                <h4 className="title is-4 mt-2">
                    {userListingGroup() ? "Other Listings" : "Listings"}
                </h4>
                {otherListingGroups() !== null ? (
                    otherListingGroups().length > 0 ? (
                        otherListingGroups().map((group, index) => (
                            <div
                                key={"group" + index}
                                className="block p-2 pb-5"
                                style={{
                                    border: "1px #eee solid",
                                    borderRadius: "0.5em",
                                }}
                            >
                                <p className="is-size-7">SELLER</p>
                                <p>
                                    <Address
                                        address={group.seller}
                                        shorten
                                        nChar={8}
                                    />
                                </p>
                                <FulfillabilityInfo group={group} />

                                <div>
                                    {group.listings.map((listing) => (
                                        <div key={listing.id}>
                                            <hr />
                                            <Listing
                                                price={listing.price}
                                                amount={listing.amount}
                                                paymentToken={
                                                    tokenAddressToId[
                                                        listing.paymentToken
                                                    ]
                                                }
                                            >
                                                {walletProvider ? (
                                                    <BuyButton
                                                        nftType={nftType}
                                                        nftId={id}
                                                        listingId={listing.id}
                                                        price={listing.price}
                                                        paymentToken={
                                                            tokenAddressToId[
                                                                listing.paymentToken.toLowerCase()
                                                            ]
                                                        }
                                                        maxAmount={
                                                            listing.amount
                                                        }
                                                        sellerBalance={
                                                            group.sellerBalance
                                                        }
                                                        onUpdate={onUpdate}
                                                    />
                                                ) : (
                                                    <button
                                                        className="button is-black"
                                                        disabled
                                                    >
                                                        Connect wallet to buy
                                                    </button>
                                                )}
                                            </Listing>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        ))
                    ) : retryListings || retryingListings ? null : (
                        <p>No listings.</p>
                    )
                ) : (
                    <Skeleton height={180} />
                )}
            </div>
        </div>
    );
}
