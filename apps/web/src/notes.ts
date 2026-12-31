import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

/** Notes in the conversation's own database. */
export function noteTools(sql: SqlStorage) {
  sql.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
  const saveNote = defineTool({
    name: "save_note",
    description: "Save a note for later.",
    parameters: obj({ text: str() }),
    execute: async ({ text }) => {
      sql.exec("INSERT INTO notes (text) VALUES (?)", text);
      const { count } = sql.exec<{ count: number }>("SELECT count(*) AS count FROM notes").one();
      const output = `saved ${text}, ${String(count)} in total`;
      return Promise.resolve({ output: [{ type: "text", text: output }] });
    },
  });
  const listNotes = defineTool({
    name: "list_notes",
    description: "List every saved note.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const notes = sql.exec<{ text: string }>("SELECT text FROM notes ORDER BY id").toArray();
      const text = notes.map((note) => `- ${note.text}`).join("\n") || "No notes yet.";
      return Promise.resolve({ output: [{ type: "text", text }] });
    },
  });
  return [saveNote, listNotes];
}
