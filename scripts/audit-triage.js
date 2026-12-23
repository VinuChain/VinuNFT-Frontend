const { spawnSync } = require("node:child_process");
const path = require("node:path");

// Re-set 2026-10-24 to low 9, moderate 5, high 19, critical 0 (docs section
// 2026-10-24): in-range lockfile re-resolution closed every advisory published
// since 2026-10-07 that has a patched release; the rest are the already-deferred
// classes.
//
// Re-set 2026-10-07 to low 9, moderate 7, high 26, critical 0 (docs section
// 2026-10-07): new advisories, all build/dev tooling; in-range fixes applied.
//
// High 6 -> 7 on 2026-09-30: webpack-dev-middleware path traversal
// (GHSA-g84c-rxfj-3j2c). The fix is 7.4.6, two majors past Gatsby's own
// `^5.3.4`, and the middleware only runs inside `gatsby develop`. Everything
// else published since 2026-09-24 was closed by an in-range re-resolution. See
// the 2026-09-30 section of docs/dependency-audit-triage.md.
//
// Moderate 6 -> 5 on 2026-09-24: the app dropped query-string, removing one of
// decode-uri-component's two paths (gatsby > query-string remains).
//
// Ratcheted down 2026-09-24 by `resolutions` overrides plus an in-range
// re-resolution: low 13 -> 9, moderate 26 -> 6, high 22 -> 6. See the
// 2026-09-24 section of docs/dependency-audit-triage.md.
//
// Ratcheted down 2026-09-14 by a lockfile re-resolution inside the declared
// ranges (no package.json change): critical 2 -> 0, high 28 -> 22, moderate
// 32 -> 26. See the 2026-09-14 section of docs/dependency-audit-triage.md.
//
// Re-set 2026-12-24: moderate 19 -> 23 (+9 domutils, -5 glob no longer
// reported), high 16 -> 22 (+6 domutils). No in-range
// domutils fix; see docs/dependency-audit-triage.md.
//
// Re-set 2026-12-18: moderate 5 -> 19 (deferred css-what x9, glob x5 advisories
// published since 2026-10-24), high 19 -> 16; see docs/dependency-audit-triage.md.
//
// Ratchet, re-set 2026-09-01 after the dependency remediation described in
// docs/dependency-audit-triage.md. Previous ceiling (2026-08-20) was
// low 109, moderate 153, high 252, critical 39 — 553 advisories carried as one
// undifferentiated number.
//
//   critical  39 -> 2    (-37)
//   high     252 -> 28   (-224)
//   moderate 153 -> 28   (-125)
//   low      109 -> 13   (-96)
//   total    553 -> 71   (-482)   packages 2365 -> 1652
//
// Almost all of that is packages that are no longer installed, not packages
// reclassified out of the audited set: of the roots that disappeared, only
// lint-staged (2 advisories) is still on disk as a devDependency. The rest —
// the browser-polyfill roots, sanitize-html, file-loader, gatsby-source-filesystem
// and ws — were uninstalled outright, and the remaining framework roots moved
// forward within their declared ranges.
//
// These are the exact observed counts, so a newly published advisory against a
// package that is still here will fail this gate. That is intended: the answer
// is to re-read docs/dependency-audit-triage.md and decide whether the new
// advisory is reachable, not to raise the number.
const baseline = {
    info: 0,
    low: 9,
    moderate: 23,
    high: 22,
    critical: 0,
};

const yarnCli = process.env.npm_execpath;
const yarnCliName = yarnCli ? path.basename(yarnCli).toLowerCase() : "";
const auditCommand =
    yarnCliName === "yarn.js" || yarnCliName === "yarnpkg"
        ? { command: process.execPath, args: [yarnCli, "audit"], shell: false }
        : {
              command: process.platform === "win32" ? "yarn.cmd" : "yarn",
              args: ["audit"],
              shell: process.platform === "win32",
          };

const result = spawnSync(
    auditCommand.command,
    [...auditCommand.args, "--json", "--groups", "dependencies"],
    {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        shell: auditCommand.shell,
    }
);

const output = `${result.stdout || ""}\n${result.stderr || ""}`;
const metadataLine = output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
        try {
            return JSON.parse(line);
        } catch (_) {
            return null;
        }
    })
    .find((entry) => entry && entry.type === "auditSummary");

if (!metadataLine) {
    console.error("Could not parse yarn audit summary.");
    if (result.error) {
        console.error(result.error.message);
    }
    process.exit(1);
}

const vulnerabilities = metadataLine.data.vulnerabilities;
const exceeded = Object.entries(baseline).filter(
    ([severity, allowed]) => vulnerabilities[severity] > allowed
);

console.log("Dependency audit counts:", JSON.stringify(vulnerabilities));
console.log("Baseline documented in docs/dependency-audit-triage.md");

if (exceeded.length > 0) {
    console.error(
        `Dependency audit exceeded baseline: ${exceeded
            .map(([severity, allowed]) => `${severity} > ${allowed}`)
            .join(", ")}`
    );
    process.exit(1);
}
