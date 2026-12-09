// Lays out a digest as one Discord embed, built to be scanned in seconds:
// title with slot and date, the main story in bold, two or three market rows
// with ▲▼, then up to six numbered one-line points, each with a grey topic tag
// and one small ↗ link. Source names sit once in the footer. Layout lives here,
// not in the prompt, so every card looks the same whichever writer produced it.

import { localDateLabel } from "./digest-schedule.js";
import { TOPIC_TAGS } from "./digest-writer.js";

const COLOR = 0x3b82f6;
const DESCRIPTION_LIMIT = 4096;
const NUMBERS = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨"];

const SOURCE_LABEL = [
  [/^BlockBeats/i, "律动"],
  [/^方程式/, "方程式"],
  [/^Yahoo/i, "Yahoo"],
  [/^Polymarket/i, "Polymarket"],
  [/^GDELT · (.+)$/, (match) => match[1].replace(/^www\./, "")],
  [/^财联社|^CLS/i, "财联社"]
];

export function sourceLabel(source) {
  for (const [pattern, label] of SOURCE_LABEL) {
    const match = String(source).match(pattern);
    if (match) return typeof label === "function" ? label(match) : label;
  }
  return String(source);
}

// "Yahoo、律动、方程式": each source once, in order of first use.
export function sourceNames(items) {
  return [...new Set(items.map((item) => sourceLabel(item.source)))].join("、");
}

function linkFor(items) {
  const url = items.find((item) => item.url)?.url;
  return url ? ` [↗](${String(url).replace(/\(/g, "%28").replace(/\)/g, "%29")})` : "";
}

function escapeMarkdown(text) {
  return String(text).replace(/([*_`~|>\\[\]])/g, "\\$1");
}

export function buildDigestEmbed({ slot, digest, marketRows, timeZone, now = new Date() }) {
  const lines = digest.lines || [];
  const render = (withLinks) => {
    const blocks = [];
    if (digest.headline) blocks.push(`**${escapeMarkdown(digest.headline)}**`);
    if (marketRows.length) blocks.push(marketRows.map((row) => `\`${row.label}\` ${row.text}`).join("\n"));
    if (lines.length) {
      blocks.push(lines.map((line, index) => {
        const tag = TOPIC_TAGS[line.topic] || line.topic;
        return `${NUMBERS[index] || `${index + 1}.`} \`${tag}\` ${escapeMarkdown(line.text)}${withLinks ? linkFor(line.items) : ""}`;
      }).join("\n"));
    }
    return blocks.join("\n\n");
  };
  let description = render(true);
  if (description.length > DESCRIPTION_LIMIT) description = render(false);
  const used = lines.flatMap((line) => line.items);
  const footer = [
    digest.writer === "claude" ? "Claude 整理" : "原始标题，未经整理",
    used.length ? `来源 ${sourceNames(used)}` : ""
  ].filter(Boolean).join(" · ");
  return {
    title: `${slot.title} · ${localDateLabel(slot.at || now, timeZone)}`,
    color: COLOR,
    ...(description ? { description: description.slice(0, DESCRIPTION_LIMIT) } : {}),
    footer: { text: footer },
    timestamp: now.toISOString()
  };
}

// Text version for dry runs and logs.
export function embedToText(embed) {
  const parts = [`== ${embed.title} ==`];
  if (embed.description) parts.push(embed.description);
  for (const field of embed.fields || []) parts.push(`\n【${field.name}】\n${field.value}`);
  parts.push(`\n(${embed.footer.text})`);
  return parts.join("\n");
}
