import assert from "node:assert/strict";
import { test } from "node:test";
import { repoUrl } from "./helpers.mjs";

const { ALIASES, DEFAULT_PRICES, baselineUsd, costUsd, priceFor } = await import(repoUrl("scripts/lib/pricing.mjs"));

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

// 100k input, 20k output, 500k cache read, 40k cache write 5m, 10k cache write 1h.
const ROW = { model: "sonnet", input_tokens: 100_000, output_tokens: 20_000, cache_read_tokens: 500_000, cache_write_5m_tokens: 40_000, cache_write_1h_tokens: 10_000 };

test("pricing: default table and aliases", () => {
  assert.deepEqual(priceFor("claude-opus-5-5"), { in: 4, out: 20, cw5m: 5, cw1h: 8, cr: 0.2 });
  for (const [alias, id] of Object.entries(ALIASES)) assert.deepEqual(priceFor(alias), DEFAULT_PRICES[id], alias);
  assert.deepEqual(priceFor("Sonnet"), DEFAULT_PRICES["claude-sonnet-5-5"]); // case-insensitive
  assert.deepEqual(priceFor("claude-haiku-5-5-20261201"), DEFAULT_PRICES["claude-haiku-5-5"]); // dated suffix
  assert.deepEqual(priceFor("claude-fable-5-2"), { in: 8, out: 40, cw5m: 10, cw1h: 16, cr: 0.2 });
});

test("pricing: unknown model gives null price and null cost", () => {
  assert.equal(priceFor("gpt-9"), null);
  assert.equal(priceFor(null), null);
  assert.equal(priceFor("claude-opus-5-50"), null); // not a suffix of a known id
  assert.equal(costUsd({ ...ROW, model: "gpt-9" }), null);
  assert.equal(costUsd({ ...ROW, model: null }), null);
});

test("pricing: cost hand-computed", () => {
  // 0.1*2 + 0.02*10 + 0.5*0.1 + 0.04*2.5 + 0.01*4 = 0.2+0.2+0.05+0.1+0.04
  close(costUsd(ROW), 0.59);
  // same breakdown as opus: 0.4 + 0.4 + 0.1 + 0.2 + 0.08
  close(baselineUsd(ROW), 1.18);
  // resolved_model wins when priced; unknown resolved model falls back to the alias
  close(costUsd({ ...ROW, resolved_model: "claude-haiku-5-5" }), 0.1 * 0.1 + 0.02 * 0.5 + 0.5 * 0.01 + 0.04 * 0.125 + 0.01 * 0.2);
  close(costUsd({ ...ROW, resolved_model: "claude-haiku-x" }), 0.59);
});

test("pricing: null breakdown gives null cost, never derived from a total", () => {
  assert.equal(costUsd({ model: "sonnet", tokens: 1_000_000 }), null);
  assert.equal(costUsd({ ...ROW, input_tokens: null }), null);
  assert.equal(costUsd({ ...ROW, cache_write_1h_tokens: undefined }), null);
  assert.equal(baselineUsd({ model: "sonnet", tokens: 5 }), null);
  assert.equal(costUsd(null), null);
  close(costUsd({ model: "sonnet", input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_5m_tokens: 0, cache_write_1h_tokens: 0 }), 0);
});

test("pricing: overrides by id or alias, partial overrides, unknown model priced by override", () => {
  assert.equal(priceFor("sonnet", { sonnet: { in: 3 } }).in, 3);
  assert.equal(priceFor("sonnet", { sonnet: { in: 3 } }).out, 10); // rest from defaults
  assert.equal(priceFor("claude-sonnet-5-5", { sonnet: { in: 3 } }).in, 3); // alias override reaches the id
  assert.equal(priceFor("sonnet", { "claude-sonnet-5-5": { out: 11 } }).out, 11);
  assert.equal(priceFor("sonnet", { "claude-sonnet-5-5": { out: 11 }, sonnet: { out: 12 } }).out, 12);
  assert.equal(priceFor("opus", { sonnet: { in: 3 } }).in, 4); // other models untouched
  // an unknown model with a full override is priced
  assert.deepEqual(priceFor("my-model", { "my-model": { in: 1, out: 2, cw5m: 3, cw1h: 4, cr: 5 } }), { in: 1, out: 2, cw5m: 3, cw1h: 4, cr: 5 });
  // incomplete override on an unknown model stays unknown
  assert.equal(priceFor("my-model", { "my-model": { in: 1 } }), null);
  // overrides change the cost
  close(costUsd(ROW, { sonnet: { in: 0, out: 0, cw5m: 0, cw1h: 0, cr: 0 } }), 0);
  // ignores garbage
  assert.deepEqual(priceFor("sonnet", { sonnet: { in: -1 } }), DEFAULT_PRICES["claude-sonnet-5-5"]);
  assert.deepEqual(priceFor("sonnet", "nope"), DEFAULT_PRICES["claude-sonnet-5-5"]);
});

test("loadConfig: pricing section validated, invalid entries skipped with a warning", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { rmTemp, tempDir } = await import("./helpers.mjs");
  const { loadConfig } = await import(repoUrl("scripts/hooks/lib.mjs"));
  const root = tempDir("crew-pricing-");
  const prev = process.env.AGENTS_CREW_LOG_DIR;
  try {
    const logDir = join(root, "log");
    const repo = join(root, "repo");
    mkdirSync(logDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(logDir, "config.json"), JSON.stringify({
      pricing: {
        Sonnet: { in: 3, out: 12 },
        opus: { in: -1 },
        haiku: { in: "1" },
        "my-model": { in: 1, out: 2, cw5m: 3, cw1h: 4, cr: 5 },
        junk: 5,
        empty: {},
      },
    }));
    process.env.AGENTS_CREW_LOG_DIR = logDir;
    const cfg = loadConfig(repo);
    assert.deepEqual(Object.keys(cfg.pricing).sort(), ["my-model", "sonnet"]);
    assert.deepEqual(cfg.pricing.sonnet, { in: 3, out: 12 });
    const w = cfg.warnings.join("\n");
    assert.match(w, /pricing\.opus\.in/);
    assert.match(w, /pricing\.haiku\.in/);
    assert.match(w, /pricing\.junk/);
    assert.match(w, /pricing\.empty/);
    assert.equal(priceFor("sonnet", cfg.pricing).in, 3);
    writeFileSync(join(logDir, "config.json"), JSON.stringify({ pricing: [1] }));
    assert.deepEqual(loadConfig(repo).pricing, {});
    assert.match(loadConfig(repo).warnings.join("\n"), /pricing must be an object/);
  } finally {
    if (prev === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = prev;
    rmTemp(root);
  }
});
