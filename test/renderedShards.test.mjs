import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
    findProblems,
    parseRenderedScript,
    parseReport,
    planSlices,
} from "../scripts/rendered-shards.mjs";

/**
 * CI runs `yarn verify:rendered` in slices (scripts/rendered-shards.mjs). That
 * must only change wall time: together the slices must run every test of the
 * files that the script names, each once, with the script's own flags.
 */
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const script = pkg.scripts["verify:rendered"];

test("the run reads its files and flags from verify:rendered itself", () => {
    const { flags, files } = parseRenderedScript(script);
    assert.deepEqual(flags, [
        "--import",
        "tsx",
        "--test",
        "--test-concurrency=1",
    ]);
    assert.equal(
        `node ${[...flags, ...files].join(" ")}`,
        script.trim().replace(/\s+/g, " ")
    );
});

test("every slice of a file is there once, and short files come first", () => {
    const names = (count) => Array.from({ length: count }, (_, i) => `t${i}`);
    const listed = { long: names(31), short: names(3), full: names(15) };
    assert.deepEqual(
        planSlices(listed).map(({ file, index, of }) => `${file} ${index}/${of}`),
        ["short 0/1", "full 0/1", "long 0/3", "long 1/3", "long 2/3"]
    );
});

test("slices get smaller towards the end, whichever file is the biggest", () => {
    const plan = (counts) => {
        const listed = Object.fromEntries(
            counts.map((count, i) => [`file${i}`, Array(count).fill("t")])
        );
        return planSlices(listed).map(({ file, of }) => `${listed[file].length}/${of}`);
    };
    const counts = [180, 20, 192, 90, 10, 80];
    const times = (n, slice) => Array(n).fill(slice);
    // So 10, 20, 40, 30, 30 and 16 tests in a slice.
    const expected = [
        "10/1",
        "20/1",
        ...times(2, "80/2"),
        ...times(3, "90/3"),
        ...times(6, "180/6"),
        ...times(12, "192/12"),
    ];
    for (let i = 0; i < counts.length; i++) {
        assert.deepEqual(plan([...counts.slice(i), ...counts.slice(0, i)]), expected);
    }
});

test("a slice that never ran is a problem", () => {
    const listed = [
        { name: "one", at: "test/a.test.mjs:3" },
        { name: "two", at: "test/a.test.mjs:4" },
    ];
    const tests = [{ name: "one", nested: false, passed: true, skipped: false }];
    assert.deepEqual(
        findProblems("test/a.test.mjs", listed, [{ index: 0, of: 2, exit: "0", tests }]),
        ["no result: two (test/a.test.mjs:4)"]
    );
});

test("a report that was cut off keeps the tests before the cut", () => {
    const rows = ["one", "two"].map((name) => ({
        name,
        nested: false,
        passed: true,
        skipped: false,
    }));
    const lines = rows.map((row) => JSON.stringify(row)).join("\n");
    assert.deepEqual(parseReport(lines + '\n{"na'), rows);
    assert.deepEqual(parseReport(""), []);
});

const badLocations = {
    badSource: { name: "damaged", nested: false, passed: true, skipped: false, source: 42 },
    badPlace: {
        name: "damaged",
        nested: false,
        passed: false,
        skipped: false,
        at: { toString: null },
    },
};

for (const [name, row] of Object.entries(badLocations)) {
    test(`a complete report with an invalid location is rejected (${name})`, () => {
        assert.throws(() => parseReport(JSON.stringify(row) + "\n"), /invalid test result/);
    });
}

/** Run the script in a project of its own, with these test files. */
function runFixtures(files, env) {
    const dir = mkdtempSync(join(tmpdir(), "rendered-shards-"));
    try {
        mkdirSync(join(dir, "test"));
        const paths = Object.keys(files).map((name) => `test/${name}.test.mjs`);
        Object.values(files).forEach((source, i) =>
            writeFileSync(join(dir, paths[i]), `import test from "node:test";\n${source}`)
        );
        writeFileSync(
            join(dir, "package.json"),
            JSON.stringify({
                scripts: {
                    "verify:rendered": `node --test --test-concurrency=1 ${paths.join(" ")}`,
                },
            })
        );
        const run = spawnSync(process.execPath, [resolve("scripts/rendered-shards.mjs"), dir], {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, ...env },
        });
        assert.deepEqual(
            readdirSync(dir).filter((f) => /^rendered-(?!\d\.log$)/.test(f)),
            [],
            "the temporary folder is still there"
        );
        const logs = readdirSync(dir).filter((f) => /^rendered-\d\.log$/.test(f));
        return {
            status: run.status,
            lines: run.stdout.trim().split("\n"),
            stderr: run.stderr,
            log: logs.map((f) => readFileSync(join(dir, f), "utf8")).join("\n"),
        };
    } finally {
        // Windows keeps the folder while a process whose parent was killed runs.
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    }
}

test("a repeated name cannot hide omitted and repeated loop cases", () => {
    // Without unique names both slices run the odd cases and the totals match.
    const run = runFixtures({
        loop: 'const start = process.env.RENDERED_SLICE === "0/2" ? 1 : 0;\n' +
            'for (let i = start; i < 16; i++) test("same", () => {});',
    });
    assert.equal(run.status, 1);
    assert.match(run.lines[0], /^::error::test\/loop\.test\.mjs.*duplicate.*same.*:3/);
});

test("each process must register the whole list, even the other slice's last test", () => {
    const run = runFixtures({
        short: 'const end = process.env.RENDERED_SLICE === "0/2" ? 15 : 16;\n' +
            'for (let i = 0; i < end; i++) test("case " + i, () => {});',
    });
    assert.equal(run.status, 1);
    assert.match(run.lines[0], /^::error::test\/short\.test\.mjs.*slice 1\/2/);
    const detail = "registered 15 of 16 tests. First missing test: case 15 (test/short.test.mjs:3)";
    assert.ok(run.log.includes(detail), run.log);
    assert.ok(run.lines[0].includes(detail), run.lines[0]);
});

test("a slice that omits its only test identifies it by name and line", () => {
    const run = runFixtures({
        single: 'if (!process.env.RENDERED_SLICE) test("only case", () => {});',
    });
    assert.equal(run.status, 1);
    const detail = "registered 0 of 1 test. First missing test: only case (test/single.test.mjs:2)";
    assert.ok(run.log.includes(detail), run.log);
    assert.ok(run.lines[0].includes(detail), run.lines[0]);
});

test("the count for one run of an unlisted test uses the singular", () => {
    const run = runFixtures({
        extra: 'import { createRequire } from "node:module";\n' +
            'test("listed", () => {});\n' +
            'if (process.env.RENDERED_SLICE) createRequire(import.meta.url)("node:test")("extra", () => {});',
    });
    assert.equal(run.status, 1);
    assert.equal(run.lines[0], "::error::test/extra.test.mjs%0A  ran 1 time, not 0: extra");
});

test("two slices cannot swap results and still pass", () => {
    const listed = [{ name: "one" }, { name: "two" }];
    const ended = ["two", "one"].map((name, index) => ({
        index,
        of: 2,
        exit: "0",
        tests: [{ name, nested: false, passed: true, skipped: false }],
    }));
    assert.deepEqual(findProblems("test/a.test.mjs", listed, ended), [
        "slice 1/2 ran a test from another slice: two",
        "slice 2/2 ran a test from another slice: one",
    ]);
});

test("a test named after its file is not Node's file result", () => {
    const run = runFixtures({
        named: 'test("test/named.test.mjs", () => {});',
        fails: 'test("test/fails.test.mjs", () => { throw new Error("lost"); });',
    });
    assert.equal(run.status, 1);
    assert.deepEqual(run.lines.filter((s) => s.startsWith("::error::")), [
        "::error::test/fails.test.mjs%0A  failed: test/fails.test.mjs (test/fails.test.mjs:2)",
    ]);
});

test("damaged lists give one error per file and leave healthy files running", () => {
    // The preloader writes the list in its exit handler, before this one.
    const damage = (action) =>
        'import * as fs from "node:fs";\n' +
        'const path = process.env.RENDERED_LIST;\n' +
        'if (!process.env.RENDERED_SLICE) process.on("exit", () => { ' + action + ' });\n' +
        'test("t", () => {});';
    const run = runFixtures({
        unreadable: damage('fs.unlinkSync(path); fs.mkdirSync(path);'),
        broken: damage('fs.writeFileSync(path, "[");'),
        invalid: damage('fs.writeFileSync(path, "[null]");'),
        empty: damage('fs.writeFileSync(path, " [ ] ");'),
        healthy: 'test("still runs", () => {});',
    });
    assert.equal(run.status, 1);
    const errors = run.lines.filter((s) => s.startsWith("::error::"));
    assert.equal(errors.length, 4, run.stderr);
    for (const name of ["unreadable", "broken", "invalid", "empty"]) {
        assert.ok(errors.some((s) => s.startsWith("::error::test/" + name + ".test.mjs%0A")));
    }
    assert.match(run.log, /ok 1 - still runs/);
    assert.match(run.lines.at(-2), /failed in 4 of 5 files/);
});

// Move the open destination aside so the reporter cannot overwrite part of
// the replacement row and turn a bad field into a JSON syntax error.
const damageReport = (line) =>
    'import { renameSync, writeFileSync } from "node:fs";\n' +
    'test("damaged", () => {\n' +
    '    const report = process.env.RENDERED_LIST.replace(/\\.json$/, "-0.jsonl");\n' +
    '    renameSync(report, report + ".original");\n' +
    '    writeFileSync(report, ' + JSON.stringify(line + "\n") + ');\n' +
    '});';

test("bad complete report lines fail only their own file", () => {
    const run = runFixtures({
        broken: damageReport("{"),
        invalid: damageReport("null"),
        healthy: 'test("still runs", () => {});',
    });
    assert.equal(run.status, 1);
    const errors = run.lines.filter((s) => s.startsWith("::error::"));
    assert.equal(errors.length, 2, run.stderr);
    for (const line of errors) assert.match(line, /slice 1\/1.*report/);
    assert.match(run.log, /ok 1 - still runs/);
    assert.match(run.lines.at(-2), /failed in 2 of 3 files/);
});

for (const [name, row] of Object.entries(badLocations)) {
    test(`an invalid location fails only the file that reported it (${name})`, () => {
        const run = runFixtures({
            damaged: damageReport(JSON.stringify(row)),
            healthy: 'test("still runs", () => {});',
        });
        assert.equal(run.status, 1, run.lines.join("\n"));
        assert.deepEqual(run.lines.filter((s) => s.startsWith("::error::")), [
            "::error::test/damaged.test.mjs%0A  slice 1/1 could not read the report: invalid test result" +
                "%0A  no result: damaged (test/damaged.test.mjs:3)",
        ], run.stderr);
        assert.match(run.log, /ok 1 - still runs/);
        assert.match(run.lines.at(-2), /failed in 1 of 2 files/);
    });
}

test("a run whose tests all ran once and passed says so, with their output in the logs", () => {
    const { status, lines, log, stderr } = runFixtures({
        // Two slices, with special characters in the names.
        many: `
            import { before } from "node:test";
            let ready = false;
            before(() => {
                if (!process.env.RENDERED_SLICE) throw new Error("a hook ran for the list");
                ready = true;
            });
            for (let i = 0; i < 16; i++) {
                test(\`#\${i} 100% \\\\ "ok"\`, () => {
                    if (!ready) throw new Error("no hook");
                });
            }`,
        nested: `test("parent", async (t) => { await t.test("child", () => {}); });`,
        waits: `
            let ended = false;
            await test("see test/waits.test.mjs", async () => {
                await new Promise((resolve) => setTimeout(resolve, 50));
                ended = true;
            });
            if (process.env.RENDERED_SLICE && !ended) throw new Error("test() did not wait");`,
    });
    assert.deepEqual(
        lines.slice(0, -1),
        ["All 18 tests of 3 files ran once and passed, with 1 subtest, in 4 slices."],
        stderr
    );
    assert.match(lines.at(-1), /^\d+ s, with \d+ s of CPU time on \d+ × \S/);
    assert.equal(status, 0);
    assert.match(log, /# test\/many\.test\.mjs, slice 2\/2/);
    assert.match(log, /ok 1 - parent/);
});

test("a run fails with one error for each file, which says what is wrong and where", () => {
    const listing = "!process.env.RENDERED_SLICE";
    const expected = {
        fails: [
            `test("good", () => {});\ntest("bad 100%", () => { throw new Error("why it failed"); });`,
            ["failed: bad 100%25 (test/fails.test.mjs:3)"],
        ],
        skips: [
            `test("no", { skip: true }, () => {});\ntest("later", { todo: true }, () => {});`,
            ["skipped: no (test/skips.test.mjs:2)", "skipped: later (test/skips.test.mjs:3)"],
        ],
        skipsInside: [
            `test("parent", async (t) => { await t.test("child", { skip: "why" }, () => {}); });`,
            ["skipped: child (test/skipsInside.test.mjs:2)"],
        ],
        dies: [
            `test("killed", () => process.kill(process.pid, "SIGKILL"));`,
            ["slice 1/1 ended with 1", "no result: killed (test/dies.test.mjs:2)"],
        ],
        // The process above it, which reports.
        killsRunner: [
            `test("t", async () => { process.kill(process.ppid, "SIGKILL"); await new Promise((r) => setTimeout(r, 1000)); });`,
            [
                "slice 1/1 reported nothing",
                /^slice 1\/1 ended with (SIGKILL|1)$/,
                "no result: t (test/killsRunner.test.mjs:2)",
            ],
        ],
        leaves: [
            `test("left", () => process.exit(0));`,
            ["slice 1/1 ran no test", "no result: left (test/leaves.test.mjs:2)"],
        ],
        twice: [
            `import { createRequire } from "node:module";
            test("double", () => {});
            if (!(${listing})) createRequire(import.meta.url)("node:test")("double", () => {});`,
            ["ran 2 times, not 1: double (test/twice.test.mjs:3)"],
        ],
        loses: [
            `test("kept", () => {}); if (${listing}) test("lost", () => {});`,
            [
                "slice 1/1 registered 1 of 2 tests. First missing test: lost (test/loses.test.mjs:2)",
                "slice 1/1 ended with 1",
                "no result: lost (test/loses.test.mjs:2)",
            ],
        ],
        adds: [
            `test("known", () => {}); if (!(${listing})) test("new", () => {});`,
            ["slice 1/1 ended with 1", "no result: known (test/adds.test.mjs:2)"],
        ],
        // In the second slice, where t1 runs, a call that belongs to no test there.
        inside: [
            `for (let i = 0; i < 16; i++) {
                test("t" + i, async () => {
                    if (i === 1) await test("inner", () => { throw new Error("lost"); });
                });
            }`,
            ["failed: t1 (test/inside.test.mjs:3)"],
        ],
        // Both registrations fall short. Its second slice matches nothing.
        shrinks: [
            `for (let i = 0; i < (${listing} ? 16 : 1); i++) test("t" + i, () => {});`,
            [
                "slice 1/2 registered 1 of 16 tests. First missing test: t1 (test/shrinks.test.mjs:2)",
                "slice 1/2 ended with 1",
                "slice 2/2 registered 1 of 16 tests. First missing test: t1 (test/shrinks.test.mjs:2)",
                "slice 2/2 ended with 1",
                /^no result: t1 \(test\/shrinks\.test\.mjs:2\), t2 .*, t3 .* and 12 more$/,
            ],
        ],
        empty: ["", ["could not list tests: no tests were listed"]],
        silent: [
            `if (${listing}) process.reallyExit(0); test("t", () => {});`,
            ["could not list tests: no tests were listed"],
        ],
        crashes: [
            `console.log("Error: harmless"); throw new TypeError("on import");`,
            ["could not list tests: TypeError: on import"],
        ],
        unnamed: [
            `test(() => {});`,
            [/could not list tests: Error: a rendered test needs a name/],
        ],
        ...Object.fromEntries(
            ["skip", "only", "todo"].map((variant) => [
                variant,
                [
                    `test.${variant}("t", () => {});`,
                    [
                        `could not list tests: Error: test.${variant} can't be used here: every rendered test must run`,
                    ],
                ],
            ])
        ),
        describes: [
            `import { describe } from "node:test"; describe("group", () => {});`,
            [/could not list tests: SyntaxError: .*'describe'/],
        ],
    };
    const { status, lines, log } = runFixtures(
        Object.fromEntries(Object.entries(expected).map(([name, [source]]) => [name, source]))
    );
    assert.equal(status, 1);
    const errors = Object.fromEntries(
        lines
            .filter((line) => line.startsWith("::error::"))
            .map((line) => line.slice("::error::".length).split("%0A  "))
            .map(([file, ...texts]) => [file, texts])
    );
    assert.equal(lines.filter((line) => line.startsWith("::error::")).length, Object.keys(expected).length);
    for (const [name, [, wanted]] of Object.entries(expected)) {
        const texts = errors[`test/${name}.test.mjs`];
        assert.equal(texts?.length, wanted.length, `${name}: ${texts}`);
        wanted.forEach((text, i) =>
            text instanceof RegExp ? assert.match(texts[i], text) : assert.equal(texts[i], text)
        );
    }
    assert.match(log, /why it failed/);
    assert.match(log, /on import/);
    assert.match(log, /"inner" \(test\/inside\.test\.mjs:4\) was not listed here/);
});

test("a file that never finishes its list is stopped, and named", () => {
    const { status, lines } = runFixtures(
        { hangs: `console.log("Error: harmless"); setInterval(() => {}, 1000); test("t", () => {});` },
        { RENDERED_LIST_SECONDS: "2" }
    );
    assert.equal(
        lines[0],
        "::error::test/hangs.test.mjs%0A  could not list tests: it ended with SIGKILL after 2 s"
    );
    assert.equal(status, 1);
});

// A test that needs the build skips itself without one, so `yarn test` stays
// green when such a file is missing from both scripts and never runs anywhere.
test("every test file that needs the build is in verify:rendered or verify:csp", () => {
    const needsBuild = /\bhasBuild\b|public\/index\.html/;
    const gated = readdirSync("test", { recursive: true })
        .map((f) => `test/${f.replaceAll("\\", "/")}`)
        .filter((f) => /\.test\.m?js$/.test(f))
        // This file names the markers without needing a build.
        .filter((f) => basename(f) !== basename(import.meta.url))
        .filter((f) => needsBuild.test(readFileSync(f, "utf8")));
    const listed = [script, pkg.scripts["verify:csp"]].flatMap(
        (s) => parseRenderedScript(s).files
    );
    assert.deepEqual(gated.sort(), listed.sort());
});

test("a script of any other shape is refused rather than partly run", () => {
    assert.throws(
        () => parseRenderedScript("yarn node --test test/a.test.mjs"),
        /start with "node"/
    );
    assert.throws(
        () => parseRenderedScript("node --test"),
        /names no test\/\*\.test\.mjs files/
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
    for (const path of ["test/journeys/x.test.mjs", "test/new.spec.mjs", "test/old.test.js"]) {
        assert.throws(
            () => parseRenderedScript(`node --test ${path} test/a.test.mjs`),
            /unrecognised paths/
        );
    }
});

test("bad arguments fail the command, also when it is reached through a symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "rendered-shards-"));
    try {
        // A junction on Windows (no privilege needed), a symlink elsewhere.
        symlinkSync(resolve("scripts"), join(dir, "scripts"), "junction");
        for (const scripts of ["scripts", join(dir, "scripts")]) {
            const run = spawnSync(
                process.execPath,
                [join(scripts, "rendered-shards.mjs")],
                { encoding: "utf8" }
            );
            assert.notEqual(run.status, 0, `${scripts} exited 0`);
            assert.match(run.stderr, /usage: node scripts\/rendered-shards/);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
