import { notFound } from "next/navigation";
import { loadTenantContext } from "@/lib/tenant/data";
import { BankingClient } from "../banking-client";
import { loadBanking } from "../load";

/** One bank account: its balance, books status, its own review queue and what's already added. */
export default async function BankAccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) {
    return <div className="p-8 text-center text-muted-foreground">No active workspace</div>;
  }

  const data = await loadBanking(activeTenantId, id);
  const account = data.bankAccounts[0];
  if (!account) notFound();

  return <BankingClient {...data} account={account} />;
}
