# Design system conventions

Read when brief names a design system or asks to "look like" Google, Apple, Microsoft or a Tailwind/shadcn app. Values marked [U] come from memory, not an official source fetched in December 2026. When exact fidelity matters, check the official docs listed per system.

## Material 3 and M3 Expressive (Google)

Docs: m3.material.io. M3 Expressive was announced on 2025-05-13 with Android 16. It adds bolder shapes, stronger type contrast, spring motion and more colour.

- **Colour:** tonal palettes and dynamic colour, with role pairs such as `primary` / `on-primary` and `surface` / `surface-container`. Elevation is shown with a surface tint rather than shadow.
- **Spacing:** 4dp grid [U].
- **Shape scale [U]:**

  | Token | Radius |
  |---|---|
  | none | 0 |
  | extra-small | 4 |
  | small | 8 |
  | medium | 12 |
  | large | 16 |
  | extra-large | 28 |
  | large-increased (Expressive) | 20 |
  | extra-large-increased (Expressive) | 32 |
  | extra-extra-large (Expressive) | 48 |

  Buttons are pill-shaped (full radius).
- **Type [U]:** roles display, headline, title, body and label, each in large, medium and small. Examples: body-large 16/24, title-large 22/28, display-large 57/64. Font is Roboto, or Roboto Flex in Expressive.
- **State layers [U]:** hover 8%, focus 10%, pressed 10% overlay of the content colour.
- **Motion:** springs. A CSS approximation is `cubic-bezier(.34,1.56,.64,1)`; provide a reduced-motion path.

```css
:root{--md-primary:#6750a4;--md-on-primary:#fff;--md-surface:#fef7ff;--md-surface-container:#f3edf7;--md-outline:#79747e}
.md-btn{position:relative;height:40px;padding:0 24px;border:0;border-radius:999px;background:var(--md-primary);color:var(--md-on-primary);font:500 14px/20px Roboto,system-ui,sans-serif;letter-spacing:.1px}
.md-btn::after{content:"";position:absolute;inset:0;border-radius:inherit;background:currentColor;opacity:0;transition:opacity .15s}
.md-btn:hover::after{opacity:.08}.md-btn:focus-visible::after,.md-btn:active::after{opacity:.1}
.md-card{background:var(--md-surface-container);border-radius:12px;padding:16px}
.md-field{border:1px solid var(--md-outline);border-radius:4px}
```

## Fluent 2 (Microsoft)

Docs: fluent2.microsoft.design. No source was fetched; every value below is [U].

- **Spacing:** 4px base (2, 4, 6, 8, 12, 16, 20, 24, 32, 40).
- **Radius:** none 0, small 2, medium 4, large 6, xLarge 8, 2xLarge 12, circular.
- **Font:** Segoe UI Variable, then Segoe UI, then system-ui.
- **Type ramp:** caption 12, body 14, subtitle 16–20, title 24–28, display 68.
- **Colour:** brand blue `#0F6CBD`.
- **Elevation:** shadow2, 4, 8, 16, 28 and 64. Materials are acrylic and mica; use the glass fallbacks for them.
- **Focus:** double ring, dark inside and light outside.
- **Density:** compact 32px controls. Keep 24px minimum targets.

```css
.fl-btn{min-height:32px;padding:0 12px;border-radius:4px;border:1px solid #8a8a8a;background:#fff;color:#242424;font:400 14px/20px "Segoe UI Variable","Segoe UI",system-ui,sans-serif}
.fl-btn.primary{background:#0f6cbd;color:#fff;border-color:transparent}
.fl-btn:focus-visible{outline:2px solid #000;outline-offset:1px;box-shadow:0 0 0 3px #fff}
.fl-card{border-radius:8px;box-shadow:0 0 2px rgba(0,0,0,.12),0 2px 4px rgba(0,0,0,.14)}
```

## Apple HIG

Docs: developer.apple.com/design. Values are [U].

- **Font:** SF Pro through `-apple-system, system-ui`. Body is 17pt.
- **Targets:** 44pt minimum.
- **Corners:** continuous ("squircle") corners and concentric radii, so inner radius = outer radius − padding.
- **Materials:** vibrancy, and Liquid Glass since iOS 26. See styles.md section 4.

## Tailwind CSS v4

Docs: tailwindcss.com/docs.

- **Spacing:** `--spacing: 0.25rem` (4px) is verified, so `p-4` = 1rem.
- **Radius:** v3 defaults were sm .125rem, default .25rem, lg .5rem, full 9999px. v4 renamed the sizes (`--radius-xs` = .125rem) [U for the full v4 list].
- **Type [U]:**

  | Class | Size / line height |
  |---|---|
  | xs | 12/16 |
  | sm | 14/20 |
  | base | 16/24 |
  | lg | 18/28 |
  | xl | 20/28 |
  | 2xl | 24/32 |
  | 3xl | 30/36 |
  | 4xl | 36/40 |

- **Breakpoints [U]:** sm 640, md 768, lg 1024, xl 1280, 2xl 1536.

## shadcn/ui and Radix

- **shadcn tokens:** verified. See styles.md section 10.
- **Radix colour scale [U]:** 12 steps per hue.

  | Steps | Use |
  |---|---|
  | 1–2 | App backgrounds |
  | 3–5 | Component backgrounds (normal, hover, active) |
  | 6–8 | Borders; 7–8 for interactive and focus |
  | 9–10 | Solid fills |
  | 11–12 | Text (low and high contrast) |
