import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { createClient, getCurrentUser } from "@/lib/supabase/server";

export const ACTIVE_TENANT_COOKIE = "vitacount_tenant_id";

export type TenantSummary = {
  id: string;
  name: string;
  plan_tier: string;
};

export type MembershipSummary = {
  tenant_id: string;
  role: string;
  tenant: TenantSummary | null;
};

// Every page needs the user's memberships before it can query anything, which made each
// navigation wait on an extra Supabase round-trip. They rarely change, so keep them briefly
// in memory per user (RLS still guards every query). Code that changes memberships or a
// workspace's name calls forgetMemberships(); anything else shows up within the TTL.
const MEMBERSHIP_TTL_MS = 30_000;
const membershipCache = new Map<string, { at: number; value: MembershipSummary[] }>();

export async function forgetMemberships() {
  membershipCache.clear();
}

// Also memoised per request: the layout and nearly every page ask for the same memberships.
export const getUserMemberships = cache(async (): Promise<MembershipSummary[]> => {
  const user = await getCurrentUser();
  const hit = user ? membershipCache.get(user.id) : undefined;
  if (hit && Date.now() - hit.at < MEMBERSHIP_TTL_MS) return hit.value;

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("memberships")
    .select("tenant_id, role, tenant:tenants(id, name, plan_tier)")
    .eq("status", "active");

  if (error) {
    throw error;
  }

  const value = data ?? [];
  // Never cache "no workspaces": a just-accepted invite must not be stuck on onboarding.
  if (user && value.length > 0) membershipCache.set(user.id, { at: Date.now(), value });
  return value;
});

export async function getActiveTenantId(
  memberships: MembershipSummary[],
): Promise<string | null> {
  const cookieStore = await cookies();
  const cookieValue = cookieStore.get(ACTIVE_TENANT_COOKIE)?.value;

  if (cookieValue && memberships.some((m) => m.tenant_id === cookieValue)) {
    return cookieValue;
  }

  return memberships[0]?.tenant_id ?? null;
}

export const loadTenantContext = cache(async () => {
  const memberships = await getUserMemberships();
  const activeTenantId = await getActiveTenantId(memberships);
  const active = memberships.find((m) => m.tenant_id === activeTenantId) ?? null;

  return {
    memberships,
    activeTenantId,
    activeTenant: active?.tenant ?? null,
    role: active?.role ?? null,
  };
});
