import config from "@kunal-singh/eslint-config/server";
import { defineConfig } from "eslint/config";

export default defineConfig([
  { ignores: ["**/dist", "**/*.config.{js,ts}", ".lintstagedrc.js"] },
  ...config,
]);
