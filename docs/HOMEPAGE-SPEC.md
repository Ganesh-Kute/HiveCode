# Hivecode homepage: "the dots tell the story" (spec, 11 Dec 2026)

Replaces `public/index.html` on hivecode.getgrm.tech. Tested by `npm run test:site`
(`tests/site-home-test.mjs`), one check per failure mode below, in a real headless Chrome.

## What it is

The first six screens are chapters. The page's dot grid (the live site's field, same springs,
hover lines and click ripples) changes shape as you scroll: the grid, then three agent swarms,
then a collision inside one file, then a room that one agent holds, then a hand-over, then a
check mark. After the chapters the dots go back to the grid, and the rest of the page keeps everything the
live page has: the eight primitives, works-with, the recorded run and its videos, the mechanism,
GitHub and Slack, install, and the feedback form. Same ids, same links, same numbers.

## 1. Who uses it, and when

A stranger who has never talked to us: a founder or developer clicking the link from a Discord
message, a YC reader, or someone sent to `/#feedback` or `/#install`. They are on their own
machine: a Mac with Safari, Windows with Chrome or Edge, Linux with Firefox, an iPhone or an
Android phone. Some use a slow laptop driving a 4K monitor, some have reduced motion turned on,
some block scripts, and some sit on a bad connection.

## 2. Every way it goes wrong, 3. what they see, and the guard

| # | Case | What they would see | Guard | Test |
|---|---|---|---|---|
| F1 | Scripts blocked, or the script throws | Blank chapters, because text hidden for the fade-in never appears ("loads fine", shows nothing) | Text is hidden only after the script has set up the reveal; with no JS, or a crash before that, all text shows | JS disabled: every chapter heading has opacity 1 |
| F2 | No IntersectionObserver (old browser) | Same blank chapters | Without it, everything is revealed at once | stub IO away: headings visible |
| F3 | Weak laptop on a big monitor | Stutter while scrolling | At most about 1,200 dots on any screen; the cost of one frame is measured | 4K: frame cost < 4 ms on this PC; dots <= 1,400 |
| F4 | Page left open, nothing happening | Fan spins, battery drains (the prototype's chapter 2 never stopped) | Loop sleeps 2.5 s after the last scroll or pointer move, in every chapter | no input for 4 s: no animation frames run |
| F5 | Phone: finger lifts after a touch | Glow ring stuck on screen, loop never sleeps | Touch end/cancel clears the pointer | touch down/move/up, then 4 s: no frames, no ring |
| F6 | iPhone address bar shows/hides while scrolling (fires `resize`) | Dots jump back to the grid mid-scroll and rebuild every few frames | A height-only change under 160 px does not rebuild the field | height-only resize keeps dot positions |
| F7 | Reduced motion turned on | Motion they asked not to see | No animation loop; each chapter's shape is drawn still; no text fades | reduced motion: zero animation frames while scrolling, the shape matches the chapter |
| F8 | Hidden tab | Battery use in a background tab | Loop stops on `visibilitychange` (as on the live page) | code review (unchanged behaviour) |
| F9 | Opened at `/#feedback`, `/#install`, or reloaded halfway down | Dots animate from the wrong chapter, or the link lands nowhere | The shape is set from the scroll position on load; every old id still exists | all of primitives, works, proof, how, integrations, install, feedback exist; `/#feedback` lands in view |
| F10 | Copy button where the clipboard is refused (http, permissions, old Safari) | "copied" when nothing was copied: wrong but green | Says "copied" only when the copy really succeeded; otherwise selects the command and says how to copy it | clipboard rejects: label is not "copied", command is selected |
| F11 | Phone, small tablet, landscape phone | Text off the side, or chapters overlapping | Single column; shape under the text; chapters grow with their text | 375, 768, 740x360, 1440: no horizontal scroll, no chapter text overlaps the next |
| F12 | Fonts or a third party is down, or the visitor cares who sees their IP | Missing text while fonts load; their IP sent to Google on a page that says "no tracking" | System fonts only; nothing loads from another origin | every request the page makes is same-origin |
| F13 | Feedback form: the server fails, times out, or is clicked twice | "Sent" when nothing arrived, or their text lost | The form and its script are kept exactly; "Sent" only on `ok:true`; text kept on failure | server 500: says "Not sent", text kept; ok: "Sent.", box cleared |
| F14 | Version or tool count goes stale | A stranger reads an old version as an abandoned project | The existing tests still pin `0.14.16 on npm` and "32 tools over MCP" (twice) | `tests/version-truth-test.mjs` G1, G2 |
| F15 | Install command loses `@latest`, or a GitHub flag is made up | A returning user runs a months-old cached client; or the command errors | Commands copied verbatim from the live page | `readme-promises` H1-H4, `site-cli-usage` P0-P8, `check-site-release` |
| F16 | A cached old page with new assets, or the reverse | Broken page after a deploy | Still one self-contained HTML file; no new asset files | n/a by construction |
| F17 | Screen reader or keyboard only | Story told only in pictures; nowhere to tab | The canvas is decoration (`aria-hidden`); every chapter is real text; the chapter dots are labelled links | headings in order, rail links labelled |
| F18 | Claim the product doesn't make | A stranger catches an overstatement | Chapter copy uses only what the live page already says; approval gates are described as opt-in ("can wait for a yes") | review against the live copy |

## 4. What it costs them, and how they find out and recover

The page is static. The worst cases are a blank page (F1/F2), a hot laptop (F3/F4/F5), or a
wrong "copied" (F10), and each would cost us the visitor's first impression with no error
anywhere for us to see. That is why each one has a test, not a promise. The feedback form is the only
thing that sends data, and it already says "Not sent" and keeps the text when the send fails.

## 5. What changes when real users arrive

- **A hundred at once:** static files from Vercel's CDN; the only server call is `/api/feedback`,
  which is unchanged.
- **Support questions we expect:** "the page is blank" (F1), "my fan spins on your site" (F4), and
  "copy didn't work" (F10). Each is guarded and tested.
- **Privacy:** no third-party requests (F12), no cookies, nothing new collected.
- **Money:** none; no new API calls.
- **What we can't see:** their frame rate. So the frame cost is measured here at 1440, 1920@2x,
  2560 and 4K, and the dot count is capped rather than trusted.
