package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"hycanvas/backend/internal/accounts"
	"hycanvas/backend/internal/apikeys"
	"hycanvas/backend/internal/persistence"
	"hycanvas/backend/internal/realtime"
	"hycanvas/backend/internal/storage"
)

const agentEditSeed = `{
	"format": "hycanvas.design", "schemaVersion": 1, "id": "seed", "title": "T", "unit": "px", "dpi": 96,
	"pages": [{"id": "p1", "width": 1080, "height": 1080, "children": [
		{"id": "r1", "type": "shape", "shape": "rect", "fills": [],
		 "transform": {"x": 0, "y": 0, "rotation": 0, "scaleX": 1, "scaleY": 1},
		 "size": {"width": 10, "height": 10}, "opacity": 1, "blendMode": "normal",
		 "futureField": {"keep": true}}
	]}],
	"assets": [], "fonts": [], "meta": {}
}`

// Issue #99 end to end: an edit is saved as a version, a follow-up edit can
// address what an earlier pending one added, a bad edit saves nothing, one
// editor claims and replays each edit, a connected editor's replay turns the
// answer into "applied", and the REST and MCP doors enforce the write scope.
func TestAgentEdits_DB(t *testing.T) {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping DB integration test")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, stripSchemaParam(dsn))
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer conn.Close(ctx)
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	acct := accounts.NewService(tx, "test-jwt-secret")
	user, ws, tokens, err := acct.Signup(ctx, "edits+"+uuid.NewString()+"@example.com", "a-strong-password", "Owner")
	if err != nil {
		t.Fatalf("signup: %v", err)
	}
	store, err := storage.NewLocal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	persist := persistence.NewService(tx).WithStorage(store)
	var seed map[string]any
	_ = json.Unmarshal([]byte(agentEditSeed), &seed)
	rec, err := persist.Create(ctx, ws.ID, "Edits", seed, &user.ID)
	if err != nil {
		t.Fatalf("create design: %v", err)
	}
	designID := rec.ID
	hub := realtime.NewHub(nil)
	d := agentEditDeps{p: persist, hub: hub}

	nodeOf := func(file map[string]any, page, idx int) map[string]any {
		return asMap(asSlice(asMap(asSlice(file["pages"])[page])["children"])[idx])
	}

	// 1. Nobody has the design open: the edit is saved as a version at once
	// and stays pending for the next editor.
	out, rej := d.apply(ctx, designID, ws.ID, user.ID, "", json.RawMessage(`[
		{"op": "updateNode", "nodeId": "r1", "set": {"opacity": 0.5}},
		{"op": "addNode", "pageId": "p1", "node": {"type": "shape", "shape": "ellipse", "fills": [],
			"transform": {"x": 5, "y": 5, "rotation": 0, "scaleX": 1, "scaleY": 1},
			"size": {"width": 4, "height": 4}, "opacity": 1, "blendMode": "normal"}}
	]`))
	if rej != nil {
		t.Fatalf("first edit refused: %+v", rej)
	}
	if out.Status != "saved" || out.Live || out.EditID == "" || len(out.Results) != 2 {
		t.Fatalf("first edit outcome = %+v", out)
	}
	added := out.Results[1].ID
	saved, err := persist.LoadFile(ctx, designID, ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	r1 := nodeOf(saved.File, 0, 0)
	if r1["opacity"].(float64) != 0.5 || r1["futureField"] == nil {
		t.Fatalf("saved r1 = %v (the edit must keep fields it does not name)", r1)
	}
	if nodeOf(saved.File, 0, 1)["id"] != added {
		t.Fatalf("saved file lacks the added node %q", added)
	}
	// The saved file records the edit, so an editor that loads it never
	// replays the edit again.
	if ids := asSlice(asMap(saved.File["meta"])["agentEditIds"]); len(ids) != 1 || ids[0] != out.EditID {
		t.Fatalf("saved meta.agentEditIds = %v, want [%s]", ids, out.EditID)
	}

	// 2. A follow-up edit addresses the node the first one added, and the
	// first edit is not replayed onto the saved file again: a later human
	// change (here, straight to the saved file) survives the next edit.
	human, _ := persist.LoadFile(ctx, designID, ws.ID)
	nodeOf(human.File, 0, 0)["opacity"] = 0.9
	if _, err := persist.Snapshot(ctx, designID, ws.ID, human.File, persistence.KindAuto, nil, &user.ID); err != nil {
		t.Fatal(err)
	}
	if _, rej := d.apply(ctx, designID, ws.ID, user.ID, "", json.RawMessage(`[{"op": "updateNode", "nodeId": "`+added+`", "set": {"name": "Dot"}}]`)); rej != nil {
		t.Fatalf("follow-up edit refused: %+v", rej)
	}

	if again, _ := persist.LoadFile(ctx, designID, ws.ID); nodeOf(again.File, 0, 0)["opacity"].(float64) != 0.9 {
		t.Fatalf("a later edit reverted the human's opacity: %v", nodeOf(again.File, 0, 0)["opacity"])
	}

	// 3. A bad edit is refused and saves nothing.
	before, _ := persist.ListVersions(ctx, designID, ws.ID, "")
	if _, rej := d.apply(ctx, designID, ws.ID, user.ID, "", json.RawMessage(`[{"op": "updateNode", "nodeId": "r1", "set": {"opacity": "loud"}}]`)); rej == nil || rej.Status != http.StatusUnprocessableEntity {
		t.Fatalf("bad edit: rej = %+v, want 422", rej)
	}
	if _, rej := d.apply(ctx, designID, ws.ID, user.ID, "", json.RawMessage(`[{"op": "removeNode", "nodeId": "gone"}]`)); rej == nil || !strings.Contains(rej.Msg, "not found") {
		t.Fatalf("missing target: rej = %+v", rej)
	}
	after, _ := persist.ListVersions(ctx, designID, ws.ID, "")
	if len(after.Items) != len(before.Items) {
		t.Fatalf("a refused edit saved a version: %d -> %d", len(before.Items), len(after.Items))
	}
	// The edits are labelled in version history. (Inside one test transaction
	// every row shares now(), so the list order says nothing about recency.)
	labelled := 0
	for _, v := range after.Items {
		if v.Label != nil && *v.Label == "Edited through the API" {
			labelled++
		}
	}
	if labelled != 2 {
		t.Fatalf("versions labelled as API edits = %d, want 2", labelled)
	}

	// 4. Claims: one editor at a time, and only the holder marks it applied.
	pending, err := persist.ListPendingAgentEdits(ctx, designID)
	if err != nil || len(pending) != 2 {
		t.Fatalf("pending = %d (%v), want 2", len(pending), err)
	}
	first := pending[0].ID
	if _, ok, _ := persist.ClaimAgentEdit(ctx, designID, first, "client-a"); !ok {
		t.Fatal("client-a could not claim a free edit")
	}
	if _, ok, _ := persist.ClaimAgentEdit(ctx, designID, first, "client-b"); ok {
		t.Fatal("client-b claimed an edit client-a holds")
	}
	if ok, _ := persist.MarkAgentEditApplied(ctx, designID, first, "client-b", persistence.AgentEditApplied); ok {
		t.Fatal("client-b marked an edit it does not hold")
	}
	if ok, _ := persist.MarkAgentEditApplied(ctx, designID, first, "client-a", persistence.AgentEditApplied); !ok {
		t.Fatal("client-a could not mark its edit applied")
	}
	if _, ok, _ := persist.ClaimAgentEdit(ctx, designID, first, "client-a"); ok {
		t.Fatal("an applied edit was claimable again")
	}

	// 5. With an editor connected, the call waits for its replay.
	hub.Join(realtime.PeerIdentity{ClientID: "live-editor", UserID: user.ID, Role: realtime.RoleEditor}, designID, time.Now().UnixMilli())
	if !hub.HasLiveEditor(designID) {
		t.Fatal("hub does not report the connected editor")
	}
	// The editor's side runs in sequence here: the test holds one database
	// connection, which two goroutines must not share.
	out, rej = d.save(ctx, designID, ws.ID, user.ID, "", json.RawMessage(`[{"op": "updatePage", "pageId": "p1", "set": {"name": "Cover"}}]`))
	if rej != nil {
		t.Fatalf("live edit refused: %+v", rej)
	}
	if d.awaitLive(ctx, designID, out.EditID, 0) {
		t.Fatal("an edit nobody replayed reads as applied")
	}
	if _, ok, _ := persist.ClaimAgentEdit(ctx, designID, out.EditID, "live-editor"); !ok {
		t.Fatal("the live editor could not claim the edit")
	}
	if ok, _ := persist.MarkAgentEditApplied(ctx, designID, out.EditID, "live-editor", persistence.AgentEditApplied); !ok {
		t.Fatal("the live editor could not mark the edit applied")
	}
	if d.awaitLive(ctx, designID, out.EditID, time.Second) {
		out.Status = "applied"
	}
	if !out.Live || out.Status != "applied" {
		t.Fatalf("live edit outcome = %+v, want applied by the connected editor", out)
	}

	// 6. The REST door: a write key may edit, a read key may not.
	keys := apikeys.NewService(tx)
	prevAuth, prevWS := apiKeyAuth, apiKeyDesignWS
	apiKeyAuth = keys
	apiKeyDesignWS = persist.GetWorkspaceID
	defer func() { apiKeyAuth, apiKeyDesignWS = prevAuth, prevWS }()
	uid := mustUserID(t, acct, ctx, tokens.Access)
	writeRaw, _, err := keys.Mint(ctx, ws.ID, uid, "writer", []string{"write"})
	if err != nil {
		t.Fatalf("mint write: %v", err)
	}
	readRaw, _, err := keys.Mint(ctx, ws.ID, uid, "reader", []string{"read"})
	if err != nil {
		t.Fatalf("mint read: %v", err)
	}
	r := chi.NewRouter()
	r.Route("/api/v1", func(api chi.Router) { mountAgentEdits(api, agentEditDeps{p: persist}, acct, nil) })
	mcp := mcpDeps{keys: keys, acct: acct, p: persist}
	r.Post("/mcp", mcp.handle)
	srv := httptest.NewServer(r)
	defer srv.Close()
	post := func(key, path, body string) (int, map[string]any) {
		req, _ := http.NewRequest("POST", srv.URL+path, bytes.NewReader([]byte(body)))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var m map[string]any
		_ = json.NewDecoder(res.Body).Decode(&m)
		return res.StatusCode, m
	}
	edit := `{"ops": [{"op": "updateNode", "nodeId": "r1", "set": {"name": "Box"}}]}`
	if code, body := post(writeRaw, "/api/v1/designs/"+designID+"/edits", edit); code != http.StatusOK || body["status"] != "saved" {
		t.Fatalf("write key edit: %d %v", code, body)
	}
	if code, _ := post(readRaw, "/api/v1/designs/"+designID+"/edits", edit); code != http.StatusForbidden {
		t.Fatalf("read key edit: want 403, got %d", code)
	}
	// A key may not drive the editor-side replay routes.
	if code, _ := post(writeRaw, "/api/v1/designs/"+designID+"/edits/"+first+"/claim", `{"clientId":"x"}`); code != http.StatusForbidden {
		t.Fatalf("key on claim: want 403, got %d", code)
	}

	// 7. The MCP door: edit_design needs the write scope.
	call := `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"edit_design","arguments":{"designId":"` + designID + `","ops":[{"op":"setText","nodeId":"r1","text":"x"}]}}}`
	_, res := post(readRaw, "/mcp", call)
	if text := toolText(asMap(res["result"])); !strings.Contains(text, "'write' scope") {
		t.Fatalf("read key edit_design: %q", text)
	}
	_, res = post(writeRaw, "/mcp", call)
	if text := toolText(asMap(res["result"])); !strings.Contains(text, "not a text node") {
		t.Fatalf("write key edit_design on a shape: %q", text)
	}
	ok := `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"edit_design","arguments":{"designId":"` + designID + `","ops":[{"op":"updateNode","nodeId":"r1","set":{"opacity":0.25}}]}}}`
	_, res = post(writeRaw, "/mcp", ok)
	if text := toolText(asMap(res["result"])); !strings.Contains(text, `"status":"saved"`) {
		t.Fatalf("write key edit_design: %q", text)
	}
	final, _ := persist.LoadFile(ctx, designID, ws.ID)
	if got := nodeOf(final.File, 0, 0); got["opacity"].(float64) != 0.25 || got["name"] != "Box" {
		t.Fatalf("final r1 = %v", got)
	}
}
