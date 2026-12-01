// Package editops applies an agent's edit to a design file on the server
// (issue #99). The operations are defined once, in TypeScript (@hc/editops):
// the server runs them here, under goja, to validate an edit and to save it
// when nobody has the design open, and a live editor runs the same code to
// replay the edit into the shared document. The bundle (editops.js) is built
// by scripts/build-editops.mjs and committed, like the composer and the CRDT
// fold, so `go build` needs no Node toolchain.
package editops

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/dop251/goja"
)

//go:embed editops.js
var bundleJS string

var (
	progOnce sync.Once
	prog     *goja.Program
	progErr  error
)

func program() (*goja.Program, error) {
	progOnce.Do(func() {
		prog, progErr = goja.Compile("editops.js", bundleJS, true)
	})
	return prog, progErr
}

// timeout stops an edit that will not finish. Operations are bounded (at
// most 200) and linear in the file, so a healthy edit takes milliseconds.
const timeout = 10 * time.Second

// MaxOps mirrors MAX_EDIT_OPS in packages/editops/src/ops.ts.
const MaxOps = 200

// MaxOpsBytes bounds one edit's operations as JSON. The completed operations
// are stored and every open editor downloads them, so a big change is
// several edits.
const MaxOpsBytes = 256 << 10

// Result is what one operation did.
type Result struct {
	Op     string `json:"op"`
	Status string `json:"status"`
	ID     string `json:"id,omitempty"`
}

// Prepared is an edit applied for the first time.
type Prepared struct {
	// File is the design file with the edit applied.
	File map[string]any `json:"file"`
	// Ops are the operations as applied, with every id filled in: what a live
	// editor replays.
	Ops     json.RawMessage `json:"ops"`
	Results []Result        `json:"results"`
}

// ErrInvalidEdit wraps an edit the caller got wrong (unknown target, bad
// value, a result that would not be a valid design). Its message is written
// for the caller and names the operation.
var ErrInvalidEdit = errors.New("invalid edit")

// Prepare applies ops to file in strict mode, records editID in the result
// (so an editor never replays the edit onto a file that holds it), and checks
// the result is still a valid design file. The input file is not modified.
func Prepare(ctx context.Context, file map[string]any, editID string, ops json.RawMessage) (*Prepared, error) {
	fileJSON, err := json.Marshal(file)
	if err != nil {
		return nil, fmt.Errorf("editops: marshal file: %w", err)
	}
	if len(ops) == 0 {
		return nil, fmt.Errorf("%w: ops must be a non-empty array", ErrInvalidEdit)
	}
	if len(ops) > MaxOpsBytes {
		return nil, fmt.Errorf("%w: the operations are larger than %d KB; split the change into several edits", ErrInvalidEdit, MaxOpsBytes>>10)
	}
	var probe []json.RawMessage
	if err := json.Unmarshal(ops, &probe); err != nil || len(probe) == 0 {
		return nil, fmt.Errorf("%w: ops must be a non-empty array", ErrInvalidEdit)
	}
	if len(probe) > MaxOps {
		return nil, fmt.Errorf("%w: at most %d operations per edit", ErrInvalidEdit, MaxOps)
	}
	seed := make([]byte, 4)
	if _, err := rand.Read(seed); err != nil {
		return nil, fmt.Errorf("editops: seed: %w", err)
	}
	out, err := call(ctx, string(fileJSON), string(ops), hex.EncodeToString(seed), editID)
	if err != nil {
		return nil, err
	}
	var p Prepared
	if err := json.Unmarshal([]byte(out), &p); err != nil {
		return nil, fmt.Errorf("editops: result unreadable: %w", err)
	}
	return &p, nil
}

func call(ctx context.Context, fileJSON, opsJSON, seed, editID string) (string, error) {
	p, err := program()
	if err != nil {
		return "", fmt.Errorf("editops: bundle compile: %w", err)
	}
	vm := goja.New()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			vm.Interrupt("editops timeout")
		case <-done:
		}
	}()
	if _, err := vm.RunProgram(p); err != nil {
		return "", fmt.Errorf("editops: bundle eval: %w", err)
	}
	fn, ok := goja.AssertFunction(vm.Get("__hcPrepareEdit"))
	if !ok {
		return "", errors.New("editops: bundle exposes no __hcPrepareEdit")
	}
	res, err := fn(goja.Undefined(), vm.ToValue(fileJSON), vm.ToValue(opsJSON), vm.ToValue(seed), vm.ToValue(editID))
	if err != nil {
		var jsErr *goja.Exception
		if errors.As(err, &jsErr) {
			if obj, ok := jsErr.Value().(*goja.Object); ok {
				if name := obj.Get("name"); name != nil && name.String() == "EditOpError" {
					return "", fmt.Errorf("%w: %s", ErrInvalidEdit, obj.Get("message").String())
				}
			}
			// A JSON or type error from malformed input is the caller's too.
			msg := jsErr.Value().String()
			if strings.HasPrefix(msg, "SyntaxError") || strings.HasPrefix(msg, "TypeError") {
				return "", fmt.Errorf("%w: %s", ErrInvalidEdit, msg)
			}
		}
		return "", fmt.Errorf("editops: apply failed: %w", err)
	}
	out, ok := res.Export().(string)
	if !ok || out == "" {
		return "", errors.New("editops: apply returned no output")
	}
	return out, nil
}
