import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { createClient, getCurrentUser } from "@/lib/supabase/server";
import { loadTenantContext } from "@/lib/tenant/data";
import { getActionTool } from "@/lib/agent/actions";

export const runtime = "nodejs";

/**
 * Runs a background action from the AI chat once the user has approved it there.
 * The arguments are validated again here (never trust what comes back from the browser),
 * then the action is recorded in agent_actions like Vita's approved UI actions.
 */
export async function POST(req: Request) {
  const [user, { activeTenantId }] = await Promise.all([getCurrentUser(), loadTenantContext()]);
  if (!user) return NextResponse.json({ error: "Not authenticated." }, { status: 401 });
  if (!activeTenantId) return NextResponse.json({ error: "No active workspace." }, { status: 400 });

  const body = await req.json().catch(() => null);
  const action = getActionTool(typeof body?.name === "string" ? body.name : "");
  const args = body?.args && typeof body.args === "object" ? (body.args as Record<string, unknown>) : null;
  if (!action || !args) return NextResponse.json({ error: "Unknown action." }, { status: 400 });

  const supabase = await createClient();
  const ctx = { supabase, tenantId: activeTenantId };
  const preview = await action.describe(ctx, args);
  if (!("summary" in preview)) return NextResponse.json({ ok: false, message: preview.error });

  const result = await action.execute(ctx, args).catch((err: unknown) => ({
    ok: false,
    message: err instanceof Error ? err.message : "The action failed.",
  }));

  if (result.ok) {
    // Only what actually happened goes on the audit trail (agent_actions has no "failed" status).
    const now = new Date().toISOString();
    await supabase.from("agent_actions").insert({
      tenant_id: activeTenantId,
      agent_name: "vita",
      module: "background",
      trigger_event: "user_request",
      input_context: { action: action.name, fields: preview.fields },
      proposed_action: { summary: preview.summary },
      autonomy_level: 1,
      status: "approved",
      reviewed_by: user.id,
      reviewed_at: now,
      executed_at: now,
    });
    revalidatePath("/", "layout");
  }
  return NextResponse.json(result);
}
