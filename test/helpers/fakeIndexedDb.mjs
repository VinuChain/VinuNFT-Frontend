/**
 * IndexedDB with one object store, only as much as indexCache.js uses.
 *
 * `fail` is "open" (blocked), "hang" (no answer to `open`), "put" (nothing new
 * can be written), "write" (nothing can be deleted either) or null. `room` is how
 * many characters fit; a text that is replaced still counts until the new one is
 * written. `hold()` makes the next transaction wait before it reads, the next
 * `open` with `hold("open")`, or the next end of a transaction with
 * `hold("commit")`, until the returned function is called. `opened` counts.
 */
export function fakeIndexedDb(data = new Map()) {
    let last = Promise.resolve();
    const held = { open: null, transaction: null, commit: null };
    const idb = { data, fail: null, room: Infinity, opened: 0 };
    idb.hold = (step = "transaction") => {
        let release;
        held[step] = new Promise((resolve) => (release = resolve));
        return release;
    };
    const waitFor = (step) => {
        const wait = held[step];
        held[step] = null;
        return wait;
    };

    const transaction = () => {
        const tx = { error: null };
        const reads = [];
        const writes = [];
        let ended = false;
        const abort = (error) => {
            ended = true;
            tx.error = error;
            tx.onabort();
        };
        tx.abort = () => {
            if (ended) throw new DOMException("ended", "InvalidStateError");
            abort(null);
        };
        tx.objectStore = () => ({
            get: (key) => {
                const read = { key };
                reads.push(read);
                return read;
            },
            put: (value, key) => writes.push({ key, value }),
            delete: (key) => writes.push({ key }),
        });
        const wait = waitFor("transaction");
        // One transaction at a time, as the browser runs those that write.
        last = last.then(async () => {
            await wait;
            if (ended) return;
            for (const read of reads) {
                read.result = data.get(read.key);
                read.onsuccess();
            }
            await waitFor("commit");
            if (ended) return;
            const next = new Map(data);
            for (const { key, value } of writes) {
                if (value === undefined) next.delete(key);
                else next.set(key, value);
            }
            const puts = writes.filter(({ value }) => value !== undefined);
            const size = [...data.values(), ...puts.map(({ value }) => value)]
                .map(({ length }) => length)
                .reduce((sum, length) => sum + length, 0);
            if (
                (writes.length > 0 && idb.fail === "write") ||
                (puts.length > 0 && (idb.fail === "put" || size > idb.room))
            ) {
                abort(new Error("QuotaExceededError"));
                return;
            }
            ended = true;
            data.clear();
            next.forEach((value, key) => data.set(key, value));
            tx.oncomplete();
        });
        return tx;
    };

    idb.open = () => {
        idb.opened += 1;
        const request = {
            result: { createObjectStore() {}, transaction, close() {} },
        };
        const wait = waitFor("open");
        queueMicrotask(async () => {
            await wait;
            if (idb.fail === "hang") return;
            if (idb.fail === "open") {
                request.error = new Error("blocked");
                request.onerror();
                return;
            }
            request.onupgradeneeded();
            request.onsuccess();
        });
        return request;
    };
    return idb;
}
