import { getCurrentUser, getProfileName } from "@/lib/supabase/server";
import { AiHome } from "@/components/ai-chats";

/** The AI home. The KPI dashboard that used to live here is now /overview. */
export default async function DashboardPage() {
  const user = await getCurrentUser();
  const fullName = user ? await getProfileName(user.id) : null;
  return <AiHome firstName={fullName?.split(" ")[0] ?? null} />;
}
