import obsidianmd from "eslint-plugin-obsidianmd";

const OBSIDIAN_JS_GLOBALS = Object.fromEntries([
  "__GLOSSTRAIL_BUILD_TAG__", "activeDocument", "activeWindow", "Highlight",
  "document", "window", "globalThis", "console", "performance",
  "DOMParser", "FileReader", "Node", "NodeFilter", "HTMLElement", "Event", "ResizeObserver",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame",
  "fetch", "Blob", "URL",
].map(name => [name, "readonly"]));

export default [
  {
    ignores: ["main.js", "dist/**", "node_modules/**"],
  },
  ...obsidianmd.configs.recommended,
  {
    files: ["src/**/*.{js,ts,mts,cts}"],
    rules: { "obsidianmd/no-nodejs-modules": "error" },
  },
  {
    files: ["manifest.json"],
    rules: { "obsidianmd/validate-manifest": ["error", { checkId: true }] },
  },
  {
    files: ["LICENSE"],
    rules: { "obsidianmd/validate-license": "error" },
  },
  {
    files: ["*.config.mjs", "scripts/**/*.mjs", "preview/**/*.mjs"],
    languageOptions: { globals: { process: "readonly", Buffer: "readonly" } },
  },
  {
    files: ["src/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: OBSIDIAN_JS_GLOBALS,
    },
  },
  {
    files: ["src/**/*.ts", "src/**/*.mts", "src/**/*.cts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
];
