# Style recipes

Read only the section you need. Values marked [U] are common practice, not checked against an official source. Research date: December 2026.

## Contents

1. Minimal / flat
2. Swiss / editorial / type-first
3. Glassmorphism
4. Apple Liquid Glass
5. Neumorphism
6. Claymorphism
7. Neo-brutalism
8. Bento grid
9. Linear / Vercel dark SaaS
10. shadcn neutral
11. Skeuomorphism revival
12. Retro / Y2K
13. Dark mode as style
14. Other current trends
15. Observability console (LLM-ops / tracing)

Material 3 and Fluent 2: see [design-systems.md](design-systems.md).

---

## 1. Minimal / flat

Content first. Whitespace carries structure.

- Traits: neutral palette plus one accent; system sans or Inter; radius 4–8px; no or very light shadows; hairline borders; generous spacing; 150–200ms fades.
- Pitfalls: pale grey text under 4.5:1 (`#666` on white is a safe muted, 5.7:1). Flat buttons still need an affordance: fill or border.
- Examples: Stripe docs, Notion, Apple marketing pages.

```css
:root{--bg:#fff;--fg:#111;--muted:#666;--line:#e5e5e5;--accent:#2563eb;--r:6px}
body{font:16px/1.6 system-ui,-apple-system,"Segoe UI",Inter,sans-serif;color:var(--fg);background:var(--bg)}
.card{border:1px solid var(--line);border-radius:var(--r);padding:24px}
section{padding-block:clamp(48px,8vw,128px)}
input{border:1px solid #8a8a8a} /* control boundary needs 3:1; --line is decorative only */
```

## 2. Swiss / editorial / type-first

Grid, oversized type, asymmetric layout. Listed in 2026 trend reports as editorial and type-first.

- Traits: 12-column grid; strong type scale; 1–2 colours plus black on white; radius 0; 1px rules instead of boxes.
- Pitfalls: huge type must reflow, so use `clamp()` and `overflow-wrap:anywhere`. Keep body lines at 45–75ch.
- Examples: magazine sites, Pentagram-style agency sites.

```css
h1{font:700 clamp(3rem,9vw,8rem)/.95 "Inter Tight","Helvetica Neue",Arial,sans-serif;letter-spacing:-.04em;overflow-wrap:anywhere}
.grid{display:grid;grid-template-columns:repeat(12,1fr);gap:24px}
.lede{font-family:"Source Serif 4",Georgia,serif;max-width:65ch}
hr{border:0;border-top:1px solid currentColor}
```

## 3. Glassmorphism

Frosted translucent panels over a colourful backdrop. 2026 usage is selective: glass chrome, opaque reading zones.

- Traits: gradient or image behind; surface `rgba(255,255,255,.12–.25)`; radius 16–24px; 1px light border; soft diffuse shadow.
- Pitfalls:
  - Contrast changes with the backdrop. Put text on a tint of 0.5 opacity or more, or a solid reading zone. Check contrast against the worst-case backdrop.
  - `backdrop-filter` is GPU-costly. Use it on few, small elements. Never animate blur. Avoid it on long scrolling lists.
  - Give a solid fallback for no support, `prefers-reduced-transparency` and `prefers-contrast: more`.
- Examples: macOS, Windows Acrylic, iOS Control Center.

```css
.glass{background:rgba(255,255,255,.15);
 -webkit-backdrop-filter:blur(16px) saturate(180%);backdrop-filter:blur(16px) saturate(180%);
 border:1px solid rgba(255,255,255,.3);border-radius:20px;
 box-shadow:0 8px 32px rgba(0,0,0,.18),inset 0 1px 0 rgba(255,255,255,.4)}
@supports not (backdrop-filter:blur(1px)){.glass{background:rgba(30,30,40,.92);color:#fff}}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){.glass{background:#1e1e28;color:#fff;-webkit-backdrop-filter:none;backdrop-filter:none}}
```

## 4. Apple Liquid Glass

Apple's material since iOS 26 (WWDC 2025). Clear, refractive glass for the control layer, with spring motion.

- Traits: very light tint; specular edge highlights; lensing; large concentric radii; controls float over content; shapes morph with springs.
- CSS limits: `backdrop-filter` only blurs. True refraction needs an SVG `feDisplacementMap` referenced by `backdrop-filter:url(#id)`, which works reliably only in Chromium. Default to the approximation below; add SVG refraction only as Chromium-only progressive enhancement.
- Use for navigation and controls only, never for content or text-heavy surfaces [U].
- Pitfalls: legibility is the main public criticism. Strong distortion hurts reading while scrolling. Same performance cost and fallbacks as glassmorphism. Springs need a reduced-motion path.
- Examples: iOS 26, macOS 26.

```css
.lg{background:linear-gradient(135deg,rgba(255,255,255,.28),rgba(255,255,255,.06));
 -webkit-backdrop-filter:blur(8px) saturate(160%) brightness(1.05);backdrop-filter:blur(8px) saturate(160%) brightness(1.05);
 border-radius:28px;border:1px solid rgba(255,255,255,.35);
 box-shadow:inset 0 1px 1px rgba(255,255,255,.6),inset 0 -1px 1px rgba(255,255,255,.1),0 10px 30px rgba(0,0,0,.12);
 transition:transform .35s cubic-bezier(.34,1.56,.64,1)}
@media (prefers-reduced-motion:reduce){.lg{transition:none}}
@supports not (backdrop-filter:blur(1px)){.lg{background:rgba(30,30,40,.92);color:#fff}}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){.lg{background:#1e1e28;color:#fff;-webkit-backdrop-filter:none;backdrop-filter:none}}
```

## 5. Neumorphism (soft UI)

Elements extruded from or pressed into a same-colour background with paired light and dark shadows.

- Traits: background and surface the same mid-light grey (`#e0e5ec`); radius 12–30px; no visible borders by default.
- Pitfalls: shadow-only boundaries fail the 3:1 non-text contrast rule. Mitigate:
  - Add a 1px border of 3:1 or more on every control.
  - Show active and pressed state with an accent colour or a label, not only an inset shadow.
  - Never use the shadow as the focus indicator.
- Use only as embellishment on a few controls. Mostly a concept style; little production use.

```css
.neu{background:#e0e5ec;border:1px solid #738096;border-radius:16px;box-shadow:8px 8px 16px #a3b1c6,-8px -8px 16px #fff}
.neu:active,.neu[aria-pressed=true]{box-shadow:inset 6px 6px 12px #a3b1c6,inset -6px -6px 12px #fff;border-color:var(--accent,#3b5bdb)}
.neu:focus-visible{outline:2px solid var(--accent,#3b5bdb);outline-offset:3px}
```

## 6. Claymorphism

Puffy, friendly 3D clay look.

- Traits: saturated pastel fills; radius 24–40px; outer shadow plus inner light and dark shadows; rounded fonts.
- Pitfalls: white text on pastel usually fails 4.5:1, so use dark text or deeper fills. Heavy shadow stacks are costly on many elements.
- Examples: Duolingo-like playful UIs, 3D icon sets.

```css
.clay{background:#a78bfa;color:#1a1033;border-radius:32px;
 box-shadow:12px 12px 24px rgba(88,60,180,.35),inset -8px -8px 16px rgba(0,0,0,.15),inset 8px 8px 16px rgba(255,255,255,.45)}
body{font-family:"Nunito","Quicksand",ui-rounded,system-ui,sans-serif}
```

## 7. Brutalism / neo-brutalism

Raw and loud. The neo variant uses bold borders, flat saturated colour and hard offset shadows for strong hierarchy.

- Traits: 2–4px black borders; hard shadow with no blur; radius 0–8px; yellow, pink or lime; grotesque or mono type; buttons move when pressed.
- Pitfalls: check colour-on-colour pairs, not only black-on-colour. Disable the movement under reduced motion. Keep the focus ring distinct from the black offset shadow, for example a blue outline with a 3px offset.
- Examples: Gumroad; neobrutalism component kits built on shadcn [U].

```css
.nb{background:#ffde59;color:#000;border:3px solid #000;border-radius:8px;box-shadow:6px 6px 0 #000;
 font:700 1rem/1.2 "Space Grotesk","Archivo",system-ui,sans-serif;transition:transform .1s,box-shadow .1s}
.nb:hover{transform:translate(-2px,-2px);box-shadow:8px 8px 0 #000}
.nb:active{transform:translate(6px,6px);box-shadow:0 0 0 #000}
.nb:focus-visible{outline:3px solid #2563eb;outline-offset:3px}
@media (prefers-reduced-motion:reduce){.nb,.nb:hover,.nb:active{transform:none;transition:none}}
```

## 8. Bento grid

Modular tiles of mixed sizes in a rounded grid. Common on feature pages.

- Traits: gap 12–20px; tile radius 16–28px; subtle border or tonal fill; one idea per tile; hover lift or glow.
- Pitfalls: DOM order must match reading order, so never reorder with `order`. Collapse to one column on mobile. Drop purely decorative tiles.
- Examples: Apple product pages, Linear, Vercel landing pages.

```css
.bento{display:grid;grid-template-columns:repeat(4,1fr);grid-auto-rows:minmax(160px,auto);gap:16px}
.bento>.tile{border-radius:24px;padding:24px;background:var(--surface);border:1px solid var(--line)}
.tile.wide{grid-column:span 2}.tile.tall{grid-row:span 2}
@media (max-width:700px){.bento{grid-template-columns:1fr}.tile.wide,.tile.tall{grid-column:auto;grid-row:auto}}
```

## 9. Linear / Vercel dark SaaS

Precise, quiet, dense, dark-first software UI.

- Verified from Linear's refresh (2026-03-12):
  - Colours are tokens defined by hue, chroma and lightness (LCH).
  - It moved from cool blue-grey to a warmer, less saturated grey.
  - The sidebar is dimmer than the main content.
  - "Structure should be felt, not seen": softer, rounded borders, fewer and smaller icons, compact tabs.
  - Custom themes are built from a base colour, an accent colour and a contrast level.
- Typical traits [U]:
  - Type: Inter or Geist, 13–14px base, slightly negative tracking.
  - Borders: 1px at 6–10% white. Radius 6–8px.
  - Colour: indigo or violet accent, static radial glow.
  - Depth and motion: no big shadows, motion 100–200ms.
- Pitfalls: muted text must stay 4.5:1 on the panel. Borders at 8% white fail 3:1 for inputs, so give form controls a stronger border. Keep glows static.
- Examples: Linear, Vercel, Raycast, Resend.

```css
:root{--bg:#0b0b0d;--panel:#111114;--raised:#16161a;--line:rgba(255,255,255,.08);--line-control:rgba(255,255,255,.35);--fg:#ededef;--muted:#8a8a93;--accent:#5e6ad2}
body{background:var(--bg);color:var(--fg);font:14px/1.5 Inter,"Geist",system-ui,sans-serif;letter-spacing:-.011em;-webkit-font-smoothing:antialiased}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:8px}
input,select,textarea{border:1px solid var(--line-control)}
.hero{position:relative}
.hero::before{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(60% 50% at 50% 0,rgba(94,106,210,.25),transparent)}
```

## 10. shadcn neutral

Neutral zinc greys, small radius, OKLCH tokens, Radix primitives plus Tailwind. It is the de-facto default look of React and AI-generated UI. Token values are verified from ui.shadcn.com/docs/theming (December 2026).

- Radius: `--radius:0.625rem`. Derived radii are sm 0.6×, md 0.8×, lg 1×, xl 1.4×, 2xl 1.8×, 3xl 2.2× and 4xl 2.6×.
- Light theme:

  | Token | Value |
  |---|---|
  | background | `oklch(1 0 0)` |
  | foreground | `oklch(.145 0 0)` |
  | primary | `oklch(.205 0 0)` |
  | secondary, muted, accent | `oklch(.97 0 0)` |
  | muted-foreground | `oklch(.556 0 0)` |
  | border, input | `oklch(.922 0 0)` |
  | ring | `oklch(.708 0 0)` |
  | destructive | `oklch(.577 .245 27.325)` |

- Dark theme (overrides the same variables under `.dark`):

  | Token | Value |
  |---|---|
  | background | `oklch(.145 0 0)` |
  | card, popover | `oklch(.205 0 0)` |
  | primary | `oklch(.922 0 0)` |
  | secondary, muted, accent | `oklch(.269 0 0)` |
  | muted-foreground | `oklch(.708 0 0)` |
  | border | `oklch(1 0 0 / 10%)` |
  | input | `oklch(1 0 0 / 15%)` |
  | destructive | `oklch(.704 .191 22.216)` |

- Pitfalls:
  - `oklch()` needs a hex fallback for old browsers.
  - The border and input tokens are too faint for form controls in both themes (under 3:1). Darken them for controls.
  - The docs set no font. Use Inter, Geist or a system stack.
  - The look is generic, so avoid it for brand-led sites.

```css
:root{--radius:.625rem;--background:oklch(1 0 0);--foreground:oklch(.145 0 0);--primary:oklch(.205 0 0);--primary-foreground:oklch(.985 0 0);--muted-foreground:oklch(.556 0 0);--border:oklch(.922 0 0)}
.dark{--background:oklch(.145 0 0);--foreground:oklch(.985 0 0);--primary:oklch(.922 0 0);--primary-foreground:oklch(.205 0 0);--border:oklch(1 0 0/10%)}
.btn{height:36px;padding:0 16px;border-radius:calc(var(--radius) * .8);background:var(--primary);color:var(--primary-foreground);font:500 14px/1 Inter,system-ui,sans-serif}
.card{border:1px solid var(--border);border-radius:calc(var(--radius) * 1.4);box-shadow:0 1px 2px rgb(0 0 0/.05)}
```

## 11. Skeuomorphism revival

Realistic materials and tactile controls that make actions obvious. 2026 variants include wood, manuscript, eco and techno.

- Traits: textures, gradients, inner and outer shadows, highlights.
- Pitfalls: build textures with CSS gradients, or optimised SVG or WebP, because images add weight. Shadow stacks add rendering cost. Labels must stay readable over texture.
- Examples: audio plugin UIs, hardware-inspired product sites.

```css
.knob{width:96px;aspect-ratio:1;border-radius:50%;background:radial-gradient(circle at 30% 25%,#f4f4f4,#a8a8a8 60%,#6d6d6d);
 box-shadow:0 6px 12px rgba(0,0,0,.45),inset 0 2px 2px rgba(255,255,255,.8),inset 0 -3px 6px rgba(0,0,0,.35)}
.panel-wood{background:linear-gradient(#8b5a2b,#6e4520);box-shadow:inset 0 0 20px rgba(0,0,0,.5)}
```

## 12. Retro / Y2K

Gloss, chrome, bubble shapes and optimistic tech nostalgia. Variants include pixel/8-bit and Windows-95 [U].

- Traits: glossy split gradients, chrome text, starbursts, neon or acid colours, pixel or mono fonts.
- Pitfalls:
  - Gradient text clipped with `background-clip:text` can fail contrast, and the text disappears where clipping is unsupported. Always set a solid `color` fallback.
  - Body text under 12px, or in a pixel font, hurts readability. Use pixel fonts for headings only.
  - Blinking or marquee effects violate WCAG 2.2.2 and reduced motion.

```css
.y2k{background:linear-gradient(#e8f4ff 0%,#9ecbff 50%,#5aa0ff 51%,#b7dcff 100%);color:#0b1f44;border:1px solid #2b5da8;border-radius:999px;box-shadow:inset 0 1px 0 #fff,0 2px 4px rgba(0,0,0,.3)}
.chrome-text{color:#333}
@supports (background-clip:text) or (-webkit-background-clip:text){
 .chrome-text{background:linear-gradient(#fff,#888 50%,#222 51%,#ddd);-webkit-background-clip:text;background-clip:text;color:transparent}}
@media (prefers-contrast:more){.chrome-text{background:none;color:#333}}
h1.pixel{font-family:"VT323","Press Start 2P","Courier New",monospace}
```

## 13. Dark mode as style

The dark theme is the primary identity, not an inverted light theme.

- Traits:
  - Colours: no pure `#000` background or pure `#fff` text (halation). Surfaces are `#0b0b0d`–`#1e1e1e`, text about `#e6e6e6`, and accents are desaturated.
  - Elevation comes from a lighter surface, not a shadow.
- Pitfalls:
  - Saturated accents vibrate on dark backgrounds.
  - Shadows are invisible, so separate with borders or tint.
  - Dim bright images.
  - Set `color-scheme` so native controls match.
  - Offer a user toggle.
- Examples: Linear, GitHub, Spotify.

```css
:root{color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--surface:#1e1e1e;--raised:#262626;--fg:#e6e6e6;--accent:#8ab4f8}}
img{filter:brightness(var(--img-dim,1))}
@media (prefers-color-scheme:dark){:root{--img-dim:.9}}
```

## 14. Other current trends

These appear in 2026 trend lists. Popularity evidence is qualitative only (vendor and agency blogs), and those sources disagree. Build them only on explicit request, from the closest recipe above:

- data-dense utilitarian (closest recipe: Linear / Vercel dark SaaS)
- hand-drawn, scrapbook and sticker (closest: neo-brutalism with irregular shapes)
- chrome and liquid metal (closest: Y2K)
- biophilic and organic (closest: minimal with natural palette and soft shapes)
- aurora and gradient mesh backgrounds (closest: dark SaaS glow) [U]
- spatial UI (closest: glass with depth layers)

## 15. Observability console (LLM-ops / tracing)

A calm, data-dense developer console for inspecting runs, traces, costs and evaluations. It is a layout pattern on top of the shadcn neutral tokens (section 10), not a brand: choose your own accent, logo and naming.

- Identity: the data is the decoration. A neutral surface, one muted accent, and monospace wherever the value is an id, a number or code.
- Traits:
  - Colours: neutral greys, light and dark both first-class. One accent is used only for the primary action, selection and links. Status colours (ok, warn, error, running) are always paired with text or a glyph.
  - Type: sans for UI at 13–14px base. Monospace (`ui-monospace, "JetBrains Mono", "Geist Mono", monospace`) for ids, latencies, token counts, costs, JSON and code. Use `font-variant-numeric: tabular-nums` on every number column.
  - Surfaces: 1px borders, not shadows. Radius 6–8px. Panels are separated by dividers. Density is compact: table rows 32–36px, padding 8–12px.
  - Motion: almost none, under 150ms, and only for disclosure and hover.
- Core patterns:
  - **App shell:** a narrow left sidebar (project switcher, sections), a top bar with breadcrumbs and a time-range picker, and the content area.
  - **List, then detail:** a dense table (sortable headers, column chooser, sticky header) opens a right-side detail panel or a full page. The list keeps its scroll and filters.
  - **Filter bar:** search plus filter chips (`field op value`, removable). The time range and environment are always visible.
  - **Trace view:** a segmented control for Tree / Timeline. The tree shows nested steps with type icon, name, duration and cost. The timeline is a waterfall of horizontal bars on a shared time axis. Selecting a step shows its input, output and metadata as pretty-printed JSON with a copy button.
  - **Metrics:** KPI tiles (total, delta), small time-series charts, and percentile summaries (p50/p90/p99). Cost and tokens are shown next to latency.
  - **Pills and badges:** small rounded labels for version, environment, tags and scores, using text plus a subtle tint.
  - **Bulk actions:** table checkboxes reveal an action bar.
  - **Empty states:** one sentence plus the next command or setup snippet in a code block.
- Best for: AI or LLM observability, logs, tracing, eval and prompt management, analytics and admin consoles.
- Avoid for: consumer apps and marketing-only pages.
- Pitfalls:
  - Low-contrast muted text on dense tables. Compute ratios and keep the muted colour at 4.5:1 or more.
  - Status shown by colour alone.
  - Huge JSON blowing up the layout: collapse it by default, and wrap or scroll inside its block.
  - A timeline that is unreadable at 360px: fall back to the tree list.
  - Horizontal page scroll from wide tables: scroll inside the table region only.
- Examples (category, not to copy): Langfuse, LangSmith, Helicone, Datadog APM trace views. [U]

```css
:root{--bg:#fafafa;--panel:#fff;--line:#e4e4e7;--fg:#18181b;--muted:#52525b;--accent:#2563eb;--r:8px;
 --mono:ui-monospace,"JetBrains Mono","Geist Mono",SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#09090b;--panel:#111113;--line:#27272a;--fg:#fafafa;--muted:#a1a1aa;--accent:#60a5fa}}
body{font:14px/1.5 Inter,"Geist",system-ui,sans-serif;background:var(--bg);color:var(--fg)}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--r)}
.num,.id,code{font-family:var(--mono);font-variant-numeric:tabular-nums}
table.dense td,table.dense th{padding:6px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
.pill{display:inline-flex;gap:4px;padding:1px 8px;border-radius:999px;border:1px solid var(--line);font-size:12px}
.waterfall .bar{height:8px;border-radius:2px;background:var(--accent);min-width:2px}
```
