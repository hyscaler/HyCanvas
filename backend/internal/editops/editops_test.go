package editops

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func design() map[string]any {
	var f map[string]any
	_ = json.Unmarshal([]byte(`{
		"format": "hycanvas.design", "schemaVersion": 1, "id": "d1", "title": "T", "unit": "px", "dpi": 96,
		"pages": [{"id": "p1", "width": 1080, "height": 1080, "children": [
			{"id": "r1", "type": "shape", "shape": "rect", "fills": [],
			 "transform": {"x": 0, "y": 0, "rotation": 0, "scaleX": 1, "scaleY": 1},
			 "size": {"width": 10, "height": 10}, "opacity": 1, "blendMode": "normal",
			 "futureField": {"keep": true}}
		]}],
		"assets": [], "fonts": [], "meta": {}
	}`), &f)
	return f
}

func TestPrepareAppliesAndCompletesIDs(t *testing.T) {
	in := design()
	p, err := Prepare(context.Background(), in, "edit-1", json.RawMessage(`[
		{"op": "updateNode", "nodeId": "r1", "set": {"opacity": 0.5}},
		{"op": "addPage"}
	]`))
	if err != nil {
		t.Fatal(err)
	}
	pages := p.File["pages"].([]any)
	if len(pages) != 2 {
		t.Fatalf("pages = %d, want 2", len(pages))
	}
	node := pages[0].(map[string]any)["children"].([]any)[0].(map[string]any)
	if node["opacity"].(float64) != 0.5 || node["futureField"] == nil {
		t.Fatalf("node after edit = %v", node)
	}
	// The minted page id is recorded in the completed ops and the result.
	newID := p.Results[1].ID
	if newID == "" || !strings.Contains(string(p.Ops), newID) {
		t.Fatalf("completed ops %s do not carry the new id %q", p.Ops, newID)
	}
	// The input is untouched.
	if len(in["pages"].([]any)) != 1 {
		t.Fatal("Prepare modified its input")
	}
}

func TestPrepareRejectsBadEdits(t *testing.T) {
	cases := map[string]string{
		"missing target":  `[{"op": "removeNode", "nodeId": "nope"}]`,
		"invalid result":  `[{"op": "updateNode", "nodeId": "r1", "set": {"opacity": "loud"}}]`,
		"unknown op":      `[{"op": "explode"}]`,
		"not an array":    `{"op": "addPage"}`,
		"empty":           `[]`,
		"identity change": `[{"op": "updateNode", "nodeId": "r1", "set": {"id": "x"}}]`,
	}
	for name, ops := range cases {
		if _, err := Prepare(context.Background(), design(), "", json.RawMessage(ops)); !errors.Is(err, ErrInvalidEdit) {
			t.Errorf("%s: err = %v, want ErrInvalidEdit", name, err)
		}
	}
	many := "[" + strings.TrimSuffix(strings.Repeat(`{"op":"removeNode","nodeId":"r1"},`, MaxOps+1), ",") + "]"
	if _, err := Prepare(context.Background(), design(), "", json.RawMessage(many)); !errors.Is(err, ErrInvalidEdit) {
		t.Errorf("over the cap: err = %v", err)
	}
}

func TestPrepareRecordsTheEdit(t *testing.T) {
	p, err := Prepare(context.Background(), design(), "edit-7", json.RawMessage(`[{"op": "updateNode", "nodeId": "r1", "set": {"opacity": 0.2}}]`))
	if err != nil {
		t.Fatal(err)
	}
	ids, _ := p.File["meta"].(map[string]any)["agentEditIds"].([]any)
	if len(ids) != 1 || ids[0] != "edit-7" {
		t.Fatalf("meta.agentEditIds = %v, want [edit-7]", ids)
	}
}

func TestPrepareRefusesOversizedOps(t *testing.T) {
	big := `[{"op": "updateNode", "nodeId": "r1", "set": {"name": "` + strings.Repeat("x", MaxOpsBytes) + `"}}]`
	if _, err := Prepare(context.Background(), design(), "", json.RawMessage(big)); !errors.Is(err, ErrInvalidEdit) {
		t.Fatalf("oversized ops: err = %v", err)
	}
}
