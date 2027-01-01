#!/usr/bin/env node
/**
 * Runs `yarn verify:rendered` in slices, several at a time, so CI finishes the
 * Chromium checks sooner on one runner.
 *
 *   node scripts/rendered-shards.mjs <directory for the logs>
 *
 * package.json's `verify:rendered` stays the single source of truth: the file
 * list and the node flags are read from it, never copied here.
 *
 * First each file lists its top-level tests (rendered-slice.mjs) without running them.
 * Then the workers take slices of the files from one queue until it is empty.
 * At the end, every listed test must have run exactly once and passed. The run
 * fails if not, whatever the reason.
 */
import {
    closeSync,
    existsSync,
    mkdtempSync,
    openSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { cpus } from "node:os";
import { basename, join, resolve as fullPath } from "node:path";
import { fileURLToPath } from "node:url";

/** More than the runner's 4 CPUs, because the tests often wait. In trials with 8
 * a test failed in one of two runs, and with 12 in both (run 53041258451, which
 * used other browser flags). */
const WORKERS = 6;
/** Lower bound on the target size. Splitting evenly can make a slice smaller.
 * Most files start one browser per slice, about 4 s of CPU time (run 53048819220). */
const MIN_TARGET = 15;
/** For a file to list its tests. It takes a second or two. The variable is for
 * test/renderedShards.test.mjs. */
const LIST_SECONDS = Number(process.env.RENDERED_LIST_SECONDS ?? 60);

// Not .js: rendered-slice.mjs can't stand in for a `require`.
const TEST_FILE = /^test\/[\w.-]+\.test\.mjs$/;

/**
 * Split a `node <flags...> <files...>` script into its flags and test files.
 * Throws on any other shape, so a reworded script fails CI loudly instead of
 * silently running fewer files.
 */
export function parseRenderedScript(script) {
    const tokens = script.trim().split(/\s+/);
    if (tokens[0] !== "node") {
        throw new Error(`verify:rendered must start with "node": ${script}`);
    }
    const firstFile = tokens.findIndex((t) => TEST_FILE.test(t));
    if (firstFile === -1)
        throw new Error(`verify:rendered names no test/*.test.mjs files: ${script}`);
    const flags = tokens.slice(1, firstFile);
    const files = tokens.slice(firstFile);
    // A path here is a test file TEST_FILE does not recognise; as a "flag" it
    // would run in every slice.
    const pathLike = flags.filter((t) => /[\\/]|\.[cm]?[jt]sx?$/.test(t));
    if (pathLike.length) {
        throw new Error(
            `verify:rendered has unrecognised paths before its files: ${pathLike.join(
                " "
            )}`
        );
    }
    const stray = files.filter((t) => !TEST_FILE.test(t));
    if (stray.length) {
        throw new Error(
            `verify:rendered has non-file arguments after its files: ${stray.join(
                " "
            )}`
        );
    }
    if (!flags.includes("--test"))
        throw new Error(`verify:rendered must pass --test: ${script}`);
    if (new Set(files).size !== files.length) {
        throw new Error(`verify:rendered names a file twice: ${script}`);
    }
    return { flags, files };
}

/**
 * Cut each file's tests into slices, in the order to run them. Files with few
 * tests come first, and slices get smaller as fewer tests are left. So there are
 * few slices, but the last ones are short and the workers finish together.
 */
export function planSlices(listed) {
    let left = Object.values(listed).flat().length;
    return Object.entries(listed)
        .sort(([, a], [, b]) => a.length - b.length)
        .flatMap(([file, tests]) => {
            const size = Math.max(MIN_TARGET, left / (2 * WORKERS));
            left -= tests.length;
            const of = Math.ceil(tests.length / size);
            return Array.from({ length: of }, (_, index) => ({ file, index, of }));
        });
}

const timesEach = (names) => {
    const times = new Map();
    for (const name of names) times.set(name, (times.get(name) ?? 0) + 1);
    return times;
};

const total = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * What went wrong with `file`, one text per problem. `listed` has the name and
 * the place of its tests. `ended` has, for each of its slices, the `exit` ("0"
 * when all is well) and the `tests` that rendered-reporter.mjs wrote.
 */
export function findProblems(file, listed, ended) {
    const problems = [];
    const positions = new Map(listed.map(({ name }, i) => [name, i]));
    const nameAndPlace = (name) => {
        const at = listed[positions.get(name)]?.at;
        return at ? `${name} (${at})` : name;
    };
    const describe = ({ name, at }) => (at ? `${name} (${at})` : nameAndPlace(name));
    // Node reports the file as a test when it ran none or its process failed.
    const isFile = ({ source, name, nested }) =>
        !nested && source === file && fullPath(name) === fullPath(file);

    for (const { index, of, exit, tests, problem } of ended) {
        const slice = `slice ${index + 1}/${of}`;
        if (problem) problems.push(`${slice} ${problem}`);
        const failed = tests.filter((one) => !one.passed && !isFile(one));
        for (const one of failed) problems.push(`failed: ${describe(one)}`);
        for (const one of tests) {
            if (one.skipped) problems.push(`skipped: ${describe(one)}`);
            const pos = positions.get(one.name);
            if (!one.nested && !isFile(one) && pos !== undefined && pos % of !== index) {
                problems.push(`${slice} ran a test from another slice: ${describe(one)}`);
            }
        }
        if (!problem && !tests.length) problems.push(`${slice} reported nothing`);
        if (exit === "0" && tests.length && tests.every(isFile)) {
            problems.push(`${slice} ran no test`);
        }
        if (exit !== "0" && !failed.length) problems.push(`${slice} ended with ${exit}`);
    }

    const ran = timesEach(
        ended
            .flatMap(({ tests }) => tests)
            // Subtests are not listed. They run inside a test that is.
            .filter((one) => !one.nested && !isFile(one))
            .map(({ name }) => name)
    );
    for (const [name, got] of ran) {
        const want = positions.has(name) ? 1 : 0;
        if (want !== got) {
            problems.push(`ran ${total(got, "time")}, not ${want}: ${nameAndPlace(name)}`);
        }
    }
    // Together, because a process that ends early takes its other tests with it.
    const lost = [...positions.keys()].filter((name) => !ran.has(name));
    if (lost.length) {
        const more = lost.length > 3 ? ` and ${lost.length - 3} more` : "";
        problems.push(`no result: ${lost.slice(0, 3).map(nameAndPlace).join(", ")}${more}`);
    }
    return problems;
}

/** The tests that a slice reported. If it was killed, its last line may be cut off. */
export function parseReport(text) {
    return text
        .split("\n")
        .slice(0, -1)
        .map((line) => {
            const row = JSON.parse(line);
            if (
                typeof row?.name !== "string" ||
                (row.source !== undefined && typeof row.source !== "string") ||
                (row.at !== undefined && typeof row.at !== "string") ||
                typeof row.nested !== "boolean" ||
                typeof row.passed !== "boolean" ||
                typeof row.skipped !== "boolean"
            ) {
                throw new Error("invalid test result");
            }
            return row;
        });
}

/** The text of a file, or "" if the process that writes it never did. */
const readIfWritten = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

// Names identify the cases within a file. Two iterations of a loop can have
// the same source line, and their order can differ between processes.
function readList(path) {
    const tests = JSON.parse(readIfWritten(path) || "[]");
    if (!Array.isArray(tests)) throw new Error("expected a list of tests");
    const seen = new Set();
    for (const one of tests) {
        if (typeof one?.name !== "string" || !one.name || typeof one.at !== "string") {
            throw new Error("invalid test name or location");
        }
        if (seen.has(one.name)) {
            throw new Error(`duplicate test name "${one.name}" (${one.at})`);
        }
        seen.add(one.name);
    }
    return tests;
}

const HERE = new URL(".", import.meta.url);
const PRELOAD = ["--import", new URL("rendered-slice.mjs", HERE).href];

/** Run node to its end. Resolves to "0", another exit code, or what stopped it. */
const runNode = (args, env, output, seconds) =>
    new Promise((resolve) => {
        // Set when this runs inside a test, and then node's runner reports to it.
        const { NODE_TEST_CONTEXT, ...inherited } = process.env;
        const child = spawn(process.execPath, args, {
            env: { ...inherited, ...env },
            stdio: ["ignore", output, output],
        });
        let late = false;
        const limit = seconds && setTimeout(() => (late = child.kill("SIGKILL")), seconds * 1000);
        child.on("error", (error) => resolve(error.message));
        child.on("close", (code, signal) => {
            clearTimeout(limit);
            resolve(late ? `SIGKILL after ${seconds} s` : String(signal ?? code));
        });
    });

/** Give each item to `work`, `WORKERS` at a time. */
const inParallel = (items, work) => {
    const queue = [...items];
    return Promise.all(
        Array.from({ length: WORKERS }, async (_, worker) => {
            while (queue.length) await work(queue.shift(), worker);
        })
    );
};

/** Seconds that the machine's CPUs have worked since it started. */
const cpuSeconds = () =>
    cpus()
        .flatMap(({ times: { user, nice, sys, irq } }) => [user, nice, sys, irq])
        .reduce((sum, ms) => sum + ms / 1000, 0);

async function main([logs, ...rest]) {
    if (!logs || rest.length) {
        throw new Error("usage: node scripts/rendered-shards.mjs <directory for the logs>");
    }
    const { flags, files } = parseRenderedScript(
        JSON.parse(readFileSync("package.json", "utf8")).scripts["verify:rendered"]
    );
    const start = { time: performance.now(), cpu: cpuSeconds() };
    const temp = mkdtempSync(join(logs, "rendered-"));
    const outputs = Array.from({ length: WORKERS }, (_, worker) =>
        openSync(join(logs, `rendered-${worker}.log`), "w")
    );
    try {
        const listed = {};
        // One entry for each file with problems, so that each gets one error.
        const problems = {};
        await inParallel(files, async (file, worker) => {
            const at = join(temp, basename(file));
            const output = openSync(`${at}.log`, "w");
            const exit = await runNode(
                [...flags.filter((flag) => !flag.startsWith("--test")), ...PRELOAD, file],
                { RENDERED_LIST: `${at}.json` },
                output,
                LIST_SECONDS
            );
            closeSync(output);
            const said = readIfWritten(`${at}.log`);
            let why = `it ended with ${exit}`;
            if (exit === "0") {
                try {
                    const list = readList(`${at}.json`);
                    if (list.length) {
                        listed[file] = list;
                        return;
                    }
                    why = "no tests were listed";
                } catch (error) {
                    why = error.message;
                }
            } else if (exit === "1") {
                // An earlier log line must not hide a timeout or signal.
                why = said.match(/^\w*Error\b.*/gm)?.at(-1) ?? why;
            }
            writeSync(outputs[worker], `\n# ${file}, listing its tests\n${said}`);
            problems[file] = [`could not list tests: ${why}`];
        });

        const slices = planSlices(listed);
        const ended = [];
        await inParallel(slices, async (slice, worker) => {
            const { file, index, of } = slice;
            const at = join(temp, basename(file));
            const report = `${at}-${index}.jsonl`;
            const registrationError = `${at}-${index}.error`;
            writeSync(outputs[worker], `\n# ${file}, slice ${index + 1}/${of}\n`);
            const exit = await runNode(
                [
                    ...flags,
                    ...PRELOAD,
                    "--test-reporter=tap",
                    "--test-reporter-destination=stdout",
                    `--test-reporter=${new URL("rendered-reporter.mjs", HERE).href}`,
                    `--test-reporter-destination=${report}`,
                    file,
                ],
                {
                    RENDERED_LIST: `${at}.json`,
                    RENDERED_SLICE: `${index}/${of}`,
                    RENDERED_REGISTRATION_ERROR: registrationError,
                },
                outputs[worker]
            );
            try {
                const problem = exit === "0" ? undefined : readIfWritten(registrationError);
                ended.push({ ...slice, exit, problem, tests: parseReport(readIfWritten(report)) });
            } catch (error) {
                const problem = `could not read the report: ${error.message}`;
                ended.push({ ...slice, exit, tests: [], problem });
            }
        });

        // Finish order varies. Keep diagnostics in slice order.
        ended.sort((a, b) => a.index - b.index);
        for (const [file, tests] of Object.entries(listed)) {
            const found = findProblems(file, tests, ended.filter((one) => one.file === file));
            if (found.length) problems[file] = found;
        }
        for (const [file, texts] of Object.entries(problems)) {
            const text = [file, ...texts].join("\n  ");
            console.log(`::error::${text.replace(/%/g, "%25").replace(/\n/g, "%0A")}`);
        }
        const failed = Object.keys(problems).length;
        const count = Object.values(listed).flat().length;
        const subtests = ended.flatMap(({ tests }) => tests.filter((one) => one.nested));
        console.log(
            failed
                ? `The rendered checks failed in ${failed} of ${total(files.length, "file")}.`
                : `${count === 1 ? "" : "All "}${total(count, "test")} of ${total(files.length, "file")} ran once and passed, ` +
                      `with ${total(subtests.length, "subtest")}, in ${total(slices.length, "slice")}.`
        );
        // GitHub's machines differ a lot, so a time says little without these.
        const seconds = Math.round((performance.now() - start.time) / 1000);
        const cpu = Math.round(cpuSeconds() - start.cpu);
        console.log(
            `${seconds} s, with ${cpu} s of CPU time on ${cpus().length} × ${cpus()[0]?.model.trim()}.`
        );
        return failed ? 1 : 0;
    } finally {
        outputs.forEach(closeSync);
        rmSync(temp, { recursive: true, force: true });
    }
}

// Compare real paths: Node resolves symlinks in import.meta.url but not in
// argv[1], and a mismatch here would exit 0 without running a single test.
if (
    process.argv[1] &&
    realpathSync(process.argv[1]) ===
        realpathSync(fileURLToPath(import.meta.url))
) {
    process.exitCode = await main(process.argv.slice(2));
}
