// Shared number formatters for the crew CLIs. No dependencies.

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
