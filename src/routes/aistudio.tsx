import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/aistudio")({ component: AiStudioPage });

function AiStudioPage() {
  return <GensparkApp initialView="aistudio" />;
}
