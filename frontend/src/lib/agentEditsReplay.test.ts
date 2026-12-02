// Agent edits (issue #99) replayed into a live DesignDoc: the change reaches
// the shared Y document (so peers and the journal get it), keeps fields it
// does not name, stays off the user's own undo stack, and is recorded in the
// document so a second replay of the same edit changes nothing. Real editor
// store and real Y.Docs; no network or IndexedDB.
import { afterEach, describe, expect, it } from "vitest";
import type { DesignFile, Node } from "@hc/schema";
import { fromDoc } from "@hc/realtime";
import { replayAgentEdit, type EditOp } from "@hc/editops";
import { DesignDoc } from "./ydoc";
import { useEditor } from "@/store/editor";

function fileWith(nodes: Node[]): DesignFile {
  return {
    schemaVersion: 1,
    id: "agent-design",
    title: "Test",
    pages: [{ id: "p1", width: 1080, height: 1080, children: nodes }],
    meta: {},
  } as unknown as DesignFile;
}

function rect(id: string, extra: Record<string, unknown> = {}): Node {
  return {
    id,
    type: "shape",
    shape: "rect",
    transform: { x: 10, y: 10, scaleX: 1, scaleY: 1, rotation: 0 },
    size: { width: 100, height: 80 },
    opacity: 1,
    ...extra,
  } as unknown as Node;
}

let live: DesignDoc | null = null;
afterEach(() => {
  live?.dispose();
  live = null;
});

function replay(doc: DesignDoc, editId: string, ops: EditOp[]): string {
  let status = "";
  doc.applyExternalEdit(() => {
    const result = replayAgentEdit(useEditor.getState().doc as DesignFile, editId, ops);
    status = result.status;
    if (result.status === "applied") useEditor.setState((s) => ({ rev: s.rev + 1 }));
  });
  return status;
}

describe("agent edit replay into a live doc", () => {
  it("reaches the shared document, keeps unknown fields, and is not undoable by the user", () => {
    useEditor.getState().loadDoc(fileWith([rect("r1", { futureField: { keep: true } })]));
    live = new DesignDoc("agent-design", null);
    live.seedIfEmpty(useEditor.getState().doc);

    // The user makes an edit of their own first.
    const own = useEditor.getState().doc.pages[0].children[0] as unknown as Record<string, unknown>;
    own.name = "Mine";
    useEditor.setState((s) => ({ rev: s.rev + 1 }));
    live.applyExternalEdit(() => {}); // a no-op external edit must not disturb the stack
    const undoBefore = (live as unknown as { undoMgr: { undoStack: unknown[] } }).undoMgr.undoStack.length;

    const ops: EditOp[] = [
      { op: "updateNode", nodeId: "r1", set: { opacity: 0.4 } },
      { op: "addNode", pageId: "p1", node: rect("agent-node") as unknown as Record<string, unknown> },
    ];
    expect(replay(live, "edit-1", ops)).toBe("applied");

    const shared = fromDoc(live.ydoc);
    const nodes = shared.pages[0].children as unknown as Record<string, unknown>[];
    expect(nodes.map((n) => n.id)).toEqual(["r1", "agent-node"]);
    expect(nodes[0]).toMatchObject({ opacity: 0.4, name: "Mine", futureField: { keep: true } });

    // The agent's change is not on the user's undo stack: undo reverts the
    // user's own rename and leaves the agent edit in place.
    expect((live as unknown as { undoMgr: { undoStack: unknown[] } }).undoMgr.undoStack.length).toBe(undoBefore);
    useEditor.getState().undo();
    const afterUndo = fromDoc(live.ydoc).pages[0].children as unknown as Record<string, unknown>[];
    expect(afterUndo[0].name).toBeUndefined();
    expect(afterUndo[0].opacity).toBe(0.4);
    expect(afterUndo.map((n) => n.id)).toEqual(["r1", "agent-node"]);

    // The shared document records the edit, so peers and a later replay of
    // the same edit (a lost acknowledgement) change nothing.
    expect((fromDoc(live.ydoc).meta as Record<string, unknown>).agentEditIds).toEqual(["edit-1"]);
    const before = JSON.stringify(fromDoc(live.ydoc));
    expect(replay(live, "edit-1", ops)).toBe("present");
    expect(JSON.stringify(fromDoc(live.ydoc))).toBe(before);
  });
});
