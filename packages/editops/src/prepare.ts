// Server-side entry (issue #99): the first, strict application of an edit,
// followed by the file-format check. Kept out of the package index because
// the check pulls in zod, which the editor bundle does not need for replay.

import { validate } from "@hc/schema/dist/validation";
import type { DesignFile } from "@hc/schema";
import { applyEditOps, markAgentEdit, EditOpError, type EditOp, type EditOpResult } from "./ops";


export interface PreparedEdit {
  /** The file with the edit applied. */
  file: DesignFile;
  /** The operations as applied, with every id filled in: what a live editor
   *  replays, so it lands the same ids the server validated. */
  ops: EditOp[];
  results: EditOpResult[];
}

/**
 * Apply an edit for the first time (strict mode) to a COPY of `file`, then
 * check the result is still a valid design file. A file that was valid before
 * must be valid after, so an edit can never store something an editor cannot
 * open; a file that was already invalid (written by an older or newer client)
 * is not blocked for problems the edit did not cause. Throws EditOpError.
 */
export function prepareEdit(file: DesignFile, ops: EditOp[], newId?: (prefix: string) => string, editId?: string): PreparedEdit {
  const before = validate(file);
  const next = JSON.parse(JSON.stringify(file)) as DesignFile;
  const completed = JSON.parse(JSON.stringify(ops ?? null)) as EditOp[];
  const results = applyEditOps(next, completed, { mode: "strict", newId });
  // The saved file records the edit, so an editor that opens it never
  // replays the edit again (which could revert a later change).
  if (editId) markAgentEdit(next, editId);
  if (before.ok) {
    const after = validate(next);
    if (!after.ok) {
      throw new EditOpError(-1, `the edited design would not be valid at ${after.pointer || "/"}: ${after.message}`);
    }
  }
  return { file: next, ops: completed, results };
}
