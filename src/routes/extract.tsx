import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/extract")({ component: ExtractPage });

function ExtractPage() {
  return <GensparkApp initialView="journal" />;
}
