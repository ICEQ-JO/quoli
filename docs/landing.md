# Landing page — Phase 1

Delivered in [#103](https://github.com/ICEQ-JO/quoli/issues/103), PR [#105](https://github.com/ICEQ-JO/quoli/pull/105).
Visual decisions are in [landing-design.md](landing-design.md); later entries there
supersede earlier ones.

## Direction

A dither-native page on the vendored dithercn engine (`web/src/landing/dither/`, MIT
notice beside it), adapted to plain Vite, React and CSS. It keeps Quoli's product
truth: local-first evidence, opt-in team summaries only, estimated costs, recorded,
derived and inferred distinctions, no invented testimonials or benchmarks, and
synthetic demonstrations only. It links to the source repository and asks for a
star (owner decision 2026-11-30).

## Run and entries

    QUOLI_HOME=/tmp/quoli-landing-preview pnpm landing

Open http://127.0.0.1:4420/landing/. Override QUOLI_PORT when needed.
The `/landing` address redirects to `/landing/`, preserving page query parameters.
The main app remains at / with its existing styles. The landing has its own
Vite HTML/React entry and never fetches captured evidence or installs hooks.

Mission, Roadmap and Privacy are actual information views at the same entry
with page=mission, page=roadmap or page=privacy in the query. Normal navigation,
reload and browser history work without changing the application router.
Build both entries with pnpm build. Production preview after building:

    NODE_ENV=production node --import tsx server/main.ts --landing

## Motion and evidence

`DitherShader` renders WebGL dither fields, pauses offscreen and in hidden tabs, and
holds a still frame under `prefers-reduced-motion: reduce`. At most eight canvases
hold a WebGL context at once. The hero replay can be paused and stepped through;
there is no page-wide pause control. Section reveals never hide content without
JavaScript or with reduced motion.

The only third-party request is the GitHub star count from `api.github.com`, made by
the visitor's browser and stated on the Privacy view. An unknown count shows no number.

## Journal

The public `/journal/` index and three complete articles extend the landing identity
with original pixel plates, readable article layouts and dated primary-source notes.
Header/footer links and a landing teaser connect them to the product. Journal HTML
is rendered at build time for direct links and no-JavaScript reading; the landing
client supplies the shared chrome and theme. See [journal.md](journal.md).

## What the page shows

1. Hero: a synthetic session replaying across a repository drawn as a city of files.
2. The trail from prompt to infrastructure.
3. Four lenses as chapters: Agents, Code, Git and Infra.
4. Estimated spend and session signals, labelled synthetic.
5. Team sharing and its evidence boundaries.
6. Open source: a mark that lights one square per GitHub star.
7. Setup, FAQ, doors to Research, Roadmap and Mission, and the updates signup.

Illustrations are not captured sessions, and no private evidence is read.

## Developers and engineering teams

The former academic collaboration pitch is replaced with product benefits: review
changes with context, track usage and estimated spend, and see team activity through
opt-in session summaries. The team action links to the existing `/app/` account page.
Prompts, source code, commands and tool output stay local; detailed hosted session
review remains future work. See [teams.md](teams.md) for the delivered summary model.

Quoli is open source under the MIT license (2026-11-14); the License page
(`?page=terms`) summarises it. An optional `VITE_PUBLIC_CONTACT_EMAIL`
adds a workflow contact in the team section and footer. The `#collaborate` anchor is
retained for existing links; visible navigation calls it "For teams".

## Link previews

`web/landing/index.html` carries Open Graph and Twitter tags with `web/public/landing/og.png`
(1200×630, the baby-blue hero and headline). Vite replaces `%SITE%` with
`VITE_PUBLIC_SITE_URL`, or on Vercel with `https://$VERCEL_PROJECT_PRODUCTION_URL` (the
production domain, including a custom one), so previews get an absolute image URL.

## Waitlist

Two handlers share one validator (`shared/waitlist.ts`). Both accept a JSON `email`, require a same-origin Origin and a JSON content type, cap requests at 2 KB, and normalise the address before storing it.

- **Local preview** (`pnpm landing`): `POST /api/waitlist` in `server/waitlist.ts` stores email and joined time in `QUOLI_HOME/waitlist.sqlite`. That file has owner-only permissions and is kept apart from agent evidence.
- **Vercel** (`api/waitlist.ts`, a Vercel Function): writes `HSETNX quoli:waitlist <email> <joined>` through the Upstash REST API. It uses `KV_REST_API_URL`/`KV_REST_API_TOKEN` from the Vercel Marketplace Upstash integration, or `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN`. Without them it answers 503 "isn't open yet". It never fakes success.

The form reports success only after the address is stored; otherwise it shows a retryable error.

## Deploying (Vercel)

- `vercel.json` builds with `pnpm build:site`, which packages the installer, builds the public pages, serves `dist/` and redirects `/` to `/landing/`. The local app and the evidence server are never deployed.
- No analytics are included, and no automatic email is sent.
- To use your own domain, add it under the Vercel project's **Settings → Domains**.

Optional settings (Vercel → Settings → Environment Variables, then redeploy):

| Variable | What it does |
| --- | --- |
| `VITE_PUBLIC_CONTACT_EMAIL` | The address behind "Get in touch" in the team section and the footer's Contact link. |
| `VITE_PUBLIC_SITE_URL` | The site's address for link previews. On Vercel the production domain is used automatically. |

The waitlist (now "Get updates") needs **Storage → Upstash for Redis** connected to the project, which provides `KV_REST_API_URL` and `KV_REST_API_TOKEN`. Signups are in the Redis hash `quoli:waitlist`. Preview the site locally with `QUOLI_HOME=/tmp/quoli-landing-preview QUOLI_PORT=4473 pnpm landing` and open http://127.0.0.1:4473/landing/.

Before sending launch updates, the operator still needs to:
- publish a contact address for removal requests (setting `VITE_PUBLIC_CONTACT_EMAIL` shows one in the developer/team section and footer);
- connect an email provider with an unsubscribe link in every message.



Never expose the private evidence server publicly.

## Validation of the baby-blue identity (#159)

Typecheck, production build, Biome and all 165 existing tests passed. Playwright
verified no horizontal overflow at 320, 390, 760, 1000 and 1440px in both themes,
keyboard tab navigation, reduced-motion evidence visibility, and axe-core reported
no WCAG A/AA violations in either theme at 1440px. Synthetic screenshots only; no
real emails submitted, private evidence read, deployment or real-screen-reader test.

Owner refinement in PR #160 restores left-side desktop tour tabs and left-aligned
product copy, and adds original optical-instrument and workbench scenes plus a
square workspace and rounded animated contour footer. The two new drawing tests bring the suite to 167 passing
tests. Browser checks confirm animation progresses, freezes on pause, and stays
static under reduced motion; both themes pass axe and 320–1440px overflow checks.

The latest owner correction restores the large mission link and rounded contour
footer, and replaces the 5:3 workbench drawing with a full 1:1 animated workspace.
The private repository is never exposed, even through a configured repository URL.
Browser assertions verify commercial developer/team copy and no public repository
links; summary-sharing claims are grounded in the current team implementation.

The square scene passes animation, pause and reduced-motion checks. Footer text
was checked against the brightest composited contour shade at WCAG AA contrast.
Both themes pass axe; tested widths from 320 to 1440px have no horizontal overflow.

Content-rebuild validation: 167 tests, typecheck, lint and build passed. Browser
checks covered both themes, no overflow at 320–1440px, axe zero A/AA violations,
keyboard tour and FAQ operation, screenshot loading, forced image-failure recovery
and reduced-motion evidence visibility. Synthetic screenshot capture must not change the user's installed agent integrations.

## November 13 artwork and layout revision

The hero has layered mountains, trees, two signal stations, moving clouds, a cable
packet, waterfall and river highlights. Four observatory rooms replace the optical
rail; the FAQ has its own animated archive console and field guide. All are original
canvas drawings, tested for finite coordinates, deterministic stills and time changes.
The team section now diagrams local evidence → opt-in summaries → team view and
labels the drawing as illustrative. Footer text/hover colors are explicitly light
in either theme, and its contour canvas has reduced opacity. Mobile hero art keeps
its full aspect ratio so the station is not cropped away.

## November 15 panoramic artwork — Phase 1 #14

The full-card hero uses one original 840×420 landscape rather than a separate
right-hand illustration. Faster cable packets, water highlights, birds and the
observatory conduit add energy; the readable recorder timing stays unchanged.
The light page uses softer paper and dark mode deeper midnight, with warmer cream
artwork highlights. A 320px header adjustment and wrapping installation command
keep the narrow layout usable.

Validation: 203 tests pass; typecheck, lint and production build pass (lint retains
an unrelated existing unused-import warning in MapLens.tsx). Chromium checks cover
320, 390, 760, 1000 and 1440px in both themes without page overflow, zero axe
WCAG A/AA violations at 1440px in both themes, moving canvas frames, reduced-motion
stills, CTA focus and keyboard-operated product tabs and FAQ. No deployment,
private evidence access, real-screen-reader or physical low-end-device test.

The owner's follow-up extends #14 to all landing artwork: night-workshop recorder,
working observatories, research plates, team machinery, FAQ archive and animated
survey contours behind the terminal, screenshots and footer. The same shared
research plates improve journal pages. CSS/SVG loops now stop offscreen and in
hidden tabs and honor reduced motion; recorder controls retain their session clock.
Terminal/screenshot arrivals and FAQ expansion are quicker, with 180ms arrow
feedback on primary actions.

Full-page validation: 205 tests pass, including deterministic finite-coordinate
checks for the workshop and contours; typecheck, lint and build pass with the same
pre-existing MapLens unused-import warning. Chromium verified every scene moves
and becomes still for reduced motion, recorder Pause/Play/Replay, offscreen CSS
pause, keyboard tabs/FAQ, journal motion and both-theme 320–1440px layouts. Axe
reports zero WCAG A/AA violations in either theme at 1440px. Desktop/mobile art
screenshots were inspected, and the recorder caption was separated from the bench
to preserve contrast. Physical low-end hardware and real screen readers remain
untested. No deployment or private evidence access.

## README animation

`docs/assets/replay-{light,dark}.gif` are one loop of the hero's synthetic replay,
recorded from the local preview at 8 frames a second with the page chrome hidden.
Re-record them when the hero changes.
