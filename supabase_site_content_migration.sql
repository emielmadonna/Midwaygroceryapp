-- Editable public-site content (photos, holiday hours, banner, live cam, copy,
-- fuel offerings) and the public photo bucket. Safe to run more than once.
-- Apply in the Supabase dashboard for project psvqtjaoaambyuugrtbo
-- (choose "Run without RLS": service-role access only, like the other
-- command-center tables).

CREATE TABLE IF NOT EXISTS site_content (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL DEFAULT 'plain',
  content JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, location_id)
);

INSERT INTO site_content (tenant_id, location_id, content)
VALUES ('midway', 'plain', '{}'::jsonb)
ON CONFLICT (tenant_id, location_id) DO NOTHING;

-- Public bucket: site photos are meant to be seen by everyone. Writes still
-- require the service role (no public insert/update policies are created).
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('midway-site-media', 'midway-site-media', true, 15728640, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE
  SET public = true,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Google Business Profile sync bookkeeping (Phase 4).
CREATE TABLE IF NOT EXISTS google_business_sync_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL DEFAULT 'midway',
  direction TEXT NOT NULL CHECK (direction IN ('push', 'pull', 'check')),
  status TEXT NOT NULL CHECK (status IN ('ok', 'changed', 'error', 'skipped')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS google_business_sync_runs_created_idx ON google_business_sync_runs (tenant_id, created_at DESC);
