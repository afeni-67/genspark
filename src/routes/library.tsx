import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/library")({ component: LibraryPage });

function LibraryPage() {
  return <GensparkApp initialView="library" />;
}
