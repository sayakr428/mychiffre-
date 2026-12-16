import { AiChatPage } from "@/components/ai-chats";

export const metadata = { title: "AI Chat" };

export default async function ChatPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AiChatPage id={decodeURIComponent(id)} />;
}
