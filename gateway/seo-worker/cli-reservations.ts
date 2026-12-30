import type { WorkerSql } from "./database";

// A standalone SEO gateway can run before the crawler coordinator is installed.
export async function hasCliReservations(sql: WorkerSql): Promise<boolean> {
  const { rows } = await sql.query("SELECT to_regclass('seo_cli_reservations') IS NOT NULL AS present");
  return rows[0]?.present === true;
}

export const CLI_CANDIDATES_FROM = `FROM gpt_jobs j JOIN seo_worker_jobs w ON w.job_id=j.id
  WHERE j.store_id=$1 AND j.provider='codex_mcp' AND w.lease_id IS NULL
  AND COALESCE(j.payload::jsonb->>'queueArchivedAt','')=''
  AND (($2='waiting' AND w.state='READY' AND j.status='PENDING') OR
       ($2='attention' AND w.state IN ('RETRY_WAIT','BLOCKED','FAILED_FINAL') AND j.status IN ('PENDING','WAITING_INPUT','NEEDS_CHANGES','FAILED')))
  AND ($3='' OR j.id=$3)
  AND ($4='' OR strpos(lower(concat_ws(' ',j.id,j.payload::jsonb->>'sourceIdentity',
    CASE WHEN j.payload::jsonb->>'source'='amazon' THEN 'ASIN ' || trim(j.payload::jsonb#>>'{original,asin}') END,
    CASE WHEN j.payload::jsonb->>'source'='auto_seo' THEN 'Shopify #' || replace(j.payload::jsonb->>'sourceIdentity','gid://shopify/Product/','')
      ELSE 'ASIN ' || replace(replace(j.payload::jsonb->>'sourceIdentity','amazon:',''),':',' · ') END,
    coalesce(nullif(trim(j.payload::jsonb#>>'{original,title}'),''),j.payload::jsonb#>>'{original,sourceTitle}'),
    j.payload::jsonb#>>'{original,handle}',j.payload::jsonb->>'source','Codex MCP','codex_mcp')),lower($4))>0)`;

// An untargeted claim always skips reservations. The coordinator targets the
// current job using the exact credential originally issued for that batch's lane.
export const CLAIM_OUTSIDE_OTHER_BATCHES = `AND NOT EXISTS (
  SELECT 1 FROM seo_cli_reservations r WHERE r.store=w.store_id AND r.job_id=w.job_id
    AND NOT EXISTS (
      SELECT 1 FROM seo_cli_batches b
      LEFT JOIN seo_cli_grants g ON g.agent=b.agent
      LEFT JOIN seo_cli_credentials c ON c.agent=b.agent AND c.runner=b.state->>'runner'
      WHERE b.id=r.batch_id AND b.store=r.store AND b.active_agent IS NOT NULL
        AND (b.status='queued' OR (b.status='paused' AND b.state->>'reason' IN ('AGENT_DISCONNECTED','LEASE_RECOVERY_PENDING','CHECK_DELIVERY')
          AND COALESCE(b.state->>'pauseRequested','false')!='true'))
        AND r.job_id=$2 AND b.state->'jobIds'->>((b.state->>'cursor')::int)=r.job_id
        AND (CASE WHEN b.state->>'runnerCredential'='true' THEN c.token_id ELSE g.token_id END)=$3
    )
)`;
