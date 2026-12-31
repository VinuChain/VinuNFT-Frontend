import React from "react";

import BuyButton from "./BuyButton";
import FulfillabilityInfo, { ListingStatus } from "./FulfillabilityInfo";
import EditButton, { ListingEditor } from "./EditButton";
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
    listingAt,
    hasUnsupported,
    walletAddress,
    userBalance,
    userAvailableAmount,
    retryListings,
    retryingListings,
    onUpdate,
}) {
    // The draft outlives a missing row during a retry. Never carry it to
    // a different wallet, or release a reservation from a different row.
    const [editing, setEditing] = React.useState(null);
    React.useEffect(() => {
        setEditing(null);
    }, [walletProvider, walletAddress]);
    const selected = editing?.seller === walletAddress ? editing : null;
    const userListingGroup = () =>
        listingGroups
            ? listingGroups.find((group) => group.seller === walletAddress)
            : null;
    const otherListingGroups = () =>
        listingGroups
            ? listingGroups.filter((group) => group.seller !== walletAddress)
            : null;
    // Only a raw row or a confirmed count can change the status of the
    // open offer. An unread row leaves the last confirmed status intact.
    const latest = selected && listingAt(selected.id);
    const removed =
        selected &&
        (latest === undefined
            ? selected.removed === true
            : latest?.seller !== selected.seller ||
              latest?.paymentToken !== selected.paymentToken);
    React.useEffect(() => {
        if (latest === undefined) return;
        if (removed) {
            setEditing((draft) => draft && { ...draft, removed: true });
        } else if (latest) {
            // A sent edit closes the dialog, and must not open it again.
            setEditing((draft) => draft && latest);
        }
    }, [latest, removed]);

    return (
        <div role="region" aria-label="Listings" tabIndex={-1}>
            {(retryListings || retryingListings) && (
                <ListingStatus retryListings={retryListings} />
            )}
            {walletProvider ? (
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
            {selected && (
                <ListingEditor
                    nftType={nftType}
                    nftId={id}
                    listing={selected}
                    removed={removed}
                    onListingChange={setEditing}
                    onDismiss={() => setEditing(null)}
                    balance={userBalance}
                    onUpdate={onUpdate}
                    availableAmount={userAvailableAmount(selected)}
                    retryListings={retryListings}
                />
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
                                                onClick={() =>
                                                    setEditing(listing)
                                                }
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
                    ) : retryListings ||
                      retryingListings ? null : hasUnsupported ? (
                        <p>
                            No supported offers are available. Listings in
                            unsupported currencies still reserve units.
                        </p>
                    ) : (
                        <p>No listings.</p>
                    )
                ) : (
                    <Skeleton height={180} />
                )}
            </div>
        </div>
    );
}
