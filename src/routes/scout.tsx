import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/scout")({ component: ScoutPage });

function ScoutPage() {
  return <GensparkApp initialView="scout" />;
}
