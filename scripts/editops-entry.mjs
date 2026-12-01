// Entry for the server-side edit bundle (backend/internal/editops/editops.js).
// Bundled by scripts/build-editops.mjs and executed inside the Go binary by
// goja, so the API applies an agent's edit with the same @hc/editops code a
// live editor runs when it replays that edit (issue #99).
//
// The Go side passes the saved file, the new operations, a random seed for
// new ids and the edit's id, and gets back the edited file (which records the
// edit's id, so an editor never replays it twice), the completed operations
// and the per-operation results. An operation that cannot apply throws an
// EditOpError, whose message names the operation.

import { prepareEdit } from "../packages/editops/dist/prepare.js";

globalThis.__hcPrepareEdit = (fileJson, opsJson, seed, editId) => {
  let n = 0;
  const newId = (prefix) => `${prefix}-${seed}-${(++n).toString(36)}`;
  const out = prepareEdit(JSON.parse(fileJson), JSON.parse(opsJson), newId, editId);
  return JSON.stringify(out);
};
