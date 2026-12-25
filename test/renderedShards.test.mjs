import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
    WEIGHTS,
    parseRenderedScript,
    planShards,
} from "../scripts/rendered-shards.mjs";

/**
 * CI runs `yarn verify:rendered` as parallel shards (scripts/rendered-shards.mjs).
 * Sharding must only change wall time: the shards together must run exactly
 * the files the script names, each once, with the script's own flags.
 */
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const script = pkg.scripts["verify:rendered"];

test("the shards read their files and flags from verify:rendered itself", () => {
    const { flags, files } = parseRenderedScript(script);
    assert.deepEqual(flags, [
        "--import",
        "tsx",
        "--test",
        "--test-concurrency=1",
    ]);
    assert.equal(files.length, 16);
    assert.equal(
        `node ${[...flags, ...files].join(" ")}`,
        script.trim().replace(/\s+/g, " ")
    );
});

for (const total of [1, 2, 3, 4, 5, 16, 20]) {
    test(`${total} shard(s) together run every rendered file exactly once`, () => {
        const { files } = parseRenderedScript(script);
        const ran = planShards(files, total).flatMap((s) => s.files);
        assert.equal(ran.length, files.length);
        assert.deepEqual([...ran].sort(), [...files].sort());
    });
}

test("a file with no measured weight still runs", () => {
    const files = [
        "test/a.test.mjs",
        "test/brandNew.test.mjs",
        "test/b.test.mjs",
    ];
    const ran = planShards(files, 2, { "test/a.test.mjs": 5 }).flatMap(
        (s) => s.files
    );
    assert.deepEqual(ran.sort(), [...files].sort());
});

test("every matrix job computes the same partition", () => {
    const { files } = parseRenderedScript(script);
    const reversed = [...files].reverse();
    assert.deepEqual(planShards(files, 4), planShards(reversed, 4));
});

test("every rendered file has a measured weight, so the shards stay balanced", () => {
    const { files } = parseRenderedScript(script);
    assert.deepEqual(
        files.filter((f) => !(f in WEIGHTS)),
        []
    );
    assert.deepEqual(
        Object.keys(WEIGHTS).filter((f) => !files.includes(f)),
        []
    );
});

test("a script of any other shape is refused rather than partly run", () => {
    assert.throws(
        () => parseRenderedScript("yarn node --test test/a.test.mjs"),
        /start with "node"/
    );
    assert.throws(
        () => parseRenderedScript("node --test"),
        /names no test files/
    );
    assert.throws(
        () =>
            parseRenderedScript("node --test test/a.test.mjs --test-shard=1/2"),
        /non-file arguments/
    );
    assert.throws(
        () => parseRenderedScript("node --import tsx test/a.test.mjs"),
        /must pass --test/
    );
    assert.throws(
        () =>
            parseRenderedScript("node --test test/a.test.mjs test/a.test.mjs"),
        /names a file twice/
    );
    assert.throws(() => planShards(["test/a.test.mjs"], 0), /bad shard total/);
});
