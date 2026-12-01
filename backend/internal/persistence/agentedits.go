// Agent edits (issue #99): edits made through an API key, stored as the
// @hc/editops operations that produced them. The server saves the edited file
// as a version straight away; the row stays "pending" until one live editor
// has replayed the operations into the shared document, so the change reaches
// every collaborator and is not lost to an editor holding an older offline
// copy. Claiming is a compare-and-set with a lease, so exactly one editor
// replays an edit and a tab that dies mid-replay releases it.
package persistence

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// AgentEdit statuses. "skipped" is an edit an editor could not replay
// because the live document moved on in a way the edit no longer fits; the
// saved version still has it.
const (
	AgentEditPending = "pending"
	AgentEditApplied = "applied"
	AgentEditSkipped = "skipped"
)

// agentEditRetention bounds how long rows are kept. A pending row older than
// this belongs to a design nobody opened in a month; its change is already in
// the saved version.
const agentEditRetention = 30 * 24 * time.Hour

// AgentEditLease is how long a claim holds before another editor may take it.
const AgentEditLease = 30 * time.Second

// AgentEdit is one stored edit.
type AgentEdit struct {
	ID        string          `json:"id"`
	DesignID  string          `json:"designId"`
	Ops       json.RawMessage `json:"ops"`
	Status    string          `json:"status"`
	CreatedAt time.Time       `json:"createdAt"`
	AppliedAt *time.Time      `json:"appliedAt,omitempty"`
}

// AgentEditInput is a new edit's row.
type AgentEditInput struct {
	// ID is chosen by the caller: the saved file records it before the row
	// exists.
	ID          string
	DesignID    string
	WorkspaceID string
	UserID      string
	KeyID       string
	Ops         json.RawMessage
}

var (
	agentPruneMu   sync.Mutex
	agentLastPrune time.Time
)

const agentEditCols = `id, "design_id", ops, status, "created_at", "applied_at"`

func scanAgentEdit(row pgx.Row) (AgentEdit, error) {
	var e AgentEdit
	var ops []byte
	if err := row.Scan(&e.ID, &e.DesignID, &ops, &e.Status, &e.CreatedAt, &e.AppliedAt); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AgentEdit{}, ErrNotFound
		}
		return AgentEdit{}, err
	}
	e.Ops = json.RawMessage(ops)
	return e, nil
}

// CreateAgentEdit records a pending edit.
func (s *Service) CreateAgentEdit(ctx context.Context, in AgentEditInput) (AgentEdit, error) {
	var key *string
	if in.KeyID != "" {
		key = &in.KeyID
	}
	row := s.db.QueryRow(ctx,
		`INSERT INTO "design_agent_edits" (id, "design_id", "workspace_id", "user_id", "key_id", ops)
		 VALUES ($1, $2, $3, $4, $5, $6) RETURNING `+agentEditCols,
		in.ID, in.DesignID, in.WorkspaceID, in.UserID, key, []byte(in.Ops))
	e, err := scanAgentEdit(row)
	if err == nil {
		s.pruneAgentEdits(ctx)
	}
	return e, err
}

// DeleteAgentEdit removes an edit whose version could not be saved.
func (s *Service) DeleteAgentEdit(ctx context.Context, designID, editID string) error {
	_, err := s.db.Exec(ctx, `DELETE FROM "design_agent_edits" WHERE id = $1 AND "design_id" = $2`, editID, designID)
	return err
}

// GetAgentEdit returns one edit of the design.
func (s *Service) GetAgentEdit(ctx context.Context, designID, editID string) (AgentEdit, error) {
	if _, err := uuid.Parse(editID); err != nil {
		return AgentEdit{}, ErrNotFound
	}
	return scanAgentEdit(s.db.QueryRow(ctx,
		`SELECT `+agentEditCols+` FROM "design_agent_edits" WHERE id = $1 AND "design_id" = $2`, editID, designID))
}

// ListPendingAgentEdits returns the design's oldest pending edits, oldest
// first: the order a live editor replays them in. At most 50 at a time; the
// editor asks again once it has worked through them.
func (s *Service) ListPendingAgentEdits(ctx context.Context, designID string) ([]AgentEdit, error) {
	rows, err := s.db.Query(ctx,
		`SELECT `+agentEditCols+` FROM "design_agent_edits"
		 WHERE "design_id" = $1 AND status = $2 ORDER BY "created_at", id LIMIT 50`, designID, AgentEditPending)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AgentEdit{}
	for rows.Next() {
		e, err := scanAgentEdit(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// ClaimAgentEdit gives clientID the right to replay a pending edit for the
// lease. It succeeds when the edit is unclaimed, its lease ran out, or the
// same client already holds it; ok is false when another editor holds it or
// it is already applied.
func (s *Service) ClaimAgentEdit(ctx context.Context, designID, editID, clientID string) (AgentEdit, bool, error) {
	if _, err := uuid.Parse(editID); err != nil || clientID == "" {
		return AgentEdit{}, false, ErrNotFound
	}
	e, err := scanAgentEdit(s.db.QueryRow(ctx,
		`UPDATE "design_agent_edits" SET "claimed_by" = $3, "claimed_until" = now() + make_interval(secs => $4)
		 WHERE id = $1 AND "design_id" = $2 AND status = 'pending'
		   AND ("claimed_until" IS NULL OR "claimed_until" < now() OR "claimed_by" = $3)
		 RETURNING `+agentEditCols,
		editID, designID, clientID, AgentEditLease.Seconds()))
	if errors.Is(err, ErrNotFound) {
		return AgentEdit{}, false, nil
	}
	if err != nil {
		return AgentEdit{}, false, err
	}
	return e, true, nil
}

// MarkAgentEditApplied records that clientID replayed the edit (status
// AgentEditApplied) or could not (AgentEditSkipped). Only the claim holder
// can, and only once; ok is false otherwise.
func (s *Service) MarkAgentEditApplied(ctx context.Context, designID, editID, clientID, status string) (bool, error) {
	if _, err := uuid.Parse(editID); err != nil {
		return false, nil
	}
	if status != AgentEditApplied && status != AgentEditSkipped {
		return false, nil
	}
	tag, err := s.db.Exec(ctx,
		`UPDATE "design_agent_edits" SET status = $4, "applied_at" = now(), "claimed_until" = NULL
		 WHERE id = $1 AND "design_id" = $2 AND status = 'pending' AND "claimed_by" = $3`,
		editID, designID, clientID, status)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

// pruneAgentEdits deletes rows past retention, at most once an hour.
func (s *Service) pruneAgentEdits(ctx context.Context) {
	now := time.Now()
	agentPruneMu.Lock()
	if now.Sub(agentLastPrune) < time.Hour {
		agentPruneMu.Unlock()
		return
	}
	agentLastPrune = now
	agentPruneMu.Unlock()
	_, _ = s.db.Exec(ctx, `DELETE FROM "design_agent_edits" WHERE "created_at" < $1`, now.Add(-agentEditRetention))
}
