// Edit operations over the open design file (issue #99). An agent, through the
// API or the MCP server, describes a change as a list of these operations
// instead of sending a whole file. The same code applies them on the server
// (to validate the edit and to save it when nobody has the design open) and in
// a live editor (so the change enters the shared CRDT document and reaches
// every collaborator), which is what keeps the two from drifting.
//
// Two modes:
//
//   "strict"  The first application, on the server. Every target must exist,
//             every new id must be free, and malformed input throws an
//             EditOpError naming the operation. Ids the caller left out are
//             assigned here, so the stored operations are fully determined.
//
//   "replay"  A live editor applying operations the server already accepted.
//             An add whose id is already present is skipped, and an update,
//             move or remove whose target is gone is skipped. Updates DO set
//             their values again, so replaying an edit over a newer human
//             change would revert it. That is why a whole edit is replayed
//             through replayAgentEdit, which records the edit's id in the
//             document and never applies an edit the document already holds.
//
// Nodes and pages are edited in place and only the named keys are touched, so
// fields this version does not know about survive an edit (the zero data loss
// rule in CLAUDE.md: a rebuilt node would drop them).

import type { DesignFile, Page } from "@hc/schema";
import { projectDurationFrames, type Clip, type Track, type VideoProject, type CaptionTrack } from "@hc/timeline";

type Json = Record<string, unknown>;

export type EditOp =
  | { op: "addPage"; page?: Json; index?: number }
  | { op: "updatePage"; pageId: string; set: Json }
  | { op: "removePage"; pageId: string }
  | { op: "movePage"; pageId: string; index: number }
  | { op: "addNode"; pageId: string; parentId?: string; index?: number; node: Json }
  | { op: "updateNode"; nodeId: string; set: Json }
  | { op: "removeNode"; nodeId: string }
  | { op: "moveNode"; nodeId: string; pageId?: string; parentId?: string; index?: number }
  | { op: "setText"; nodeId: string; text: string }
  | { op: "addTrack"; track: Json; index?: number }
  | { op: "updateTrack"; trackId: string; set: Json }
  | { op: "removeTrack"; trackId: string }
  | { op: "addClip"; trackId: string; clip: Json }
  | { op: "updateClip"; clipId: string; set: Json }
  | { op: "removeClip"; clipId: string }
  | { op: "moveClip"; clipId: string; startFrame?: number; trackId?: string }
  | { op: "addCaptionTrack"; captions: Json }
  | { op: "setCaptionCue"; captionTrackId: string; cue: Json }
  | { op: "removeCaptionCue"; captionTrackId: string; cueId: string };

export const EDIT_OP_NAMES = [
  "addPage", "updatePage", "removePage", "movePage",
  "addNode", "updateNode", "removeNode", "moveNode", "setText",
  "addTrack", "updateTrack", "removeTrack",
  "addClip", "updateClip", "removeClip", "moveClip",
  "addCaptionTrack", "setCaptionCue", "removeCaptionCue",
] as const;

/** Upper bound on operations in one edit; a bigger change is several edits. */
export const MAX_EDIT_OPS = 200;

export type EditMode = "strict" | "replay";

export class EditOpError extends Error {
  constructor(readonly index: number, message: string) {
    super(`operation ${index}: ${message}`);
    this.name = "EditOpError";
  }
}

export interface EditOpResult {
  op: string;
  /** "applied", or "skipped" in replay mode when the change is already there
   *  or its target is gone. */
  status: "applied" | "skipped";
  /** The id the operation created or acted on. */
  id?: string;
}

export interface ApplyOptions {
  mode: EditMode;
  /** Mints an id for anything the caller added without one (strict mode). */
  newId?: (prefix: string) => string;
}

// Keys an update may not set: identity and structure have their own operations.
const PAGE_FIXED = new Set(["id", "children"]);
const NODE_FIXED = new Set(["id", "type", "children"]);
const TRACK_FIXED = new Set(["id", "clips"]);
const CLIP_FIXED = new Set(["id"]);
const TRACK_KINDS = new Set(["video", "audio", "text", "effects", "overlay"]);
const CONTAINER_TYPES = new Set(["group", "frame", "grid", "boolean"]);

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function defaultNewId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Shallow-merge `set` into `target`: a null value removes the key. Fixed keys
 *  are refused (strict) rather than silently ignored. */
function mergeInto(target: Json, set: Json, fixed: Set<string>, fail: (m: string) => never): void {
  for (const k of Object.keys(set)) {
    if (fixed.has(k)) fail(`"${k}" cannot be changed with this operation`);
    if (k === "__proto__" || k === "constructor" || k === "prototype") fail(`"${k}" is not a valid key`);
  }
  for (const [k, v] of Object.entries(set)) {
    if (v === null) delete target[k];
    else target[k] = clone(v);
  }
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

function clampIndex(i: unknown, len: number): number {
  if (typeof i !== "number" || !Number.isFinite(i)) return len;
  return Math.max(0, Math.min(len, Math.trunc(i)));
}

// --- scene lookup ----------------------------------------------------------

interface NodeLoc {
  node: Json;
  siblings: Json[];
  index: number;
  page: Page;
  parent: Json | null;
}

function walk(nodes: Json[], page: Page, parent: Json | null, fn: (loc: NodeLoc) => boolean | void): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!isObj(n)) continue;
    if (fn({ node: n, siblings: nodes, index: i, page, parent }) === true) return true;
    const kids = n.children;
    if (Array.isArray(kids) && walk(kids as Json[], page, n, fn)) return true;
  }
  return false;
}

function findNode(file: DesignFile, id: string): NodeLoc | null {
  let found: NodeLoc | null = null;
  for (const page of file.pages) {
    if (walk(page.children as unknown as Json[], page, null, (loc) => {
      if (loc.node.id === id) {
        found = loc;
        return true;
      }
    })) break;
  }
  return found;
}

function allNodeIds(file: DesignFile): Set<string> {
  const ids = new Set<string>();
  for (const page of file.pages) {
    walk(page.children as unknown as Json[], page, null, ({ node }) => {
      if (typeof node.id === "string") ids.add(node.id);
    });
  }
  return ids;
}

function contains(node: Json, id: string): boolean {
  const kids = node.children;
  if (!Array.isArray(kids)) return false;
  for (const k of kids) {
    if (isObj(k) && (k.id === id || contains(k, id))) return true;
  }
  return false;
}

/** Give every node in a new subtree an id, checking none collides. */
function assignNodeIds(node: Json, taken: Set<string>, newId: (p: string) => string, fail: (m: string) => never): void {
  if (!str(node.type)) fail("every node needs a string \"type\"");
  if (node.id === undefined) node.id = newId("node");
  if (!str(node.id)) fail("a node id must be a non-empty string");
  if (taken.has(node.id as string)) fail(`node id "${node.id}" is already in use`);
  taken.add(node.id as string);
  if (node.children !== undefined) {
    if (!Array.isArray(node.children)) fail(`node "${node.id}" children must be an array`);
    for (const c of node.children as unknown[]) {
      if (!isObj(c)) fail(`node "${node.id}" has a child that is not an object`);
      assignNodeIds(c, taken, newId, fail);
    }
  }
}

// --- text ------------------------------------------------------------------

/** Replace a text node's content with plain text, one paragraph per line,
 *  keeping the first paragraph's style and the first run's character style so
 *  the text keeps its look. */
function setPlainText(node: Json, text: string, fail: (m: string) => never): void {
  if (node.type !== "text") fail(`node "${node.id}" is not a text node`);
  const content = Array.isArray(node.content) ? (node.content as Json[]) : [];
  const firstPara = content.find(isObj);
  const firstRun = firstPara && Array.isArray(firstPara.runs) ? (firstPara.runs as unknown[]).find(isObj) : undefined;
  if (!firstPara || !firstRun) fail(`text node "${node.id}" has no existing paragraph to take its style from`);
  const paraTemplate = { ...(firstPara as Json) };
  delete paraTemplate.runs;
  const runTemplate = { ...(firstRun as Json) };
  node.content = text.split(/\r?\n/).map((line) => {
    const para = clone(paraTemplate);
    para.runs = line.length ? [{ ...clone(runTemplate), text: line }] : [];
    return para;
  });
}

// --- video -----------------------------------------------------------------

function videoOf(file: DesignFile, fail: (m: string) => never): VideoProject {
  const meta = file.meta as Json | undefined;
  const v = meta?.video;
  if (meta?.kind !== "video" || !isObj(v) || !Array.isArray((v as Json).tracks)) {
    fail("this design is not a video, so it has no timeline");
  }
  return v as unknown as VideoProject;
}

function findClipLoc(video: VideoProject, clipId: string): { track: Track; index: number } | null {
  for (const track of video.tracks) {
    const index = track.clips.findIndex((c) => c.id === clipId);
    if (index >= 0) return { track, index };
  }
  return null;
}

function checkClip(c: Json, fail: (m: string) => never): void {
  for (const k of ["startFrame", "inFrame", "outFrame"]) {
    const v = c[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) fail(`clip "${k}" must be a whole number of frames, 0 or more`);
  }
  if ((c.outFrame as number) <= (c.inFrame as number)) fail("clip outFrame must be after inFrame");
  if (typeof c.speed !== "number" || !Number.isFinite(c.speed) || c.speed === 0) fail("clip speed must be a non-zero number");
}

function checkCue(c: Json, fail: (m: string) => never): void {
  if (!str(c.id)) fail("a caption cue needs an id");
  for (const k of ["startFrame", "endFrame"]) {
    const v = c[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) fail(`cue "${k}" must be a whole number of frames, 0 or more`);
  }
  if ((c.endFrame as number) <= (c.startFrame as number)) fail("cue endFrame must be after startFrame");
  if (typeof c.text !== "string") fail("cue text must be a string");
}

function sortTrack(track: Track): void {
  track.clips.sort((a, b) => a.startFrame - b.startFrame);
}

function refreshDuration(video: VideoProject): void {
  video.durationFrames = Math.max(projectDurationFrames(video), video.minDurationFrames ?? 0);
}

// --- apply -----------------------------------------------------------------

/**
 * Apply `ops` to `file` IN PLACE and report what each did. In strict mode the
 * operations are also completed (missing ids assigned) in place, so the caller
 * stores exactly what was applied. Throws EditOpError on the first operation
 * that cannot apply; in strict mode the caller must work on a copy, since the
 * operations before the failing one have already changed it.
 */
export function applyEditOps(file: DesignFile, ops: EditOp[], opts: ApplyOptions): EditOpResult[] {
  const strict = opts.mode === "strict";
  const newId = opts.newId ?? defaultNewId;
  if (!Array.isArray(ops)) throw new EditOpError(0, "ops must be an array");
  if (ops.length > MAX_EDIT_OPS) throw new EditOpError(0, `at most ${MAX_EDIT_OPS} operations per edit`);
  const results: EditOpResult[] = [];

  ops.forEach((raw, i) => {
    const fail: (m: string) => never = (m) => {
      throw new EditOpError(i, m);
    };
    if (!isObj(raw) || !str(raw.op)) fail("each operation needs an \"op\" name");
    const o = raw as Json;
    const done = (id?: string): void => void results.push({ op: o.op as string, status: "applied", id });
    // Replay tolerates a change that is already there or a target that is
    // gone; strict refuses it with the message.
    const skip = (m: string, id?: string): void => {
      if (strict) fail(m);
      results.push({ op: o.op as string, status: "skipped", id });
    };

    switch (o.op) {
      case "addPage": {
        const page = (isObj(o.page) ? o.page : {}) as Json;
        if (page.id === undefined && strict) page.id = newId("page");
        if (!str(page.id)) fail("the new page needs an id");
        if (file.pages.some((p) => p.id === page.id)) return skip(`page id "${page.id}" is already in use`, page.id as string);
        const first = file.pages[0] as unknown as Json | undefined;
        const fresh: Json = { width: first?.width ?? 1920, height: first?.height ?? 1080, children: [], ...clone(page) };
        if (!Array.isArray(fresh.children)) fail("page children must be an array");
        if (strict) {
          const taken = allNodeIds(file);
          for (const c of fresh.children as unknown[]) {
            if (!isObj(c)) fail("page children must be objects");
            assignNodeIds(c, taken, newId, fail);
          }
          // Record the completed page so a replay adds the same ids.
          o.page = clone(fresh);
        }
        file.pages.splice(clampIndex(o.index, file.pages.length), 0, fresh as unknown as Page);
        return done(page.id as string);
      }
      case "updatePage": {
        if (!str(o.pageId) || !isObj(o.set)) fail("updatePage needs pageId and set");
        const page = file.pages.find((p) => p.id === o.pageId);
        if (!page) return skip(`page "${o.pageId}" not found`, o.pageId as string);
        mergeInto(page as unknown as Json, o.set as Json, PAGE_FIXED, fail);
        return done(page.id);
      }
      case "removePage": {
        if (!str(o.pageId)) fail("removePage needs pageId");
        const idx = file.pages.findIndex((p) => p.id === o.pageId);
        if (idx < 0) return skip(`page "${o.pageId}" not found`, o.pageId as string);
        if (file.pages.length === 1) fail("a design must keep at least one page");
        file.pages.splice(idx, 1);
        return done(o.pageId as string);
      }
      case "movePage": {
        if (!str(o.pageId) || typeof o.index !== "number") fail("movePage needs pageId and index");
        const idx = file.pages.findIndex((p) => p.id === o.pageId);
        if (idx < 0) return skip(`page "${o.pageId}" not found`, o.pageId as string);
        const [page] = file.pages.splice(idx, 1);
        file.pages.splice(clampIndex(o.index, file.pages.length), 0, page);
        return done(page.id);
      }
      case "addNode": {
        if (!str(o.pageId) || !isObj(o.node)) fail("addNode needs pageId and node");
        const node = o.node as Json;
        if (str(node.id) && findNode(file, node.id as string)) return skip(`node id "${node.id}" is already in use`, node.id as string);
        const page = file.pages.find((p) => p.id === o.pageId);
        if (!page) return skip(`page "${o.pageId}" not found`);
        let siblings = page.children as unknown as Json[];
        if (o.parentId !== undefined) {
          if (!str(o.parentId)) fail("parentId must be a string");
          const parent = findNode(file, o.parentId as string);
          if (!parent || parent.page.id !== page.id) return skip(`parent "${o.parentId}" not found on page "${page.id}"`);
          if (!Array.isArray(parent.node.children)) fail(`node "${o.parentId}" cannot hold children`);
          siblings = parent.node.children as Json[];
        }
        if (strict) assignNodeIds(node, allNodeIds(file), newId, fail);
        else if (!str(node.id)) fail("node id missing");
        siblings.splice(clampIndex(o.index, siblings.length), 0, clone(node));
        return done(node.id as string);
      }
      case "updateNode": {
        if (!str(o.nodeId) || !isObj(o.set)) fail("updateNode needs nodeId and set");
        const loc = findNode(file, o.nodeId as string);
        if (!loc) return skip(`node "${o.nodeId}" not found`, o.nodeId as string);
        mergeInto(loc.node, o.set as Json, NODE_FIXED, fail);
        return done(o.nodeId as string);
      }
      case "removeNode": {
        if (!str(o.nodeId)) fail("removeNode needs nodeId");
        const loc = findNode(file, o.nodeId as string);
        if (!loc) return skip(`node "${o.nodeId}" not found`, o.nodeId as string);
        loc.siblings.splice(loc.index, 1);
        return done(o.nodeId as string);
      }
      case "moveNode": {
        if (!str(o.nodeId)) fail("moveNode needs nodeId");
        const loc = findNode(file, o.nodeId as string);
        if (!loc) return skip(`node "${o.nodeId}" not found`, o.nodeId as string);
        const page = o.pageId === undefined ? loc.page : file.pages.find((p) => p.id === o.pageId);
        if (!page) return skip(`page "${o.pageId}" not found`, o.nodeId as string);
        let siblings = page.children as unknown as Json[];
        if (o.parentId !== undefined) {
          if (!str(o.parentId)) fail("parentId must be a string");
          if (o.parentId === o.nodeId || contains(loc.node, o.parentId as string)) fail("a node cannot move inside itself");
          const parent = findNode(file, o.parentId as string);
          if (!parent || parent.page.id !== page.id) return skip(`parent "${o.parentId}" not found on page "${page.id}"`, o.nodeId as string);
          if (!Array.isArray(parent.node.children) || !CONTAINER_TYPES.has(parent.node.type as string)) fail(`node "${o.parentId}" cannot hold children`);
          siblings = parent.node.children as Json[];
        }
        loc.siblings.splice(loc.index, 1);
        siblings.splice(clampIndex(o.index, siblings.length), 0, loc.node);
        return done(o.nodeId as string);
      }
      case "setText": {
        if (!str(o.nodeId) || typeof o.text !== "string") fail("setText needs nodeId and text");
        const loc = findNode(file, o.nodeId as string);
        if (!loc) return skip(`node "${o.nodeId}" not found`, o.nodeId as string);
        setPlainText(loc.node, o.text as string, fail);
        return done(o.nodeId as string);
      }

      case "addTrack": {
        const video = videoOf(file, fail);
        if (!isObj(o.track)) fail("addTrack needs track");
        const t = o.track as Json;
        if (!TRACK_KINDS.has(t.kind as string)) fail("track kind must be video, audio, text, effects or overlay");
        if (t.id === undefined && strict) t.id = newId("track");
        if (!str(t.id)) fail("the new track needs an id");
        if (video.tracks.some((x) => x.id === t.id)) return skip(`track id "${t.id}" is already in use`, t.id as string);
        const fresh = { ...clone(t), clips: [] } as unknown as Track;
        video.tracks.splice(clampIndex(o.index, video.tracks.length), 0, fresh);
        return done(t.id as string);
      }
      case "updateTrack": {
        const video = videoOf(file, fail);
        if (!str(o.trackId) || !isObj(o.set)) fail("updateTrack needs trackId and set");
        const track = video.tracks.find((t) => t.id === o.trackId);
        if (!track) return skip(`track "${o.trackId}" not found`, o.trackId as string);
        if ("kind" in (o.set as Json) && !TRACK_KINDS.has((o.set as Json).kind as string)) fail("track kind must be video, audio, text, effects or overlay");
        mergeInto(track as unknown as Json, o.set as Json, TRACK_FIXED, fail);
        return done(track.id);
      }
      case "removeTrack": {
        const video = videoOf(file, fail);
        if (!str(o.trackId)) fail("removeTrack needs trackId");
        const idx = video.tracks.findIndex((t) => t.id === o.trackId);
        if (idx < 0) return skip(`track "${o.trackId}" not found`, o.trackId as string);
        video.tracks.splice(idx, 1);
        refreshDuration(video);
        return done(o.trackId as string);
      }
      case "addClip": {
        const video = videoOf(file, fail);
        if (!str(o.trackId) || !isObj(o.clip)) fail("addClip needs trackId and clip");
        const c = o.clip as Json;
        if (c.id === undefined && strict) c.id = newId("clip");
        if (!str(c.id)) fail("the new clip needs an id");
        if (findClipLoc(video, c.id as string)) return skip(`clip id "${c.id}" is already in use`, c.id as string);
        const track = video.tracks.find((t) => t.id === o.trackId);
        if (!track) return skip(`track "${o.trackId}" not found`, c.id as string);
        if (c.speed === undefined) c.speed = 1;
        if (c.inFrame === undefined) c.inFrame = 0;
        checkClip(c, fail);
        track.clips.push(clone(c) as unknown as Clip);
        sortTrack(track);
        refreshDuration(video);
        return done(c.id as string);
      }
      case "updateClip": {
        const video = videoOf(file, fail);
        if (!str(o.clipId) || !isObj(o.set)) fail("updateClip needs clipId and set");
        const loc = findClipLoc(video, o.clipId as string);
        if (!loc) return skip(`clip "${o.clipId}" not found`, o.clipId as string);
        const next = clone(loc.track.clips[loc.index]) as unknown as Json;
        mergeInto(next, o.set as Json, CLIP_FIXED, fail);
        checkClip(next, fail);
        mergeInto(loc.track.clips[loc.index] as unknown as Json, o.set as Json, CLIP_FIXED, fail);
        sortTrack(loc.track);
        refreshDuration(video);
        return done(o.clipId as string);
      }
      case "removeClip": {
        const video = videoOf(file, fail);
        if (!str(o.clipId)) fail("removeClip needs clipId");
        const loc = findClipLoc(video, o.clipId as string);
        if (!loc) return skip(`clip "${o.clipId}" not found`, o.clipId as string);
        loc.track.clips.splice(loc.index, 1);
        refreshDuration(video);
        return done(o.clipId as string);
      }
      case "moveClip": {
        const video = videoOf(file, fail);
        if (!str(o.clipId)) fail("moveClip needs clipId");
        if (o.startFrame !== undefined && (typeof o.startFrame !== "number" || !Number.isInteger(o.startFrame) || o.startFrame < 0)) {
          fail("startFrame must be a whole number of frames, 0 or more");
        }
        const loc = findClipLoc(video, o.clipId as string);
        if (!loc) return skip(`clip "${o.clipId}" not found`, o.clipId as string);
        let dest = loc.track;
        if (o.trackId !== undefined) {
          const t = video.tracks.find((x) => x.id === o.trackId);
          if (!t) return skip(`track "${o.trackId}" not found`, o.clipId as string);
          dest = t;
        }
        const clip = loc.track.clips[loc.index];
        if (typeof o.startFrame === "number") clip.startFrame = o.startFrame;
        if (dest !== loc.track) {
          loc.track.clips.splice(loc.index, 1);
          dest.clips.push(clip);
        }
        sortTrack(dest);
        refreshDuration(video);
        return done(clip.id);
      }
      case "addCaptionTrack": {
        const video = videoOf(file, fail);
        if (!isObj(o.captions)) fail("addCaptionTrack needs captions");
        const c = o.captions as Json;
        if (!str(c.lang)) fail("a caption track needs a lang (BCP 47 tag)");
        if (c.id === undefined && strict) c.id = newId("captions");
        if (!str(c.id)) fail("the new caption track needs an id");
        const list = (video.captions ??= []);
        if (list.some((t) => t.id === c.id)) return skip(`caption track id "${c.id}" is already in use`, c.id as string);
        const cues = Array.isArray(c.cues) ? (c.cues as unknown[]) : [];
        for (const cue of cues) {
          if (!isObj(cue)) fail("caption cues must be objects");
          if (cue.id === undefined && strict) cue.id = newId("cue");
          checkCue(cue, fail);
        }
        list.push({ source: "manual", style: {}, ...clone(c), cues: clone(cues) } as unknown as CaptionTrack);
        return done(c.id as string);
      }
      case "setCaptionCue": {
        const video = videoOf(file, fail);
        if (!str(o.captionTrackId) || !isObj(o.cue)) fail("setCaptionCue needs captionTrackId and cue");
        const ct = (video.captions ?? []).find((t) => t.id === o.captionTrackId);
        const cue = o.cue as Json;
        if (cue.id === undefined && strict) cue.id = newId("cue");
        if (!ct) return skip(`caption track "${o.captionTrackId}" not found`, cue.id as string);
        checkCue(cue, fail);
        const at = ct.cues.findIndex((x) => x.id === cue.id);
        const value = clone(cue) as unknown as CaptionTrack["cues"][number];
        if (at >= 0) Object.assign(ct.cues[at], value);
        else ct.cues.push(value);
        ct.cues.sort((a, b) => a.startFrame - b.startFrame);
        return done(cue.id as string);
      }
      case "removeCaptionCue": {
        const video = videoOf(file, fail);
        if (!str(o.captionTrackId) || !str(o.cueId)) fail("removeCaptionCue needs captionTrackId and cueId");
        const ct = (video.captions ?? []).find((t) => t.id === o.captionTrackId);
        const at = ct ? ct.cues.findIndex((x) => x.id === o.cueId) : -1;
        if (!ct || at < 0) return skip(`cue "${o.cueId}" not found`, o.cueId as string);
        ct.cues.splice(at, 1);
        return done(o.cueId as string);
      }
      default:
        fail(`unknown op "${String(o.op)}"`);
    }
  });
  return results;
}


// --- whole-edit replay with an applied marker --------------------------------

/** Where a document records the agent edits it already holds (issue #99): the
 *  ids of the most recent edits, newest last. Rides in `meta`, which is
 *  free-form, so older clients keep it untouched. */
export const AGENT_EDITS_META_KEY = "agentEditIds";
const AGENT_EDITS_KEPT = 100;

/** Whether the document already holds the agent edit `editId`. */
export function hasAgentEdit(file: DesignFile, editId: string): boolean {
  const ids = (file.meta as Json | undefined)?.[AGENT_EDITS_META_KEY];
  return Array.isArray(ids) && ids.includes(editId);
}

/** Record that the document holds the agent edit `editId`. */
export function markAgentEdit(file: DesignFile, editId: string): void {
  const meta = ((file.meta as Json | undefined) ?? {}) as Json;
  const prev = Array.isArray(meta[AGENT_EDITS_META_KEY]) ? (meta[AGENT_EDITS_META_KEY] as unknown[]).filter((x) => x !== editId) : [];
  prev.push(editId);
  meta[AGENT_EDITS_META_KEY] = prev.slice(-AGENT_EDITS_KEPT);
  file.meta = meta;
}

export type ReplayOutcome =
  /** The document already held the edit; nothing changed. */
  | { status: "present" }
  /** The edit was applied and recorded. */
  | { status: "applied"; results: EditOpResult[] }
  /** The edit no longer fits this document (a target was changed in a way
   *  the edit cannot apply over); nothing changed. */
  | { status: "failed"; error: string };

/**
 * Replay one whole agent edit onto `file` IN PLACE, at most once per
 * document: an edit the document already records is skipped, so a replay can
 * never revert a change made after it. The edit is tried on a copy first and
 * applied only when every operation goes through, so a failing edit leaves
 * the document exactly as it was.
 */
export function replayAgentEdit(file: DesignFile, editId: string, ops: EditOp[]): ReplayOutcome {
  if (hasAgentEdit(file, editId)) return { status: "present" };
  try {
    applyEditOps(JSON.parse(JSON.stringify(file)) as DesignFile, JSON.parse(JSON.stringify(ops)) as EditOp[], { mode: "replay" });
  } catch (err) {
    return { status: "failed", error: err instanceof Error ? err.message : String(err) };
  }
  const results = applyEditOps(file, ops, { mode: "replay" });
  markAgentEdit(file, editId);
  return { status: "applied", results };
}
