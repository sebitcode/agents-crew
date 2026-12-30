// Shared formatters for the crew CLIs: numbers, and the output of other tools. No dependencies.

const one = (n) => n.toFixed(1);

export function fmtTokens(n) {
  if (!n) return "–";
  if (n < 1e3) return String(n);
  if (n < 1e6) return `${one(n / 1e3)}k`;
  if (n < 1e9) return `${one(n / 1e6)}M`;
  return `${one(n / 1e9)}B`;
}

export function fmtDuration(ms) {
  if (ms == null) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

// USD: $0.0042 (under one cent), $1.23, $1,234 (from 1000 up). null -> "–".
export function fmtUsd(n) {
  if (n == null || !Number.isFinite(n)) return "–";
  const sign = n < 0 ? "-" : "";
  const a = Math.abs(n);
  if (a === 0) return "$0.00";
  if (a < 0.01) return `${sign}$${a.toFixed(4)}`;
  if (a < 1000) return `${sign}$${a.toFixed(2)}`;
  return `${sign}$${Math.round(a).toLocaleString("en-US")}`;
}

// Tool output without ANSI codes and control characters.
export const clean = (text) =>
  String(text)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b./g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

export const lines = (text) =>
  text
    .split(/\r?\n/)
    .map((l) => clean(l).trim())
    .filter(Boolean);

export const tail = (res) => lines(res.text).slice(-3).join(" | ").slice(0, 300) || `exit ${res.code}`;
