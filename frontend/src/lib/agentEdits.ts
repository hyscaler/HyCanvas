// Live merge of agent edits (issue #99). An edit made through an API key or
// the MCP edit_design tool is saved by the server as a version and left
// "pending" with its @hc/editops operations. A connected editor replays it
// here into the live document, through the same store -> Y path as a local
// edit, so every collaborator sees it and the journal records it; then it
// saves and tells the server the edit is applied.
//
// Exactly one editor replays each edit: the server hands out a short claim.
// The document records every edit it holds (meta.agentEditIds), and replay
// skips an edit the document already records, so a document freshly loaded
// from the saved version is left as it is and a replay never reverts a change
// made after the edit. An edit that no longer fits the live document is
// reported as skipped and leaves the document untouched.

import { replayAgentEdit, type EditOp } from "@hc/editops";
import type { DesignFile } from "@hc/schema";
import { oc } from "@/lib/sdk";
import { useEditor } from "@/store/editor";
import { usePresence } from "@/store/presence";
import type { DesignDoc } from "@/lib/ydoc";

/** How long to wait for a connected peer's state before replaying into an
 *  empty live doc. A peer that holds state answers the sync handshake well
 *  within this; one that does not is as empty as we are (nobody has edited
 *  the design since it was saved), and the replay then seeds the room from
 *  the saved file the way a first local edit does. */
const PEER_SYNC_WAIT_MS = 2000;

const TIMELINE_OPS = new Set([
  "addTrack", "updateTrack", "removeTrack", "addClip", "updateClip", "removeClip", "moveClip",
  "addCaptionTrack", "setCaptionCue", "removeCaptionCue",
]);

let running = false;
let rerun = false;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Whether this client may replay into `doc` right now. */
function canReplay(designId: string, doc: DesignDoc): boolean {
  const presence = usePresence.getState();
  const editor = useEditor.getState();
  return (
    doc.branch === null && // agent edits target the main lineage
    doc.storeIsOwn && // right after a branch switch the store holds the branch
    presence.self?.role === "editor" &&
    presence.canEdit() &&
    !editor.preview && // never replay into a historical preview
    editor.doc.id === designId
  );
}

/**
 * Replay this design's pending agent edits, oldest first. Safe to call often:
 * concurrent calls coalesce into one more pass. `getDoc` returns the live
 * binding, which can change while this runs (a route change).
 */
export async function replayPendingAgentEdits(designId: string, getDoc: () => DesignDoc | null): Promise<void> {
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  try {
    do {
      rerun = false;
      await replayOnce(designId, getDoc);
    } while (rerun);
  } finally {
    running = false;
  }
}

async function replayOnce(designId: string, getDoc: () => DesignDoc | null): Promise<void> {
  const doc = getDoc();
  if (!doc || doc.designId !== designId || !canReplay(designId, doc)) return;
  let pending;
  try {
    pending = (await oc.pendingAgentEdits(designId)).items;
  } catch {
    return; // offline or no access: the next trigger retries
  }
  if (!pending.length) return;

  // Let the offline copy load first, and give connected peers a moment to send
  // their state, so the replay lands on the real document.
  await doc.whenLocalLoaded();
  if (!doc.hasState && Object.keys(usePresence.getState().peers).length > 0) {
    for (let waited = 0; waited < PEER_SYNC_WAIT_MS && !doc.hasState; waited += 250) await sleep(250);
  }

  const clientId = usePresence.getState().self?.clientId;
  if (!clientId) return;
  let changed = false;
  const done: { id: string; outcome: "applied" | "skipped" }[] = [];
  for (const edit of pending) {
    if (getDoc() !== doc || !canReplay(designId, doc)) break;
    try {
      await oc.claimAgentEdit(designId, edit.id, clientId);
    } catch {
      continue; // another editor holds it, or it was just applied
    }
    const ops = edit.ops as EditOp[];
    let outcome: "applied" | "skipped" = "applied";
    doc.applyExternalEdit(() => {
      const file = useEditor.getState().doc as DesignFile;
      const result = replayAgentEdit(file, edit.id, ops);
      if (result.status === "failed") {
        // The live document moved on in a way this edit cannot apply over;
        // the saved version still has it. Nothing was changed here.
        console.warn("[agentEdits] edit no longer fits the live document", edit.id, result.error);
        outcome = "skipped";
        return;
      }
      if (result.status === "present") return;
      // Surfaces that select doc.meta.video re-render on a new object.
      const meta = file.meta as Record<string, unknown>;
      file.meta = ops.some((o) => TIMELINE_OPS.has(o.op)) ? { ...meta, video: structuredClone(meta.video) } : { ...meta };
      useEditor.setState((s) => ({ rev: s.rev + 1 }));
      changed = true;
    });
    done.push({ id: edit.id, outcome });
  }
  if (!done.length) return;

  // Save what collaborators now see, then confirm. A failed save (offline, a
  // brand lock) does not undo the merge: the live document and the journal
  // already hold it, and the server saved the edit as its own version.
  if (changed) {
    try {
      const file = doc.hasState ? doc.snapshot() : (useEditor.getState().doc as DesignFile);
      await oc.saveSnapshot(designId, { file, kind: "auto" });
    } catch {
      /* best effort */
    }
  }
  for (const { id, outcome } of done) {
    try {
      await oc.markAgentEditApplied(designId, id, clientId, outcome);
    } catch {
      /* the lease lapses and another pass finds the edit recorded in the
         document, so it changes nothing */
    }
  }
}
