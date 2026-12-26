module.exports = {
    env: {
        browser: true,
        es2021: true,
        node: true,
    },
    extends: ["plugin:react/recommended"],
    parserOptions: {
        ecmaFeatures: {
            jsx: true,
        },
        ecmaVersion: 2021,
        sourceType: "module",
    },
    settings: {
        react: {
            version: "detect",
        },
    },
    overrides: [
        {
            // ESLint 7's own parser cannot read top-level await.
            files: ["**/*.mjs"],
            parser: "@babel/eslint-parser",
            parserOptions: { requireConfigFile: false },
        },
    ],
    rules: {
        "no-undef": "error",
        "react/no-unescaped-entities": "off",
        "react/prop-types": "off",
    },
};
