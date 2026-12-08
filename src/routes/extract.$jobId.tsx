import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/extract/$jobId")({
  component: ExtractJobPage,
});

function ExtractJobPage() {
  const { jobId } = Route.useParams();
  return <GensparkApp initialView="journal" initialJobId={jobId} />;
}
