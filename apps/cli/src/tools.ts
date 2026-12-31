import { readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

import { type AgentTool, obj, str } from "@super-harness/ai-core";

// ponytail: checks the path, not symlinks. Resolve with realpath if untrusted trees matter.
function insideCwd(path: string): string {
  const full = resolve(path);
  const fromCwd = relative(process.cwd(), full);
  if (/^\.\.([/\\]|$)/.test(fromCwd) || resolve(fromCwd) !== full) {
    throw new Error(`"${path}" is outside the working directory`);
  }
  if (/(^|[/\\])\.env(\.|$)/.test(fromCwd)) throw new Error(`"${path}" may hold secrets`);
  return full;
}

const readParameters = obj({ path: str() });
export const readFileTool: AgentTool<typeof readParameters> = {
  name: "read_file",
  label: "Read file",
  description: "Read a UTF-8 text file in the working directory.",
  parameters: readParameters,
  execute: async (_id, { path }, signal) => ({
    content: [
      { type: "text", text: await readFile(insideCwd(path), { encoding: "utf8", signal }) },
    ],
    details: undefined,
  }),
};

const writeParameters = obj({ path: str(), content: str() });
export const writeFileTool: AgentTool<typeof writeParameters> = {
  name: "write_file",
  label: "Write file",
  description: "Write a UTF-8 text file in the working directory, replacing any existing one.",
  parameters: writeParameters,
  execute: async (_id, { path, content }, signal) => {
    await writeFile(insideCwd(path), content, { signal });
    return { content: [{ type: "text", text: `Wrote ${path}` }], details: undefined };
  },
};
