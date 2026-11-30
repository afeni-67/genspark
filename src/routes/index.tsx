import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
  return <GensparkApp />;
}
