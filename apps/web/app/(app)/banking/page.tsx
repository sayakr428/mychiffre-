import { loadTenantContext } from "@/lib/tenant/data";
import { BankingClient } from "./banking-client";
import { loadBanking } from "./load";

export default async function BankingPage() {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) {
    return <div className="p-8 text-center text-muted-foreground">No active workspace</div>;
  }

  return <BankingClient {...await loadBanking(activeTenantId)} />;
}
