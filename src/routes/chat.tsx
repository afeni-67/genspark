import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/chat")({ component: ChatPage });

function ChatPage() {
  return <GensparkApp initialView="chat" />;
}
