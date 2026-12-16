import "server-only";
import type { createClient } from "@/lib/supabase/server";

type Supabase = Awaited<ReturnType<typeof createClient>>;

export type AgentName = "ap_bookkeeping_agent" | "reconciliation_agent" | "ar_collections_agent";

/**
 * Autonomy levels, as set on the Agents page (tenants.settings.agent_policies):
 *   0 = off (kill switch) · 1 = propose only, a person approves · 2 = act on its own above the threshold.
 * Remediation plan D-13: agents default to L1 (review-first). Autonomous action needs an explicit L2.
 */
export const DEFAULT_AGENT_LEVEL = 1;
export const DEFAULT_AUTO_MATCH_THRESHOLD = 0.95;

export interface AgentPolicy {
  level: 0 | 1 | 2;
  autoMatchThreshold: number;
}

export async function getAgentPolicy(supabase: Supabase, tenantId: string, agent: AgentName): Promise<AgentPolicy> {
  const { data } = await supabase.from("tenants").select("settings").eq("id", tenantId).maybeSingle();
  const settings = (data?.settings ?? {}) as { agent_policies?: Record<string, unknown>; auto_match_threshold?: unknown };
  const raw = Number(settings.agent_policies?.[agent]);
  const level = (raw === 0 || raw === 1 || raw === 2 ? raw : DEFAULT_AGENT_LEVEL) as AgentPolicy["level"];
  const threshold = Number(settings.auto_match_threshold);
  return {
    level,
    autoMatchThreshold: Number.isFinite(threshold) && threshold > 0 && threshold <= 1 ? threshold : DEFAULT_AUTO_MATCH_THRESHOLD,
  };
}
