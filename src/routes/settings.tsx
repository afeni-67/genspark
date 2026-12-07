import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/settings")({ component: SettingsPage });

function SettingsPage() {
  return <GensparkApp initialView="settings" />;
}
