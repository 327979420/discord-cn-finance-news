import { sha256 } from "../utils/hash.js";
import { fetchWithTimeout, sleep } from "../utils/http.js";
import { stripHtml } from "../utils/text.js";

const MARKET_PAGES = [
  { key: "index", url: "https://tw.stock.yahoo.com/world-indices" },
  { key: "stock", url: "https://tw.stock.yahoo.com/us-market" },
  { key: "commodity", url: "https://tw.stock.yahoo.com/commodities" },
  { key: "crypto", url: "https://tw.stock.yahoo.com/cryptocurrencies" }
];

export class MarketMovesSource {
  constructor(options = {}) {
    this.name = "全球市场异动";
    this.instruments = Array.isArray(options.instruments) ? options.instruments : [];
    // Every quote read in the latest fetch, for the digest card's market header.
    this.lastQuotes = [];
  }

  async fetch(context) {
    const pageTexts = new Map();
    const failures = [];

    for (const page of MARKET_PAGES) {
      try {
        const response = await fetchWithTimeout(page.url, {
          headers: {
            accept: "text/html,application/xhtml+xml",
            "accept-language": "zh-TW,zh;q=0.9,en;q=0.6",
            "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/138 Safari/537.36"
          }
        }, context.timeoutMs);
        if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
        pageTexts.set(page.key, stripHtml(markTrend(await response.text())));
      } catch (error) {
        failures.push(`${page.key}: ${error instanceof Error ? error.message : String(error)}`);
      }
      await sleep(350);
    }

    if (!pageTexts.size) throw new Error(`Yahoo公开行情页面全部失败：${failures.join("；")}`);

    const now = new Date();
    const output = [];
    const quotes = [];
    let foundQuotes = 0;
    for (const instrument of this.instruments) {
      const pageKey = pageKeyForInstrument(instrument);
      if (!pageKey) continue;
      const text = pageTexts.get(pageKey);
      let quote = text ? extractQuote(text, instrument.symbol) : undefined;
      // Yahoo's crypto table shows no direction for the 24-hour change, so
      // extractQuote skips it; Coinbase's public 24-hour stats fill the gap.
      if (!quote && pageKey === "crypto") quote = await fetchCoinbaseQuote(instrument.symbol, context.timeoutMs).catch(() => undefined);
      if (!quote) continue;
      foundQuotes += 1;
      quotes.push({ ...instrument, ...quote });
      const item = detectDailyPageMove(quote, instrument, now);
      if (item) output.push(item);
    }

    this.lastQuotes = quotes;
    console.log(JSON.stringify({
      time: now.toISOString(),
      level: failures.length ? "warn" : "info",
      message: "Yahoo公开行情雷达完成",
      pages: pageTexts.size,
      failedPages: failures.length,
      configuredInstruments: this.instruments.length,
      foundQuotes,
      alerts: output.length,
      ...(failures.length ? { failures } : {})
    }));

    return output;
  }
}

// Yahoo Taiwan tables read 股價 漲跌 漲跌幅(%) … 昨收 and show direction only by
// colour and a small triangle, never a minus sign. Turns the triangle in each
// change cell into an explicit "+" or "-" before tags are stripped.
// Since the 2026-12-03 redesign each change cell carries a screen-reader label
// (<span class="sr-only">上漲</span> / 下跌) instead.
export function markTrend(html) {
  return String(html)
    .replace(
      /(C\(\$c-trend-(up|down)\)"[^>]*>\s*<span class="Mend\(4px\) Bds\(s\)"[^>]*><\/span>\s*)(?=[0-9])/g,
      (_, cell, trend) => `${cell}${trend === "down" ? "-" : "+"}`
    )
    .replace(
      /<span class="sr-only">\s*(上漲|上涨|下跌)\s*<\/span>\s*(?=[0-9])/g,
      (_, label) => (label === "下跌" ? "-" : "+")
    );
}

// The direction comes from the marked sign, checked against price minus 昨收
// where 昨收 matches the change (crypto shows a 24-hour change instead). A
// quote with no sign and no matching 昨收, or where the two disagree, is
// skipped rather than guessed.
export function extractQuote(text, symbol) {
  const index = String(text).indexOf(symbol);
  if (index < 0) return undefined;
  const segment = String(text).slice(index + symbol.length, index + symbol.length + 260);
  const match = segment.match(/([0-9][0-9,.]*)\s+([+-]?[0-9][0-9,.]*)\s+([+-]?\d+(?:\.\d+)?)%(?:\s+(\S+)\s+(\S+)\s+([0-9][0-9,.]*)\s+([0-9][0-9,.]*))?/);
  if (!match) return undefined;

  const price = numberFrom(match[1]);
  const change = numberFrom(match[2]);
  const pct = Number(match[3]);
  if (![price, change, pct].every(Number.isFinite)) return undefined;

  const marked = /^[+-]/.test(match[2]) || /^[+-]/.test(match[3]);
  const markedSign = match[2].startsWith("-") || match[3].startsWith("-") ? -1 : 1;
  const previousClose = numberFrom(match[7]);
  const difference = previousClose > 0 ? price - previousClose : undefined;
  const closeAgrees = Number.isFinite(difference) &&
    Math.abs(Math.abs(difference) - Math.abs(change)) <= Math.max(0.02, Math.abs(change) * 0.01);
  const closeSign = difference < 0 ? -1 : 1;

  let sign;
  if (marked && closeAgrees && Math.abs(change) > 0 && markedSign !== closeSign) return undefined;
  if (marked) sign = markedSign;
  else if (closeAgrees) sign = closeSign;
  else return undefined;
  return { price, absoluteChange: sign * Math.abs(change), changePct: sign * Math.abs(pct) };
}

export function detectDailyPageMove(quote, instrument, now = new Date()) {
  const threshold = Number(instrument.dayThreshold || 0);
  const changePct = Number(quote?.changePct);
  if (!Number.isFinite(changePct) || threshold <= 0 || Math.abs(changePct) < threshold) return undefined;

  const direction = changePct >= 0 ? "涨" : "跌";
  const absPct = Math.abs(changePct);
  const ticker = instrument.type === "stock" ? `（${instrument.symbol}）` : "";
  // Crypto has no session close: its change is over the past 24 hours, not since today's open.
  const scope = instrument.type === "crypto" ? "24小时" : "日内";
  const title = `${instrument.name}${ticker}${scope}${direction}${formatPercent(absPct)}`;
  const sessionDate = now.toISOString().slice(0, 10);
  const level = Math.max(1, Math.floor(absPct / threshold));
  const id = `market:${sha256(`${instrument.symbol}:day:${direction}:${level}:${sessionDate}`)}`;
  const source = instrument.group === "stock"
    ? "明星股异动"
    : instrument.group === "cross-asset" ? "跨资产异动" : "全球指数异动";
  const strength = absPct / threshold;

  return {
    id,
    source,
    sourceKind: "market",
    title,
    description: `最新价${quote.price}；${scope}${direction}${formatPercent(absPct)}`,
    publishedAt: now.toISOString(),
    language: "zh",
    marketMovePct: changePct,
    marketMoveBasis: "day",
    moveStrength: strength,
    assetType: instrument.type || instrument.group || "market",
    importanceHint: Math.min(100, Math.round(74 + Math.min(22, Math.max(0, strength - 1) * 14)))
  };
}

export async function fetchCoinbaseQuote(symbol, timeoutMs) {
  const response = await fetchWithTimeout(`https://api.exchange.coinbase.com/products/${encodeURIComponent(symbol)}/stats`, {
    headers: { accept: "application/json", "user-agent": "discord-cn-finance-news/0.2" }
  }, timeoutMs);
  if (!response.ok) throw new Error(`Coinbase ${response.status}`);
  return coinbaseQuote(await response.json());
}

// 24-hour change from Coinbase's open (price 24 hours ago) and last trade.
export function coinbaseQuote(stats) {
  const open = Number(stats?.open);
  const last = Number(stats?.last);
  if (!(open > 0) || !(last > 0)) return undefined;
  return {
    price: Math.round(last * 100) / 100,
    absoluteChange: Math.round((last - open) * 100) / 100,
    changePct: Math.round((last / open - 1) * 10000) / 100
  };
}

function pageKeyForInstrument(instrument) {
  if (instrument.group === "index" || instrument.type === "index") return "index";
  if (instrument.group === "stock" || instrument.type === "stock") return "stock";
  if (instrument.type === "commodity") return "commodity";
  if (instrument.type === "crypto") return "crypto";
  return undefined;
}

function numberFrom(value) {
  const number = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(number) ? number : undefined;
}

function formatPercent(value) {
  const digits = value >= 10 ? 1 : 2;
  return `${value.toFixed(digits).replace(/\.0+$|(?<=\.[0-9])0+$/g, "")}%`;
}

// Legacy chart helper retained for unit-test compatibility. Runtime no longer calls Yahoo's chart endpoint.
export function detectMarketMove(payload, instrument, now = Date.now()) {
  const result = payload?.chart?.result?.[0];
  if (!result) return undefined;
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = result?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(closes) || !timestamps.length) return undefined;
  const points = timestamps
    .map((timestamp, index) => ({ timestamp: Number(timestamp), close: Number(closes[index]) }))
    .filter((point) => Number.isFinite(point.timestamp) && Number.isFinite(point.close) && point.close > 0);
  if (points.length < 2) return undefined;

  const latest = points.at(-1);
  const previousClose = firstFinite(result.meta?.chartPreviousClose, result.meta?.previousClose);
  const dayPct = previousClose > 0 ? percentageChange(latest.close, previousClose) : undefined;
  const suddenMinutes = instrument.suddenMinutes || 30;
  const targetTimestamp = latest.timestamp - suddenMinutes * 60;
  let reference = points[0];
  for (const point of points) {
    if (point.timestamp <= targetTimestamp) reference = point;
    else break;
  }
  const suddenPct = reference && reference.timestamp < latest.timestamp ? percentageChange(latest.close, reference.close) : undefined;
  const dayThreshold = Number(instrument.dayThreshold || 0);
  const suddenThreshold = Number(instrument.suddenThreshold || 0);
  const dayStrength = Number.isFinite(dayPct) && dayThreshold > 0 ? Math.abs(dayPct) / dayThreshold : 0;
  const suddenStrength = Number.isFinite(suddenPct) && suddenThreshold > 0 ? Math.abs(suddenPct) / suddenThreshold : 0;
  if (dayStrength < 1 && suddenStrength < 1) return undefined;

  const basis = suddenStrength >= dayStrength ? "sudden" : "day";
  const changePct = basis === "sudden" ? suddenPct : dayPct;
  const threshold = basis === "sudden" ? suddenThreshold : dayThreshold;
  if (!Number.isFinite(changePct) || threshold <= 0) return undefined;
  const direction = changePct >= 0 ? "涨" : "跌";
  const absPct = Math.abs(changePct);
  const scope = basis === "sudden" ? `过去${suddenMinutes}分钟` : "日内";
  const ticker = instrument.type === "stock" ? `（${instrument.symbol}）` : "";
  const latestMs = latest.timestamp * 1000;
  if (now - latestMs > 3 * 60 * 60 * 1000) return undefined;
  return {
    id: `market:${sha256(`${instrument.symbol}:${basis}:${direction}:${Math.max(1, Math.floor(absPct / threshold))}:${Math.floor(latest.timestamp / 3600)}`)}`,
    source: instrument.group === "stock" ? "明星股异动" : instrument.group === "cross-asset" ? "跨资产异动" : "全球指数异动",
    sourceKind: "market",
    title: `${instrument.name}${ticker}${scope}${direction}${formatPercent(absPct)}`,
    publishedAt: new Date(latestMs).toISOString(),
    language: "zh",
    marketMovePct: changePct,
    marketMoveBasis: basis,
    assetType: instrument.type || instrument.group || "market",
    importanceHint: 80
  };
}

function percentageChange(current, previous) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return undefined;
  return (current / previous - 1) * 100;
}

function firstFinite(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}
