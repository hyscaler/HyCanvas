// Agent edits (issue #99): an API key or the MCP edit_design tool changes an
// existing design with @hc/editops operations, and the change merges live
// into any editor that has the design open.
//
// A design's live state is a CRDT document held by the editors; the server
// only relays and journals it. So an edit takes two paths at once:
//
//  1. The server catches the saved file up with the journal, applies the
//     operations strictly (editops.Prepare), checks the brand lock as the
//     key's user, and saves the result as a version that records the edit's
//     id. REST reads and exports see the change at once.
//  2. The completed operations are stored as a pending edit (before the
//     version, so an open editor always hears about it) and announced on the
//     design's realtime room. One editor claims it, replays it into the
//     shared document (so every collaborator and the journal get it), saves,
//     and marks it applied. An editor that opens the design later replays
//     whatever is still pending, which is what protects the edit from an
//     older offline copy. A document records each edit it holds, and replay
//     skips an edit the document already records, so it never reverts a
//     change made after the edit.
//
// When an editor is connected the call waits briefly for that replay, so the
// caller can tell whether collaborators already see the change.
package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"hash/fnv"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"hycanvas/backend/internal/accounts"
	"hycanvas/backend/internal/apikeys"
	"hycanvas/backend/internal/authz"
	"hycanvas/backend/internal/brand"
	"hycanvas/backend/internal/editops"
	"hycanvas/backend/internal/persistence"
	"hycanvas/backend/internal/realtime"
	"hycanvas/backend/internal/sharing"
)

// agentEditLiveWait is how long an edit waits for a connected editor to
// replay it before answering "saved" (the replay still happens after).
const agentEditLiveWait = 10 * time.Second

type agentEditDeps struct {
	p   *persistence.Service
	br  *brand.Service // nil when brand kits are disabled
	hub *realtime.Hub  // nil when realtime is disabled
}

// agentEditOutcome is what the edit route and the MCP tool return.
type agentEditOutcome struct {
	EditID  string           `json:"editId"`
	Status  string           `json:"status"` // "applied" (live editors have it) or "saved"
	Live    bool             `json:"liveEditors"`
	Results []editops.Result `json:"results"`
}

// agentEditError is a refusal the caller can act on.
type agentEditError struct {
	Status int
	Code   string
	Msg    string
}

// apply saves an edit and, when an editor is connected, waits briefly for it
// to be merged live.
func (d agentEditDeps) apply(ctx context.Context, designID, workspaceID, userID, keyID string, ops json.RawMessage) (agentEditOutcome, *agentEditError) {
	out, rej := d.save(ctx, designID, workspaceID, userID, keyID, ops)
	if rej != nil || !out.Live || out.EditID == "" {
		return out, rej
	}
	if d.awaitLive(ctx, designID, out.EditID, agentEditLiveWait) {
		out.Status = "applied"
	}
	return out, nil
}

// agentEditLocks serializes edits per design on this instance, so two edits
// arriving together cannot both start from the same saved file and leave the
// second version without the first.
var agentEditLocks [64]sync.Mutex

func lockDesignEdits(designID string) func() {
	h := fnv.New32a()
	_, _ = h.Write([]byte(designID))
	m := &agentEditLocks[h.Sum32()%uint32(len(agentEditLocks))]
	m.Lock()
	return m.Unlock
}

// save validates and saves an edit, queues its live merge, and announces it.
func (d agentEditDeps) save(ctx context.Context, designID, workspaceID, userID, keyID string, ops json.RawMessage) (agentEditOutcome, *agentEditError) {
	unlock := lockDesignEdits(designID)
	defer unlock()
	// Catch the saved file up with the live journal first, so the edit is
	// checked against (and saved on top of) what editors have actually done.
	// Catch-up only: it never moves the current version backwards.
	if _, err := d.p.SnapshotFoldedUpdateLog(ctx, designID); err != nil {
		slog.Debug("agent edit: journal catch-up skipped", "design", designID, "err", err)
	}
	loaded, err := d.p.LoadFile(ctx, designID, workspaceID)
	if err != nil {
		if errors.Is(err, persistence.ErrNotFound) {
			return agentEditOutcome{}, &agentEditError{http.StatusNotFound, "design_not_found", "design not found"}
		}
		return agentEditOutcome{}, &agentEditError{http.StatusInternalServerError, "request_failed", "could not load the design"}
	}
	editID := uuid.NewString()
	prepared, err := editops.Prepare(ctx, loaded.File, editID, ops)
	if err != nil {
		if errors.Is(err, editops.ErrInvalidEdit) {
			return agentEditOutcome{}, &agentEditError{http.StatusUnprocessableEntity, "invalid_edit", err.Error()}
		}
		slog.Error("agent edit: apply failed", "design", designID, "err", err)
		return agentEditOutcome{}, &agentEditError{http.StatusInternalServerError, "edit_failed", "the edit could not be applied"}
	}
	if d.br != nil {
		if err := d.br.ValidateSnapshot(ctx, designID, workspaceID, userID, prepared.File); err != nil {
			if errors.Is(err, brand.ErrBrandLocked) {
				return agentEditOutcome{}, &agentEditError{http.StatusUnprocessableEntity, "brand_locked", err.Error()}
			}
			return agentEditOutcome{}, &agentEditError{http.StatusInternalServerError, "brand_validation_failed", "brand validation failed"}
		}
	}
	// Queue the live merge BEFORE saving the version: a version an open
	// editor never hears about would be overwritten by that editor's next
	// save. Without realtime there are no live editors, so nothing to queue.
	queued := d.hub != nil
	if queued {
		if _, err := d.p.CreateAgentEdit(ctx, persistence.AgentEditInput{
			ID: editID, DesignID: designID, WorkspaceID: workspaceID, UserID: userID, KeyID: keyID, Ops: prepared.Ops,
		}); err != nil {
			slog.Error("agent edit: could not queue the live merge", "design", designID, "err", err)
			return agentEditOutcome{}, &agentEditError{http.StatusInternalServerError, "request_failed", "could not save the edit"}
		}
	}
	label := "Edited through the API"
	if _, err := d.p.Snapshot(ctx, designID, workspaceID, prepared.File, persistence.KindCheckpoint, &label, &userID); err != nil {
		if queued {
			_ = d.p.DeleteAgentEdit(ctx, designID, editID)
		}
		if errors.Is(err, persistence.ErrInvalidFile) {
			return agentEditOutcome{}, &agentEditError{http.StatusUnprocessableEntity, "invalid_edit", "the edited design is not valid: " + err.Error()}
		}
		return agentEditOutcome{}, &agentEditError{http.StatusInternalServerError, "request_failed", "could not save the edit"}
	}
	out := agentEditOutcome{EditID: editID, Status: "saved", Results: prepared.Results}
	if !queued {
		return out, nil
	}
	// Announce on every instance; an editor on another instance hears it too.
	// Live reports editors on THIS instance only: with several instances the
	// answer can be "saved" while an editor elsewhere merges it moments later.
	d.hub.BroadcastEvent(designID, map[string]any{"t": "agentEdit", "editId": editID})
	out.Live = d.hub.HasLiveEditor(designID)
	return out, nil
}

// awaitLive reports whether a live editor marked the edit applied within wait.
func (d agentEditDeps) awaitLive(ctx context.Context, designID, editID string, wait time.Duration) bool {
	deadline := time.Now().Add(wait)
	for {
		cur, err := d.p.GetAgentEdit(ctx, designID, editID)
		if err == nil && cur.Status == persistence.AgentEditApplied {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(250 * time.Millisecond):
		}
	}
}

// --- routes ------------------------------------------------------------------

func mountAgentEdits(api chi.Router, d agentEditDeps, acct *accounts.Service, sh *sharing.Service) {
	api.With(requireAuth(acct)).Post("/designs/{id}/edits", agentEditHandler(d, acct))
	api.With(requireAuth(acct)).Get("/designs/{id}/edits/pending", pendingAgentEditsHandler(d, acct, sh))
	api.With(requireAuth(acct)).Get("/designs/{id}/edits/{eid}", getAgentEditHandler(d, acct))
	api.With(requireAuth(acct)).Post("/designs/{id}/edits/{eid}/claim", claimAgentEditHandler(d, acct, sh))
	api.With(requireAuth(acct)).Post("/designs/{id}/edits/{eid}/applied", appliedAgentEditHandler(d, acct, sh))
}

// writeAgentEditError writes a refusal. Codes stay literal at each call so
// the catalog check can find every code the API returns.
func writeAgentEditError(w http.ResponseWriter, r *http.Request, e *agentEditError) {
	title := http.StatusText(e.Status)
	switch e.Code {
	case "design_not_found":
		problemWithCode(w, r, e.Status, title, e.Msg, "design_not_found")
	case "invalid_edit":
		problemWithCode(w, r, e.Status, title, e.Msg, "invalid_edit")
	case "brand_locked":
		problemWithCode(w, r, e.Status, title, e.Msg, "brand_locked")
	case "brand_validation_failed":
		problemWithCode(w, r, e.Status, title, e.Msg, "brand_validation_failed")
	case "edit_failed":
		problemWithCode(w, r, e.Status, title, e.Msg, "edit_failed")
	default:
		problemWithCode(w, r, e.Status, title, e.Msg, "request_failed")
	}
}

// agentEditHandler is the REST door: an API key with the write scope (the
// allowlist guard checks scope and workspace) or a signed-in member.
func agentEditHandler(d agentEditDeps, acct *accounts.Service) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		ws, err := authorizeDesign(r, d.p, acct, id, "member")
		if err != nil {
			authProblem(w, r, err)
			return
		}
		var body struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, mcpMaxBody)).Decode(&body); err != nil || len(body.Ops) == 0 {
			problemWithCode(w, r, http.StatusBadRequest, "Bad Request", "body must be {\"ops\": [...]}", "missing_ops")
			return
		}
		u := userFrom(r.Context())
		keyID := ""
		if k := apiKeyFrom(r.Context()); k != nil {
			keyID = k.ID
		}
		out, rej := d.apply(r.Context(), id, ws, u.ID, keyID, body.Ops)
		if rej != nil {
			writeAgentEditError(w, r, rej)
			return
		}
		writeJSON(w, http.StatusOK, out)
	}
}

func getAgentEditHandler(d agentEditDeps, acct *accounts.Service) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		if _, err := authorizeDesign(r, d.p, acct, id, "member"); err != nil {
			authProblem(w, r, err)
			return
		}
		e, err := d.p.GetAgentEdit(r.Context(), id, chi.URLParam(r, "eid"))
		if err != nil {
			persistenceProblem(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, e)
	}
}

// authorizeDesignEdit lets in anyone who may edit the design live: a
// workspace member, or someone holding an edit grant (a share link or an
// invitation). These are the people whose editor can replay an edit.
func authorizeDesignEdit(r *http.Request, p *persistence.Service, acct *accounts.Service, sh *sharing.Service, designID string) error {
	if _, err := authorizeDesign(r, p, acct, designID, "member"); err == nil {
		return nil
	} else if errors.Is(err, persistence.ErrNotFound) {
		return err
	}
	if sh != nil {
		if access, err := sh.GetAccess(r.Context(), designID, userFrom(r.Context()).ID); err == nil {
			for _, c := range access.Capabilities {
				if c == authz.CapEdit {
					return nil
				}
			}
		}
	}
	return errForbidden
}

func pendingAgentEditsHandler(d agentEditDeps, acct *accounts.Service, sh *sharing.Service) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		if err := authorizeDesignEdit(r, d.p, acct, sh, id); err != nil {
			authProblem(w, r, err)
			return
		}
		list, err := d.p.ListPendingAgentEdits(r.Context(), id)
		if err != nil {
			persistenceProblem(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": list})
	}
}

type agentEditClientBody struct {
	ClientID string `json:"clientId"`
	// Outcome is "applied" (the default) or "skipped" when the edit no
	// longer fits the live document.
	Outcome string `json:"outcome,omitempty"`
}

func claimAgentEditHandler(d agentEditDeps, acct *accounts.Service, sh *sharing.Service) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		if err := authorizeDesignEdit(r, d.p, acct, sh, id); err != nil {
			authProblem(w, r, err)
			return
		}
		var body agentEditClientBody
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil || body.ClientID == "" || len(body.ClientID) > 128 {
			problemWithCode(w, r, http.StatusBadRequest, "Bad Request", "clientId is required", "missing_client_id")
			return
		}
		e, ok, err := d.p.ClaimAgentEdit(r.Context(), id, chi.URLParam(r, "eid"), body.ClientID)
		if err != nil && !errors.Is(err, persistence.ErrNotFound) {
			persistenceProblem(w, r, err)
			return
		}
		if !ok {
			problemWithCode(w, r, http.StatusConflict, "Conflict", "another editor is applying this edit, or it is already applied", "edit_not_claimable")
			return
		}
		writeJSON(w, http.StatusOK, e)
	}
}

func appliedAgentEditHandler(d agentEditDeps, acct *accounts.Service, sh *sharing.Service) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		if err := authorizeDesignEdit(r, d.p, acct, sh, id); err != nil {
			authProblem(w, r, err)
			return
		}
		var body agentEditClientBody
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil || body.ClientID == "" {
			problemWithCode(w, r, http.StatusBadRequest, "Bad Request", "clientId is required", "missing_client_id")
			return
		}
		status := persistence.AgentEditApplied
		if body.Outcome == persistence.AgentEditSkipped {
			status = persistence.AgentEditSkipped
		}
		ok, err := d.p.MarkAgentEditApplied(r.Context(), id, chi.URLParam(r, "eid"), body.ClientID, status)
		if err != nil {
			persistenceProblem(w, r, err)
			return
		}
		if !ok {
			problemWithCode(w, r, http.StatusConflict, "Conflict", "this client does not hold the edit", "edit_not_held")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

// keyHasWrite is the MCP tool's scope gate.
func keyHasWrite(k *apikeys.KeyInfo) bool { return k != nil && k.HasScope(apikeys.ScopeWrite) }
