import { createClient } from "@/lib/supabase/server";
import { getAgentPolicy } from "@/lib/agent-policy";

export interface CustomerRiskMetric {
  customerId: string;
  customerName: string;
  avgDaysToPay: number;
  riskScore: number;
  riskTier: "Low Risk" | "Medium Risk" | "High Risk";
}

/**
 * Calculates customer risk scores based on historical payment delay.
 */
export async function calculateCustomerRiskScores(tenantId: string): Promise<Record<string, CustomerRiskMetric>> {
  const supabase = await createClient();

  const { data: invoices } = await supabase
    .from("invoices")
    .select("id, contact_id, issue_date, due_date, status, customer:contacts(display_name)")
    .eq("tenant_id", tenantId)
    .in("document_type", ["invoice", "debit_note"]);

  const { data: payments } = await supabase
    .from("payments_received")
    .select("id, contact_id, payment_date")
    .eq("tenant_id", tenantId);

  const customerDelays: Record<string, { name: string; delays: number[] }> = {};

  (invoices || []).forEach((inv) => {
    if (!inv.contact_id) return;
    const name = (inv.customer as any)?.display_name || "Customer";
    if (!customerDelays[inv.contact_id]) {
      customerDelays[inv.contact_id] = { name, delays: [] };
    }

    // Without a due date there's no "late" to measure.
    if (inv.status === "paid" && inv.due_date) {
      const dueDate = new Date(inv.due_date);
      // Find matching payment date or estimate
      const matchingPay = payments?.find((p) => p.contact_id === inv.contact_id);
      const payDate = matchingPay ? new Date(matchingPay.payment_date) : new Date(inv.issue_date);
      const delayDays = Math.max(0, Math.ceil((payDate.getTime() - dueDate.getTime()) / (1000 * 3600 * 24)));
      customerDelays[inv.contact_id].delays.push(delayDays);
    }
  });

  const result: Record<string, CustomerRiskMetric> = {};

  Object.entries(customerDelays).forEach(([custId, val]) => {
    const avgDays = val.delays.length > 0
      ? Math.round(val.delays.reduce((s, d) => s + d, 0) / val.delays.length)
      : 0;

    let riskTier: "Low Risk" | "Medium Risk" | "High Risk" = "Low Risk";
    let riskScore = 0.1;

    if (avgDays > 15) {
      riskTier = "High Risk";
      riskScore = 0.85;
    } else if (avgDays > 5) {
      riskTier = "Medium Risk";
      riskScore = 0.45;
    }

    result[custId] = {
      customerId: custId,
      customerName: val.name,
      avgDaysToPay: avgDays,
      riskScore,
      riskTier,
    };
  });

  return result;
}

/**
 * AR Collections Agent: Evaluates overdue invoices, schedules dunning steps, generates Stripe pay links,
 * and executes L2 autonomy collection notices.
 */
export async function runARCollectionsAgent(tenantId: string) {
  const supabase = await createClient();
  const policy = await getAgentPolicy(supabase, tenantId, "ar_collections_agent");
  if (policy.level === 0) return { processed: 0, scheduled: 0 }; // switched off on the Agents page
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);

  // 1. Calculate customer risk metrics
  const riskMetrics = await calculateCustomerRiskScores(tenantId);

  // 2. Fetch overdue unpaid invoices
  const { data: overdueInvoices } = await supabase
    .from("invoices")
    .select("id, invoice_number, total, balance_due, issue_date, due_date, contact_id, customer:contacts(display_name, email)")
    .eq("tenant_id", tenantId)
    // issued, unpaid receivables with a due date that has passed (drafts were never sent)
    .in("document_type", ["invoice", "debit_note"])
    .in("status", ["sent", "partial", "overdue"])
    .lt("due_date", todayStr);

  if (!overdueInvoices || overdueInvoices.length === 0) {
    return { processed: 0, scheduled: 0 };
  }

  let scheduledCount = 0;

  for (const inv of overdueInvoices) {
    if (!inv.contact_id || !inv.due_date) continue;

    const dueDate = new Date(inv.due_date);
    const overdueDays = Math.max(0, Math.ceil((today.getTime() - dueDate.getTime()) / (1000 * 3600 * 24)));
    const custRisk = riskMetrics[inv.contact_id];

    // Determine appropriate dunning step
    let step: "friendly_reminder" | "firm_followup" | "urgent_notice" | "final_demand" = "friendly_reminder";
    let template = "Step 1: Friendly Payment Reminder";

    // High risk customers (>15 days avg delay) escalate steps faster
    const isHighRisk = custRisk?.riskTier === "High Risk";

    if (overdueDays >= 30 || (isHighRisk && overdueDays >= 20)) {
      step = "final_demand";
      template = "Step 4: Final Demand Notice";
    } else if (overdueDays >= 14 || (isHighRisk && overdueDays >= 10)) {
      step = "urgent_notice";
      template = "Step 3: Urgent Past Due Notice";
    } else if (overdueDays >= 7 || (isHighRisk && overdueDays >= 5)) {
      step = "firm_followup";
      template = "Step 2: Firm Payment Request + Stripe Link";
    }

    // No pay link here: the old one was a made-up checkout.stripe.com URL that led nowhere. Real
    // Stripe Checkout links come from lib/actions/stripe-checkout.ts once Stripe keys are configured.
    const stripePaymentUrl: string | null = null;

    // Check if dunning step already exists for invoice
    const { data: existingDunning } = await supabase
      .from("dunning_schedules")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("invoice_id", inv.id)
      .eq("step", step)
      .maybeSingle();

    if (!existingDunning) {
      // Schedule the reminder. It is never marked "sent": no email provider is connected, so
      // nothing actually reaches the customer — saying it did was misleading.
      const { data: newDunning } = await supabase
        .from("dunning_schedules")
        .insert({
          tenant_id: tenantId,
          invoice_id: inv.id,
          customer_id: inv.contact_id,
          step,
          scheduled_for: todayStr,
          status: "scheduled",
          sent_at: null,
          template_used: template,
          stripe_payment_url: stripePaymentUrl,
        })
        .select("id")
        .single();

      if (newDunning) {
        // Log agent action
        await supabase.from("agent_actions").insert({
          tenant_id: tenantId,
          agent_name: "ar_collections_agent",
          module: "ar",
          trigger_event: "invoice_overdue_dunning",
          input_context: {
            invoice_id: inv.id,
            customer_id: inv.contact_id,
            overdue_days: overdueDays,
            risk_tier: custRisk?.riskTier || "Low Risk",
          },
          proposed_action: {
            dunning_step: step,
            template,
            stripe_payment_url: stripePaymentUrl,
            balance_due: inv.balance_due || inv.total,
          },
          confidence_score: 0.98,
          autonomy_level: policy.level,
          status: "proposed",
        });

        scheduledCount++;
      }
    }
  }

  return { processed: overdueInvoices.length, scheduled: scheduledCount };
}
