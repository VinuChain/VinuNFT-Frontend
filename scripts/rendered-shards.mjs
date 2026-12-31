#!/usr/bin/env node
/**
 * Runs one shard of `yarn verify:rendered`, so CI can run the Chromium checks
 * as parallel processes on one runner.
 *
 *   node scripts/rendered-shards.mjs <index> <total>     (index is 0-based)
 *
 * package.json's `verify:rendered` stays the single source of truth: the file
 * list and the node flags (including --test-concurrency=1, so each shard runs
 * one file at a time) are read from it, never copied here. Every file
 * lands in exactly one shard, so running shards 0..total-1 runs exactly the
 * files `yarn verify:rendered` runs, with the same flags.
 *
 * WEIGHTS only balance the shards; they never decide whether a file runs. A
 * file missing from the table gets DEFAULT_WEIGHT and still runs.
 */
import { readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Seconds per file, measured in CI run 51890369279 (ubuntu-latest).
 * marketplacePage is from run 51891819248. The buy, listing and ownership
 * journeys and marketplaceIndex are from run 52970214218.
 */
export const WEIGHTS = {
    "test/rendered.test.mjs": 287, // From run 52977779543.
    "test/journeys.buy.test.mjs": 254,
    "test/journeys.ownership.test.mjs": 131,
    "test/marketplaceIndex.test.mjs": 95,
    "test/wallet.test.mjs": 318, // From run 53050005618.
    "test/perf.test.mjs": 65,
    "test/bridgeApproval.test.mjs": 65, // From run 53012134511.
    "test/journeys.listing.test.mjs": 53,
    "test/journeys.network.test.mjs": 44, // From run 53011604537.
    "test/nftDetail.test.mjs": 33,
    "test/marketplacePage.test.mjs": 31,
    "test/modals.test.mjs": 27,
    "test/journeys.tx.test.mjs": 19,
    "test/journeys.mint.test.mjs": 8,
    "test/harness.test.mjs": 1,
    "test/journeys.textcontent.test.mjs": 1,
    "test/contentSafety.test.mjs": 1,
};
export const DEFAULT_WEIGHT = 30;

const TEST_FILE = /^test\/[\w.-]+\.test\.m?js$/;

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
        throw new Error(`verify:rendered names no test files: ${script}`);
    const flags = tokens.slice(1, firstFile);
    const files = tokens.slice(firstFile);
    // A path here is a test file TEST_FILE does not recognise; as a "flag" it
    // would run in every shard.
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
 * Longest-processing-time-first: heaviest file to the currently lightest
 * shard. Deterministic for a given file list (ties break by name, then by
 * shard number), so every shard computes the same partition.
 */
export function planShards(files, total, weights = WEIGHTS) {
    if (!Number.isInteger(total) || total < 1)
        throw new Error(`bad shard total: ${total}`);
    const weightOf = (f) => weights[f] ?? DEFAULT_WEIGHT;
    const shards = Array.from({ length: total }, () => ({
        load: 0,
        files: [],
    }));
    const ordered = [...files].sort(
        (a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b)
    );
    for (const file of ordered) {
        let target = shards[0];
        for (const shard of shards)
            if (shard.load < target.load) target = shard;
        target.files.push(file);
        target.load += weightOf(file);
    }
    return shards;
}

function main([indexArg, totalArg]) {
    const index = Number(indexArg);
    const total = Number(totalArg);
    if (
        !Number.isInteger(index) ||
        !Number.isInteger(total) ||
        index < 0 ||
        index >= total
    ) {
        throw new Error(
            "usage: node scripts/rendered-shards.mjs <index 0..total-1> <total>"
        );
    }
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const { flags, files } = parseRenderedScript(
        pkg.scripts["verify:rendered"]
    );
    const shard = planShards(files, total)[index];
    console.log(
        `rendered shard ${index + 1}/${total}: ${shard.files.length} of ${
            files.length
        } files, ~${shard.load}s\n  ${shard.files.join("\n  ")}`
    );
    if (shard.files.length === 0) return 0;
    const run = spawnSync(process.execPath, [...flags, ...shard.files], {
        stdio: "inherit",
    });
    if (run.error) throw run.error;
    return run.status ?? 1;
}

// Compare real paths: Node resolves symlinks in import.meta.url but not in
// argv[1], and a mismatch here would exit 0 without running a single test.
if (
    process.argv[1] &&
    realpathSync(process.argv[1]) ===
        realpathSync(fileURLToPath(import.meta.url))
) {
    process.exitCode = main(process.argv.slice(2));
}
