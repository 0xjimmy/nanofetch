import type { ComponentChildren } from "preact";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { decodePayload, type TrackedFeed, type PublicFeedValue } from "@/sdk";

export function Panel({ title, children }: { title: string; children: ComponentChildren }) {
  return <Card class="min-w-0 gap-4">
    <CardHeader><CardTitle as="h2" class="text-lg">{title}</CardTitle></CardHeader>
    <CardContent class="space-y-4">{children}</CardContent>
  </Card>;
}

export function DataTable({ headings, children }: { headings: string[]; children: ComponentChildren }) {
  return <Table>
    <TableHeader><TableRow>{headings.map(name => <TableHead key={name} scope="col">{name}</TableHead>)}</TableRow></TableHeader>
    <TableBody>{children}</TableBody>
  </Table>;
}

export function PublicBadge() {
  return <Badge variant="outline">Public preview (unverified)</Badge>;
}

export function schemaText(schema: TrackedFeed["schema"]) {
  return schema.map(({ name, solType }) => name + " " + (typeof solType === "string" ? solType : JSON.stringify(solType))).join(" · ");
}

export function formatDecodedValue(feed: TrackedFeed | undefined, priceUsd: string) {
  if (feed?.category === "Weather") return Number(priceUsd.slice(1)) + " °C";
  if (feed?.category === "Other") return String(Number(priceUsd.slice(1)));
  return priceUsd;
}

export function formatValue(feed: TrackedFeed, row: PublicFeedValue) {
  return formatDecodedValue(feed, decodePayload(row.payload).priceUsd);
}
