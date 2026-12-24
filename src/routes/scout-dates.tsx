import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/scout-dates")({ component: ScoutDatesPage });

function ScoutDatesPage() {
  return <GensparkApp initialView="scoutdates" />;
}
