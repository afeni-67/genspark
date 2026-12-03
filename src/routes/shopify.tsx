import { createFileRoute } from "@tanstack/react-router";
import { GensparkApp } from "@/components/genspark-app";

export const Route = createFileRoute("/shopify")({ component: ShopifyPage });

function ShopifyPage() {
  return <GensparkApp initialView="shopify" />;
}
