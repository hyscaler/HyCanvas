-- Issue #99: edits made through an API key (the REST edits route and the MCP
-- edit_design tool). An edit is a list of @hc/editops operations. The server
-- validates and, when nobody has the design open, saves it as a version at
-- once; a live editor then replays the operations into the shared document so
-- the change reaches every collaborator and survives an older offline copy.
-- A row stays "pending" until one editor has replayed it, and "claimed_by" /
-- "claimed_until" make sure only one editor does.
-- Additive only: a new table, no changes to existing ones. Rows are pruned
-- past the retention window by the writer.
CREATE TABLE "design_agent_edits" (
    id UUID PRIMARY KEY,
    "design_id" UUID NOT NULL REFERENCES "designs"(id) ON DELETE CASCADE,
    "workspace_id" UUID NOT NULL,
    -- The key's minting user: the edit is authored as them.
    "user_id" UUID NOT NULL,
    -- TEXT, no foreign key: a log of which key made the edit, kept when the
    -- key is revoked.
    "key_id" TEXT,
    ops JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    "claimed_by" TEXT,
    "claimed_until" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
    "applied_at" TIMESTAMPTZ
);

CREATE INDEX "design_agent_edits_pending_idx" ON "design_agent_edits"("design_id", status, "created_at");
CREATE INDEX "design_agent_edits_created_at_idx" ON "design_agent_edits"("created_at");
