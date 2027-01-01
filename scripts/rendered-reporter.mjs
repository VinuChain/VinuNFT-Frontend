import { relative } from "node:path";

/** A node:test reporter: one line of JSON for each test and subtest that ended. */
export default async function* report(events) {
    for await (const { type, data } of events) {
        if (type !== "test:pass" && type !== "test:fail") continue;
        const source = data.file && relative("", data.file).replaceAll("\\", "/");
        yield `${JSON.stringify({
            name: data.name,
            // A file result comes from the test file itself. Top-level tests
            // come from rendered-slice.mjs, even one named after its file.
            source,
            at: data.nesting > 0 && source ? `${source}:${data.line}` : undefined,
            nested: data.nesting > 0,
            passed: type === "test:pass",
            skipped: data.skip !== undefined || data.todo !== undefined,
        })}\n`;
    }
}
