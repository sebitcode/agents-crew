// Model prices and cost in USD. No dependencies.
// Prices are USD per million tokens (MTok). Users can override them in config.json
// (`pricing`), see loadConfig in scripts/hooks/lib.mjs.

// source: platform.claude.com/docs/en/about-claude/pricing + claude-api skill, read 2026-12-19; cache writes from 1.25x/2x multipliers; haiku cache read estimated
export const DEFAULT_PRICES = {
  "claude-fable-5-2": { in: 8, out: 40, cw5m: 10, cw1h: 16, cr: 0.2 },
  "claude-opus-5-5": { in: 4, out: 20, cw5m: 5, cw1h: 8, cr: 0.2 },
  "claude-sonnet-5-5": { in: 2, out: 10, cw5m: 2.5, cw1h: 4, cr: 0.1 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cw5m: 0.125, cw1h: 0.2, cr: 0.01 },
};

export const ALIASES = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

export const PRICE_FIELDS = ["in", "out", "cw5m", "cw1h", "cr"];

// Baseline model for the "all on opus" comparison.
export const BASELINE_MODEL = "claude-opus-5-5";

const isNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const lower = (v) => String(v ?? "").trim().toLowerCase();

// Canonical model id for a model string: exact id, alias, or id plus a suffix
// ("claude-opus-5-5-20261201", "claude-opus-5-5[1m]"). null when unknown.
function canonical(model) {
  const m = lower(model);
  if (!m) return null;
  if (DEFAULT_PRICES[m]) return m;
  if (ALIASES[m]) return ALIASES[m];
  for (const id of Object.keys(DEFAULT_PRICES)) {
    if (m.startsWith(id) && /^[^a-z0-9]/.test(m.slice(id.length))) return id;
  }
  return null;
}

// Prices for a model id or alias, or null when unknown or incomplete.
// overrides: { "<model id or alias>": { in?, out?, cw5m?, cw1h?, cr? } }. An override on the
// exact model string wins, then one on its canonical id, then one on its alias. Missing
// fields come from the default table (null when the model has no default).
export function priceFor(model, overrides) {
  const m = lower(model);
  const id = canonical(m);
  const alias = id ? Object.keys(ALIASES).find((a) => ALIASES[a] === id) : null;
  const ov = {};
  if (overrides && typeof overrides === "object") {
    for (const [k, v] of Object.entries(overrides)) ov[lower(k)] = v;
  }
  const entry = [m, id, alias].filter(Boolean).map((k) => ov[k]).find((v) => v && typeof v === "object");
  const base = id ? DEFAULT_PRICES[id] : null;
  if (!entry && !base) return null;
  const merged = {};
  for (const f of PRICE_FIELDS) {
    const v = entry && isNum(entry[f]) ? entry[f] : base?.[f];
    if (!isNum(v)) return null;
    merged[f] = v;
  }
  return merged;
}

// True when a complete token breakdown is present on the row.
export function hasBreakdown(row) {
  return !!row && row.input_tokens != null && row.output_tokens != null && row.cache_read_tokens != null &&
    row.cache_write_5m_tokens != null && row.cache_write_1h_tokens != null;
}

function priceTokens(row, p) {
  return (
    (Number(row.input_tokens) * p.in +
      Number(row.output_tokens) * p.out +
      Number(row.cache_write_5m_tokens) * p.cw5m +
      Number(row.cache_write_1h_tokens) * p.cw1h +
      Number(row.cache_read_tokens) * p.cr) / 1e6
  );
}

// Cost in USD of a dispatch row: { resolved_model?, model?, input_tokens, output_tokens,
// cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens }. null when the
// breakdown is missing (never derived from a total) or the model is unknown.
// The real model (resolved_model) is used when it is priced; the alias (model) otherwise.
export function costUsd(row, overrides) {
  if (!hasBreakdown(row)) return null;
  const p = priceFor(row.resolved_model, overrides) ?? priceFor(row.model, overrides);
  return p ? priceTokens(row, p) : null;
}

// The same breakdown priced as BASELINE_MODEL ("all on opus"). null when no breakdown.
export function baselineUsd(row, overrides) {
  if (!hasBreakdown(row)) return null;
  const p = priceFor(BASELINE_MODEL, overrides);
  return p ? priceTokens(row, p) : null;
}
