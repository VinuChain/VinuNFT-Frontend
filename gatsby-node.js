const fs = require("fs");
const path = require("path");
const webpack = require("webpack");

// Which modules each browser script holds, for test/bundleComposition.test.mjs.
// webpack.stats.json lists a route's files and not what is in them. Written to
// .cache/, so it is never published.
const CHUNK_MODULES = path.join(__dirname, ".cache", "chunk-modules.json");

class ChunkModules {
    apply(compiler) {
        compiler.hooks.done.tap("ChunkModules", ({ compilation }) => {
            const { chunkGraph } = compilation;
            const files = {};
            for (const chunk of compilation.chunks) {
                // A concatenated module stands for all the modules inside it.
                const modules = [...chunkGraph.getChunkModulesIterable(chunk)]
                    .flatMap((module) => module.modules ?? [module])
                    .map((module) => module.identifier());
                for (const file of chunk.files) {
                    if (file.endsWith(".js")) {
                        files[file] = modules;
                    }
                }
            }
            fs.mkdirSync(path.dirname(CHUNK_MODULES), { recursive: true });
            fs.writeFileSync(CHUNK_MODULES, JSON.stringify(files));
        });
    }
}

exports.onCreateWebpackConfig = ({ stage, actions }) => {
    actions.setWebpackConfig({
        resolve: {
            // No `resolve.fallback` here on purpose. It declared browser
            // shims for 13 Node builtins; a fallback only activates when some
            // module actually requests the builtin, and none did — the shims
            // appeared in zero of the emitted sourcemaps while dragging
            // express, body-parser, node-forge and elliptic into a browser
            // project's audited dependency tree. Webpack names the requester
            // ("Can't resolve 'crypto' in ...") if one ever appears, so the
            // build itself is the check.
        },
        plugins: [
            new webpack.ProvidePlugin({
                // Both are genuinely used: `Buffer` is referenced in the
                // emitted bundle, and `process` appears in a sourcemap.
                process: "process/browser",
                Buffer: ["buffer", "Buffer"],
            }),
            ...(stage === "build-javascript" ? [new ChunkModules()] : []),
        ],
    });
};
