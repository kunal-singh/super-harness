import base from "@kunal-singh/eslint-config";
import server from "@kunal-singh/eslint-config/server";
import { defineConfig } from "eslint/config";

const browserScripts = "**/public/**/*.js";
const browserGlobals = [
  "addEventListener",
  "crypto",
  "document",
  "history",
  "localStorage",
  "location",
  "setTimeout",
  "URL",
  "WebSocket",
];

export default defineConfig([
  { ignores: ["**/dist", "**/*.config.{js,ts}", ".lintstagedrc.js"] },
  { files: ["**/*.{js,ts}"], ignores: [browserScripts], extends: [server] },
  // Plain browser scripts belong to no TypeScript project, so they get the rules without types.
  {
    files: [browserScripts],
    extends: [base],
    languageOptions: {
      globals: Object.fromEntries(browserGlobals.map((name) => [name, "readonly"])),
    },
  },
]);
