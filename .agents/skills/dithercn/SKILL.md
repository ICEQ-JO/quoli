---
name: dithercn
description: Build any dithered visual with the dithercn engine (dither-core, vendored in web/src/landing/dither) in a React app. Use when the user wants a dither, a dithered or Bayer or halftone or pixel texture, or a dithered background, hero, chart, meter, card, loader, text or image for a landing page or dashboard.
---

# dithercn

dithercn is a dither engine. In this repo, `dither-core` is vendored at `web/src/landing/dither` (adapted for plain Vite/React/CSS, no Tailwind/shadcn). It turns a tone you compute into ordered dither dots, in theme colours, with motion, resizing and reduced motion handled.

## Use in this repo

- Import from `web/src/landing/dither/index.ts` (or relative path).
- CSS tokens `--dither-ink`, `--dither-paper`, `--dither-cell`, `--dither-color-*` are defined in `web/src/landing/landing.css`.
- The shader canvas uses plain CSS classes (`.dither-shader`, `.dither-shader__canvas`, `.dither-shader__fallback`).

## Build a dither

1. Write a GLSL `field` returning tone in [0,1] (0 paper, 1 ink). Use `DitherShader`.
2. For static SVG fills use `FillPattern`/`DitherPattern`; for DOM fills use `fillStyle`/`ditherMaskStyle`.
3. For per-cell colour, add `colorField`.
4. Colour with palette names or CSS vars so light/dark follows theme.
5. Check in browser at desktop/phone widths, light/dark, and reduced motion.

## Rules

- Field returns continuous [0,1]. Smooth math; engine quantises.
- `uv` is 0..1, y up. Multiply x by `res.x/res.y` for square distances.
- Text needs clear ground: fade tone under text.
- Motion is slow; pick `stillTime` for a good reduced-motion frame.

Docs: https://dithercn.dev/docs and https://dithercn.dev/llms.txt
