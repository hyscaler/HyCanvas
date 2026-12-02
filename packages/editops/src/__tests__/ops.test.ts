import { describe, it, expect } from "vitest";
import { createBlankDesign, createNode } from "@hc/schema";
import type { DesignFile } from "@hc/schema";
import { applyEditOps, replayAgentEdit, hasAgentEdit, EditOpError, type EditOp } from "../ops";
import { prepareEdit } from "../prepare";
import { validate } from "@hc/schema/dist/validation";

let seq = 0;
const ids = (p: string) => `${p}-${++seq}`;

function rect(id: string): Record<string, unknown> {
  return JSON.parse(JSON.stringify(createNode("shape", { id }))) as Record<string, unknown>;
}

function textNode(id: string, text: string): Record<string, unknown> {
  const n = JSON.parse(JSON.stringify(createNode("text", { id }))) as Record<string, unknown> & { content: Record<string, unknown>[] };
  const style = { fontFamily: "Inter", fontStyle: "Bold", fontSize: 48, fill: { type: "solid", color: { srgb: { r: 0, g: 0, b: 0, a: 1 } } } };
  n.content = [{ ...n.content[0], runs: [{ text, style }] }];
  return n;
}

function design(): DesignFile {
  const f = createBlankDesign();
  (f.pages[0] as unknown as { children: unknown[] }).children = [rect("r1"), textNode("t1", "Hello")];
  return f;
}

function video(): DesignFile {
  const f = design();
  f.meta = {
    kind: "video",
    video: {
      stage: { width: 1920, height: 1080 }, fps: 30, durationFrames: 60,
      tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", startFrame: 0, inFrame: 0, outFrame: 60, speed: 1 }] }],
      master: { gainDb: 0 },
    },
  };
  return f;
}

const page0 = (f: DesignFile) => f.pages[0] as unknown as { id: string; children: Record<string, unknown>[] };

describe("scene operations", () => {
  it("adds, updates, moves and removes nodes", () => {
    const f = design();
    const pid = page0(f).id;
    const r = applyEditOps(f, [
      { op: "addNode", pageId: pid, node: rect("r2"), index: 0 },
      { op: "updateNode", nodeId: "r1", set: { opacity: 0.5, name: "Box" } },
      { op: "moveNode", nodeId: "r1", index: 0 },
      { op: "removeNode", nodeId: "r2" },
    ], { mode: "strict", newId: ids });
    expect(r.map((x) => x.status)).toEqual(["applied", "applied", "applied", "applied"]);
    expect(page0(f).children.map((n) => n.id)).toEqual(["r1", "t1"]);
    expect(page0(f).children[0]).toMatchObject({ opacity: 0.5, name: "Box" });
  });

  it("keeps fields it does not know about and removes a key set to null", () => {
    const f = design();
    page0(f).children[0].futureField = { keep: true };
    page0(f).children[0].name = "old";
    applyEditOps(f, [{ op: "updateNode", nodeId: "r1", set: { name: null, opacity: 0.2 } }], { mode: "strict" });
    expect(page0(f).children[0].futureField).toEqual({ keep: true });
    expect("name" in page0(f).children[0]).toBe(false);
  });

  it("refuses to change identity or structure through an update", () => {
    const f = design();
    for (const key of ["id", "type", "children"]) {
      expect(() => applyEditOps(f, [{ op: "updateNode", nodeId: "r1", set: { [key]: "x" } }], { mode: "strict" })).toThrow(EditOpError);
    }
    expect(() => applyEditOps(f, [{ op: "updateNode", nodeId: "r1", set: JSON.parse('{"__proto__": {"x": 1}}') }], { mode: "strict" })).toThrow(EditOpError);
  });

  it("sets plain text keeping the existing style", () => {
    const f = design();
    applyEditOps(f, [{ op: "setText", nodeId: "t1", text: "One\nTwo" }], { mode: "strict" });
    const content = page0(f).children[1].content as { runs: { text: string; style: { fontSize: number } }[] }[];
    expect(content.map((p) => p.runs[0].text)).toEqual(["One", "Two"]);
    expect(content[1].runs[0].style.fontSize).toBe(48);
    expect(() => applyEditOps(f, [{ op: "setText", nodeId: "r1", text: "x" }], { mode: "strict" })).toThrow(/not a text node/);
  });

  it("adds, moves and removes pages, never the last one", () => {
    const f = design();
    const first = page0(f).id;
    const ops: EditOp[] = [{ op: "addPage", page: { name: "Two" } }, { op: "movePage", pageId: first, index: 5 }];
    const r = applyEditOps(f, ops, { mode: "strict", newId: ids });
    expect(f.pages.map((p) => p.id)).toEqual([r[0].id, first]);
    expect(f.pages[0]).toMatchObject({ name: "Two", width: f.pages[1].width, children: [] });
    applyEditOps(f, [{ op: "removePage", pageId: first }], { mode: "strict" });
    expect(() => applyEditOps(f, [{ op: "removePage", pageId: f.pages[0].id }], { mode: "strict" })).toThrow(/at least one page/);
  });

  it("will not move a node into itself", () => {
    const f = design();
    page0(f).children.push({ ...JSON.parse(JSON.stringify(createNode("group", { id: "g1" }))), children: [rect("inner")] });
    expect(() => applyEditOps(f, [{ op: "moveNode", nodeId: "g1", parentId: "inner" }], { mode: "strict" })).toThrow(/inside itself/);
    applyEditOps(f, [{ op: "moveNode", nodeId: "r1", parentId: "g1" }], { mode: "strict" });
    expect((page0(f).children.find((n) => n.id === "g1")!.children as { id: string }[]).map((n) => n.id)).toEqual(["inner", "r1"]);
  });

  it("strict mode refuses missing targets and taken ids", () => {
    const f = design();
    expect(() => applyEditOps(f, [{ op: "updateNode", nodeId: "nope", set: {} }], { mode: "strict" })).toThrow(/not found/);
    expect(() => applyEditOps(f, [{ op: "addNode", pageId: page0(f).id, node: rect("r1") }], { mode: "strict" })).toThrow(/already in use/);
    expect(() => applyEditOps(f, [{ op: "bogus" } as unknown as EditOp], { mode: "strict" })).toThrow(/unknown op/);
  });
});

describe("replay", () => {
  it("is idempotent: the same prepared edit applied twice changes nothing the second time", () => {
    const f = design();
    const live = JSON.parse(JSON.stringify(f)) as DesignFile;
    const pid = page0(f).id;
    const { ops, file } = prepareEdit(f, [
      { op: "addNode", pageId: pid, node: { ...rect("x"), id: undefined } },
      { op: "addPage" },
      { op: "updateNode", nodeId: "r1", set: { opacity: 0.3 } },
      { op: "removeNode", nodeId: "t1" },
    ], ids);
    // Every id the server minted is recorded in the prepared ops.
    expect((ops[0] as { node: { id: string } }).node.id).toBeTruthy();
    expect((ops[1] as { page: { id: string } }).page.id).toBeTruthy();

    applyEditOps(live, ops, { mode: "replay" });
    expect(live).toEqual(file);
    const again = applyEditOps(live, ops, { mode: "replay" });
    expect(again.map((r) => r.status)).toEqual(["skipped", "skipped", "applied", "skipped"]);
    expect(live).toEqual(file);
  });

  it("skips a target someone else already removed instead of failing", () => {
    const f = design();
    page0(f).children = page0(f).children.filter((n) => n.id !== "r1");
    const r = applyEditOps(f, [{ op: "updateNode", nodeId: "r1", set: { opacity: 1 } }], { mode: "replay" });
    expect(r[0].status).toBe("skipped");
  });
});

describe("replayAgentEdit", () => {
  it("applies an edit once per document and never reverts a later change", () => {
    const f = design();
    const ops: EditOp[] = [{ op: "updateNode", nodeId: "r1", set: { opacity: 0.4 } }];
    expect(replayAgentEdit(f, "e1", ops).status).toBe("applied");
    expect(hasAgentEdit(f, "e1")).toBe(true);
    // A person changes the same field afterwards; a second replay of e1 (a
    // lost acknowledgement, another tab) must leave their change alone.
    page0(f).children[0].opacity = 0.9;
    expect(replayAgentEdit(f, "e1", ops).status).toBe("present");
    expect(page0(f).children[0].opacity).toBe(0.9);
  });

  it("leaves the document untouched when the edit no longer fits", () => {
    const f = video();
    const before = JSON.stringify(f);
    const ops: EditOp[] = [
      { op: "updateClip", clipId: "c1", set: { name: "first op applies" } },
      { op: "updateClip", clipId: "c1", set: { outFrame: 0 } },
    ];
    const r = replayAgentEdit(f, "e2", ops);
    expect(r.status).toBe("failed");
    expect(JSON.stringify(f)).toBe(before);
    expect(hasAgentEdit(f, "e2")).toBe(false);
  });

  it("the server's prepared file already records the edit", () => {
    const { file } = prepareEdit(design(), [{ op: "updateNode", nodeId: "r1", set: { opacity: 0.2 } }], ids, "e3");
    expect(replayAgentEdit(file, "e3", []).status).toBe("present");
  });
});

describe("prepareEdit", () => {
  it("does not touch the input and rejects a result that is not a valid design", () => {
    const f = design();
    expect(validate(f).ok).toBe(true);
    const before = JSON.stringify(f);
    expect(() => prepareEdit(f, [{ op: "updateNode", nodeId: "r1", set: { opacity: "loud" } }])).toThrow(/would not be valid/);
    expect(JSON.stringify(f)).toBe(before);
  });

  it("caps the number of operations", () => {
    const ops = Array.from({ length: 201 }, () => ({ op: "removeNode", nodeId: "zz" }) as EditOp);
    expect(() => prepareEdit(design(), ops)).toThrow(/at most 200/);
  });
});

describe("timeline operations", () => {
  it("adds, trims, moves and removes clips and keeps the duration current", () => {
    const f = video();
    const v = () => (f.meta as { video: { durationFrames: number; tracks: { id: string; clips: { id: string; startFrame: number; outFrame: number }[] }[] } }).video;
    applyEditOps(f, [
      { op: "addTrack", track: { kind: "text", name: "Titles" } },
      { op: "addClip", trackId: "v1", clip: { startFrame: 60, outFrame: 30 } },
    ], { mode: "strict", newId: ids });
    expect(v().tracks).toHaveLength(2);
    expect(v().durationFrames).toBe(90);
    const added = v().tracks[0].clips[1].id;
    applyEditOps(f, [{ op: "updateClip", clipId: added, set: { outFrame: 15 } }, { op: "moveClip", clipId: "c1", startFrame: 100 }], { mode: "strict" });
    expect(v().tracks[0].clips.map((c) => c.id)).toEqual([added, "c1"]);
    expect(v().durationFrames).toBe(160);
    applyEditOps(f, [{ op: "removeClip", clipId: "c1" }], { mode: "strict" });
    expect(v().durationFrames).toBe(75);
  });

  it("validates clip timing", () => {
    const f = video();
    expect(() => applyEditOps(f, [{ op: "updateClip", clipId: "c1", set: { speed: 0 } }], { mode: "strict" })).toThrow(/speed/);
    expect(() => applyEditOps(f, [{ op: "updateClip", clipId: "c1", set: { outFrame: 0 } }], { mode: "strict" })).toThrow(/after inFrame/);
    expect(() => applyEditOps(f, [{ op: "addClip", trackId: "v1", clip: { startFrame: 1.5, outFrame: 3 } }], { mode: "strict" })).toThrow(/whole number/);
    // A refused update leaves the clip as it was.
    expect((f.meta as { video: { tracks: { clips: { speed: number }[] }[] } }).video.tracks[0].clips[0].speed).toBe(1);
  });

  it("edits captions", () => {
    const f = video();
    const r = applyEditOps(f, [
      { op: "addCaptionTrack", captions: { lang: "en" } },
    ], { mode: "strict", newId: ids });
    const ct = r[0].id!;
    applyEditOps(f, [
      { op: "setCaptionCue", captionTrackId: ct, cue: { id: "q1", startFrame: 30, endFrame: 45, text: "Later" } },
      { op: "setCaptionCue", captionTrackId: ct, cue: { id: "q0", startFrame: 0, endFrame: 20, text: "First" } },
      { op: "setCaptionCue", captionTrackId: ct, cue: { id: "q1", startFrame: 30, endFrame: 50, text: "Later, longer" } },
    ], { mode: "strict" });
    const cues = (f.meta as { video: { captions: { cues: { id: string; text: string }[] }[] } }).video.captions[0].cues;
    expect(cues.map((c) => c.text)).toEqual(["First", "Later, longer"]);
    applyEditOps(f, [{ op: "removeCaptionCue", captionTrackId: ct, cueId: "q0" }], { mode: "strict" });
    expect(cues).toHaveLength(1);
  });

  it("refuses timeline operations on a design that is not a video", () => {
    expect(() => applyEditOps(design(), [{ op: "removeClip", clipId: "c1" }], { mode: "strict" })).toThrow(/not a video/);
  });
});
