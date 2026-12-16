import { redirect } from "next/navigation";
import { getCurrentUser, getProfileName } from "@/lib/supabase/server";
import { loadTenantContext } from "@/lib/tenant/data";
import { TenantProvider } from "@/lib/tenant/context";
import { AppShell } from "@/components/app-shell";
import { AgentChat } from "@/components/agent-chat";
import { AgentCursor } from "@/components/agent-cursor";
import { AiChatsProvider } from "@/components/ai-chats";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  // Independent lookups — run them together rather than one after another.
  const [{ memberships, activeTenantId, activeTenant, role }, fullName] =
    await Promise.all([loadTenantContext(), getProfileName(user.id)]);

  if (memberships.length === 0) {
    redirect("/onboarding");
  }

  return (
    <TenantProvider value={{ memberships, activeTenantId, activeTenant, role }}>
      <AgentChat>
        <AiChatsProvider>
          <AppShell fullName={fullName} email={user.email}>
            {children}
          </AppShell>
        </AiChatsProvider>
      </AgentChat>
      <AgentCursor />
    </TenantProvider>
  );
}
