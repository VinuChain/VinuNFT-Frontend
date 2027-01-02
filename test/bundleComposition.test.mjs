import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { hasBuild } from "./helpers/browserHarness.mjs";

// The size budget in perf.test.mjs can't say which library came back. This
// names the ones that must stay out of the scripts a page starts with.

const STATS = "public/webpack.stats.json";
// Written by gatsby-node.js during the build.
const CHUNK_MODULES = ".cache/chunk-modules.json";

const FIRST_LOADS = {
    app: [],
    "/": ["component---src-pages-index-js"],
    "/marketplace/": ["component---src-pages-marketplace-js"],
    "/activity/": ["component---src-pages-activity-js"],
    "/address/": ["component---src-pages-address-js"],
    "/media/": ["component---src-pages-media-js"],
    "/vault/": ["component---src-pages-vault-js"],
    "/nft/": ["component---src-pages-nft-index-js"],
};

const BANNED = ["joi", "@uiw/react-md-editor", "refractor", "parse5"];

// The package a module comes from is the one after its last node_modules/.
const packageOf = (identifier) => {
    const path = identifier.replaceAll("\\", "/");
    const at = path.lastIndexOf("node_modules/");
    if (at === -1) return null;
    const [first, second] = path.slice(at + "node_modules/".length).split("/");
    return first.startsWith("@") ? `${first}/${second}` : first;
};

const readJson = (file) => {
    assert.ok(existsSync(file), `${file} is missing: build again`);
    return JSON.parse(readFileSync(file, "utf8"));
};

for (const [route, groups] of Object.entries(FIRST_LOADS)) {
    test(`composition: ${route} starts without ${BANNED.join(", ")}`, { skip: !hasBuild }, () => {
        const stats = readJson(STATS);
        const modules = readJson(CHUNK_MODULES);
        const files = ["app", ...groups].flatMap((group) => {
            const found = stats.namedChunkGroups[group];
            assert.ok(found, `${STATS} has no chunk group '${group}'`);
            return found.assets.map((a) => a.name).filter((n) => n.endsWith(".js"));
        });
        assert.ok(files.length > 0, "no scripts to check");

        const found = [];
        for (const file of new Set(files)) {
            assert.ok(modules[file], `${file} is not in ${CHUNK_MODULES}`);
            for (const identifier of modules[file]) {
                if (BANNED.includes(packageOf(identifier))) {
                    found.push(`${file}: ${identifier}`);
                }
            }
        }
        assert.deepEqual(found.slice(0, 10), []);
    });
}

// Without this, a build that recorded nothing useful would pass every case
// above: the item page's viewers do load parse5, on demand.
test("composition: the list records the libraries that load on demand", { skip: !hasBuild }, () => {
    const packages = new Set(
        Object.values(readJson(CHUNK_MODULES)).flat().map(packageOf)
    );
    for (const name of BANNED) {
        assert.ok(packages.has(name), `no chunk lists ${name}`);
    }
});
