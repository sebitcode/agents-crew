---
name: ui-styles
description: Catalogue of popular visual UI styles (minimal, editorial, glassmorphism, Apple Liquid Glass, neumorphism, claymorphism, neo-brutalism, bento grid, Material 3, Fluent 2, Linear-style dark SaaS, shadcn neutral, skeuomorphism, retro/Y2K, dark mode) with CSS recipes, fit and accessibility pitfalls, plus design-system token conventions. Use when building or reviewing a UI that names a style, brand or design system, or when no style is set and one must be chosen.
---

# UI styles

Pick a style, then implement it with its recipe. Recipes are plain CSS starting points, not finished components.

## Pick a style

1. Brief names a style, product ("like Linear") or design system: use it. Read its section in [references/styles.md](references/styles.md) or [references/design-systems.md](references/design-systems.md).
2. Project already has a style (tokens, theme, component library): match it. Never mix in a new style unasked.
3. Nothing set: choose from the table by product type. Say which style you chose and why.
4. Combining styles: one base style, at most one accent style (e.g. minimal + bento, dark SaaS + glass nav). Accent style only on few elements.

| Style | Identity | Best for | Avoid for |
|---|---|---|---|
| Minimal / flat | Content first, whitespace, one accent | Docs, content, finance, portfolios | Playful brands |
| Swiss / editorial | Grid, huge type, rules not boxes | Media, agencies, brand sites | Dense dashboards |
| Glassmorphism | Frosted translucent panels on colour | Overlays, nav bars, media widgets | Forms, long text |
| Apple Liquid Glass | Clear refractive glass controls, springs | Floating toolbars, tab bars, app chrome | Content layers |
| Neumorphism | Extruded soft shadows, same-colour bg | Single-purpose controls (dials, players) | Forms, data apps |
| Claymorphism | Puffy pastel 3D, rounded type | Kids, education, onboarding | Enterprise |
| Neo-brutalism | Thick black borders, hard offset shadow | Creator tools, startups, Gen-Z brands | Banking, health |
| Bento grid | Mixed-size rounded tiles, one idea each | Feature overviews, dashboards | Long reading |
| Material 3 (Expressive) | Tonal colour, pill buttons, springs | Android, Google-like, form-heavy apps | Editorial brands |
| Fluent 2 | Calm, compact, acrylic/mica depth | Enterprise, productivity, Windows | Expressive consumer |
| Linear / Vercel dark SaaS | Quiet, dense, dark-first, soft glows | Dev tools, PM, analytics, AI products | Family brands |
| shadcn neutral | Zinc greys, small radius, OKLCH tokens | SaaS, admin, internal tools | Brand-led sites |
| Skeuomorphism revival | Real materials, tactile controls | Audio, games, hospitality, wellness | Data tools |
| Retro / Y2K | Gloss, chrome, neon, pixel fonts | Music, fashion, games, events | Serious products |
| Dark mode as style | Dark-first identity, elevation by tint | Dev tools, media, night use | Print-like reading (offer toggle) |
| Observability console | Dense neutral console, monospace data, trace tree + timeline | LLM-ops, tracing, logs, analytics, admin | Consumer, marketing |

## Rules for every style

- Contrast: text 4.5:1 (3:1 large), control boundaries and focus ring 3:1 (WCAG 1.4.11). **Compute** ratios from the final colours; never claim AA from intent. Translucent surfaces: check against worst-case backdrop.
- Visible `:focus-visible` ring, 2px or more, distinct from the style's shadows.
- Targets 24px minimum (WCAG 2.2), 44px preferred for touch.
- Honour `prefers-reduced-motion`, `prefers-color-scheme`, `prefers-contrast: more`, `prefers-reduced-transparency: reduce`. Every translucent or blurred surface gets a solid fallback, also under `@supports not (backdrop-filter: blur(1px))`.
- Put every style value in CSS custom properties (colour, radius, shadow, spacing, font). Recipes show raw values only for brevity.
- Free or system fonts only unless brief allows a web font. Always give a fallback stack.
- Values marked [U] in references are common practice, not verified against an official spec. Official design system asked by name: check its current docs when you can.
