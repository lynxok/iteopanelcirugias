-- Telemetry for GlobalApp session lifetime, token TTL, reuse rate, and human-verification frequency
CREATE TABLE IF NOT EXISTS quirofano.globalapp_session_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id text,
    event_type text NOT NULL, -- 'login_success' | 'session_reused' | 'session_expired' | 'challenge_shown' | 'login_failed'
    source text NOT NULL DEFAULT 'electron', -- 'electron' | 'cloud' | 'tripticos'
    host_name text,
    token_iat timestamptz,
    token_exp timestamptz,
    token_ttl_seconds int,
    duration_seconds int,
    detail text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_globalapp_session_events_created
    ON quirofano.globalapp_session_events (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_globalapp_session_events_session
    ON quirofano.globalapp_session_events (session_id, created_at DESC);

GRANT ALL ON quirofano.globalapp_session_events TO anon, authenticated, service_role;
