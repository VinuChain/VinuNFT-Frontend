import React, { useEffect } from "react";
import { useTransactionStatus } from "../common/transaction_status";
import { ToastContainer, toast } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";

import ViewOnExplorer from "./ViewOnExplorer";

function truncateString(str, maxLength) {
    if (str.length > maxLength) {
        return str.slice(0, maxLength) + "...";
    } else {
        return str;
    }
}

export default function TransactionNotifications() {
    const { register } = useTransactionStatus();

    const createNotification = (transactionId) => {
        toast.loading(<></>, {
            autoClose: 30000,
            draggable: false,
            pauseOnHover: false,
            progress: undefined,
            // Was a <p> wrapping a <span>, both with onClick: no keyboard
            // user could dismiss a toast, and a screen reader announced
            // nothing at all where the control was.
            closeButton: (
                <button
                    type="button"
                    className="button is-small is-white"
                    aria-label="Dismiss notification"
                    onClick={() => toast.dismiss(transactionId)}
                >
                    <svg
                        aria-hidden="true"
                        focusable="false"
                        viewBox="0 0 16 16"
                        width="1em"
                        height="1em"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                    >
                        <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
                    </svg>
                </button>
            ),
            position: "bottom-right",
            returns: false,
            toastId: transactionId,
        });
    };

    const maybeCreate = (transactionId) => {
        if (!toast.isActive(transactionId)) {
            createNotification(transactionId);
        }
    };

    const onTransaction = (transactionId, status) => {
        const defaultTitle = (
            <h1 className="is-size-5 has-text-black">{status.name}</h1>
        );
        const viewOnExplorer = status.hash ? (
            <p>
                <ViewOnExplorer hash={status.hash} />
            </p>
        ) : (
            <></>
        );

        maybeCreate(transactionId);

        if (status.status === "pending") {
            toast.update(transactionId, {
                render: (
                    <div>
                        {defaultTitle}
                        {status.content || <p>Waiting for approval</p>}
                    </div>
                ),
            });
        } else if (status.status === "approved") {
            toast.update(transactionId, {
                render: (
                    <div>
                        {defaultTitle}
                        {status.content || (
                            <div>
                                <p>Transaction approved</p>
                                {viewOnExplorer}
                            </div>
                        )}
                    </div>
                ),
            });
        } else if (status.status === "success") {
            toast.update(transactionId, {
                render: (
                    <div>
                        {defaultTitle}
                        {status.content || (
                            <div>
                                <p>Transaction mined</p>
                                {viewOnExplorer}
                            </div>
                        )}
                    </div>
                ),
                type: "success",
                isLoading: false,
            });
        } else if (status.status === "error") {
            toast.update(transactionId, {
                render: (
                    <div>
                        {defaultTitle}
                        {status.content || (
                            <div>
                                <p>Transaction failed</p>
                                <p>{truncateString(status.errorMessage, 40)}</p>
                                {viewOnExplorer}
                            </div>
                        )}
                    </div>
                ),
                type: "error",
                isLoading: false,
            });
        }
    };

    useEffect(() => {
        register(onTransaction);
    }, []);

    return (
        <ToastContainer
            position="top-right"
            hideProgressBar={false}
            newestOnTop
            closeOnClick
            rtl={false}
            pauseOnFocusLoss
            draggable
            pauseOnHover
        />
    );
}
