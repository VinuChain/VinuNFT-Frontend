/**
 * Preloaded (`node --import`) into the rendered test files by
 * rendered-shards.mjs. It stands in for `node:test` there, so that a process
 * runs only its slice of a file and no test file has to know about it. Node's own
 * output gives this file as the location of a test. The list has the real one.
 *
 * RENDERED_LIST is the path of the list. Without RENDERED_SLICE no test runs and
 * the list records each top-level test's name and place. With RENDERED_SLICE=<k>/<n>
 * the list is read, and every nth test runs, starting with the kth (0-based).
 * RENDERED_REGISTRATION_ERROR names a per-slice file for a missing registration.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import nodeTest, * as runner from "node:test";

const { RENDERED_LIST: path, RENDERED_SLICE: slice } = process.env;
const listed = slice && JSON.parse(readFileSync(path, "utf8"));
const [k, n] = slice ? slice.split("/").map(Number) : [];
const tests = [];

register(
    `data:text/javascript,${encodeURIComponent(`
        export const resolve = (specifier, context, next) =>
            specifier === "node:test" && context.parentURL !== ${JSON.stringify(
                import.meta.url
            )}
                ? { url: ${JSON.stringify(import.meta.url)}, shortCircuit: true }
                : next(specifier, context);
    `)}`
);

export default function test(name, ...rest) {
    if (typeof name !== "string" || !name) {
        throw new Error("a rendered test needs a name, so that it can be counted");
    }
    const place = new Error().stack.match(/\btest[\\/][\w.-]+\.mjs:\d+/)?.[0];
    const at = place?.replace("\\", "/");
    if (listed) {
        // Such a call belongs to no slice, so it could be left out unnoticed.
        const expected = listed[tests.length];
        if (expected?.name !== name || expected.at !== at) {
            throw new Error(
                `"${name}" (${at}) was not listed here. Inside a test, use t.test, not test.`
            );
        }
    }
    tests.push({ name, at });
    if (listed && (tests.length - 1) % n === k) return nodeTest(name, ...rest);
}
export { test };

for (const variant of ["skip", "only", "todo"]) {
    test[variant] = () => {
        throw new Error(`test.${variant} can't be used here: every rendered test must run`);
    };
}

// Hooks would start a browser for a list.
const hook = (run) => (listed ? run : () => {});
export const before = hook(runner.before);
export const after = hook(runner.after);
export const afterEach = hook(runner.afterEach);

// Nothing else is exported, so importing it is an error. The tests of `describe`
// and `it` would not be counted.

if (!listed) {
    process.on("exit", () => writeFileSync(path, JSON.stringify(tests)));
} else if (process.env.NODE_TEST_CONTEXT) {
    // Only the test file's process registers tests. A missing suffix could be
    // entirely outside its slice, so the result counts alone cannot detect it.
    process.on("exit", (code) => {
        if (code === 0 && tests.length < listed.length) {
            const { name, at } = listed[tests.length];
            const noun = listed.length === 1 ? "test" : "tests";
            const message =
                `registered ${tests.length} of ${listed.length} ${noun}. ` +
                `First missing test: ${name} (${at})`;
            process.exitCode = 1;
            console.error(message);
            // Node reports only the file's exit code. Keep the detail for the CI annotation.
            writeFileSync(process.env.RENDERED_REGISTRATION_ERROR, message);
        }
    });
}
