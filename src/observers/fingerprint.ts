import { createHash } from "node:crypto";
import type { Event } from "../collector/eventModels.js";

const DYNAMIC = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\b\d{10,}\b/g,
  /\btask_[a-z0-9]+\b/gi,
  /\btrace_[a-z0-9]+\b/gi,
  /\bevt_[a-z0-9]+\b/gi,
  /\buser_[a-z0-9]+\b/gi,
  /\/tmp\/[^\s]+/g,
  /line \d+/gi,
];

function normalizeMessage(msg: string | null | undefined): string {
  if (!msg) return "";
  let text = msg.trim();
  for (const pat of DYNAMIC) text = text.replace(pat, "<ID>");
  text = text.replace(/\s+/g, " ");
  return text.slice(0, 500);
}

export class FingerprintGenerator {
  generate(event: Event): string {
    const parts = [
      event.error_type ?? "",
      event.module ?? "",
      event.operation ?? "",
      normalizeMessage(event.error_message),
    ];
    if (event.stack_trace) {
      const first = event.stack_trace.trim().split("\n")[0]?.slice(0, 200) ?? "";
      parts.push(normalizeMessage(first));
    }
    let raw = parts.filter(Boolean).join("|");
    if (!raw.replace(/\|/g, "").trim()) {
      raw = `${event.event_type}|${event.module ?? "unknown"}`;
    }
    const digest = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
    const label = (event.error_type || String(event.event_type)).slice(0, 40);
    return `${label}:${digest}`;
  }
}
