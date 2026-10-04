---
format: 1080x1920
duration: 30s
message: "Bir toxunuş — və növbə təsdiqləndi. Zəng yox, 'sonra zəng edin' yox."
arc: BAB — before (busy tone, WhatsApp limbo) → bridge (the app slides in under it) → after (one tap, one chime) → CTA
audience: Bakı sakinləri — bərbərə, manikürə, saça yazılan müştərilər
mode: collaborative
captions: skipped (no narration — all text is on-screen)
music: "upbeat pop corporate background, bright plucks and claps, positive mobile app commercial, full song"
---

## Frame 1 — Məşğuldur

- type: hook
- blueprint: kinetic-type-beats
- duration: 3s
- poster: 2.6s
- transition_in: cut
- src: compositions/frames/01-busy.html
- status: animated
- sfx: busy signal tone
- scene: Black screen, busy tone; one cold word lands — «Məşğuldur.»
- asset_candidates: none (type only)

0–2s pure black under the busy tone (tuut… tuut…), a thin cold-grey pulse line beating with each tone.
~2s the word «Məşğuldur.» (Busy.) lands in cold grey Manrope 800 — the viewer's own pain, no product yet.

**Shot sequence**

Scene 1 (0.0–2.0s): pure black full-bleed clip; four thin cold-grey bars (#323A4B, 0.5cqw tall) across the upper third at y≈480 light to #9AA3B5 one by one, each exactly while its busy tone sounds (tones at t=0.15, 0.85, 1.55, 2.25, 0.35s each — 425 Hz, 0.35 on / 0.35 off). Faint caption «tuut… tuut…» in #4A5265 at y≈1130 fades in at 0.3s.
Scene 2 (2.0–3.0s): «Məşğuldur.» (Manrope 800, 162px, #9AA3B5, left 76px, y≈900) slams in — fromTo scale 1.08→1, blur 8px→0, opacity 0→1 over 0.28s; the bars freeze dim. Hold.

## Frame 2 — Zəng, zəng, zəng

- type: pain_point
- blueprint: kinetic-type-beats
- duration: 4s
- poster: 3.2s
- transition_in: cut
- src: compositions/frames/02-calls.html
- status: animated
- sfx: phone vibration, busy signal tone
- scene: Cold call screen «Salon · zəng edilir…» — the attempt counter swaps 1 → 2 → 3, ends on «Yenə məşğuldur»
- asset_candidates: none (rebuilt phone call UI in cold palette)

Desaturated iOS-style outgoing-call screen on the cold dark ground: «Salon · zəng edilir…».
Kinetic swap under it: «1-ci cəhd» → «2-ci cəhd» → «3-cü cəhd», each with a vibration buzz.
Lands on «Yenə məşğuldur.» (Busy again.)

**Shot sequence**

Scene 1 (0.0–1.2s): cold ground #1A1F2B; outgoing-call stack centered at y≈240–640 — avatar circle (280px, #252B39, letter «S»), «Salon» (Manrope 800, 76px, #C3CAD7), «zəng edilir…» (44px, #9AA3B5) — rises 40px + fades in; avatar has a slow breathing ring (scale 1→1.12, opacity .5→0, one cycle per 0.8s, authored as discrete tweens, no repeat).
Scene 2 (1.2–3.0s): counter line at y≈1060, Manrope 800 120px #C3CAD7: «1-ci cəhd» → «2-ci cəhd» (1.8s) → «3-cü cəhd» (2.4s), each swap a hard in-place token swap with a 10px horizontal shake (vibration) on the whole call stack (x: ±10 → 0 over 0.25s).
Scene 3 (3.0–4.0s): «Yenə məşğuldur.» (Manrope 800, 88px, #9AA3B5, y≈1380) rises in; red end-call disc (176px, #6B2E35) at y≈1690 is NOT used — keep everything above 1600: place the disc at y≈1470 centered under the line instead. Hold.

## Frame 3 — «Ustadan soruşub yazaram»

- type: pain_point
- blueprint: typewriter-reveal
- duration: 5s
- poster: 4.2s
- transition_in: crossfade
- src: compositions/frames/03-chat.html
- status: animated
- sfx: message sent pop, typing
- scene: WhatsApp-style chat in cold tones: «Şənbə 15:00 boşdur?» → «Ustadan soruşub yazaram» → «yazır…» freezes, timestamp jumps 14:02 → 17:40
- asset_candidates: none (rebuilt chat UI in cold palette)

Client bubble: «Salam! Şənbə 15:00 boşdur?» (14:02). Salon reply types live: «Ustadan soruşub yazaram» (I'll ask the master and write back).
Then «yazır…» blinks and stalls; the clock in the header jumps 14:02 → 17:40. Headline under the chat: «Və gözləyirsən.» (And you wait.)

**Shot sequence**

Scene 1 (0.0–1.0s): chat header bar (#141822, 260px tall) with avatar, «Salon», status «onlayn», clock «14:02» right; client bubble «Salam! Şənbə 15:00 boşdur?» (green-grey #2F4A3A, right-aligned, y≈370) pops in (scale .9→1, opacity, 0.3s) with timestamp 14:02.
Scene 2 (1.0–2.6s): salon reply bubble (#252B39, left) types live character by character: «Ustadan soruşub yazaram» (typewriter, ~16 chars/s), timestamp 14:09 appears after.
Scene 3 (2.6–5.0s): third bubble «• • •» (typing dots, dots step opacity in sequence, discrete tweens) and header status switches to «yazır…»; at 3.2s the header clock flips 14:02 → 15:30 → 17:40 (hard swaps, 0.35s apart) while the dots keep stepping; «Və gözləyirsən.» (Manrope 800, 108px, #C3CAD7, y≈1380) rises in at 3.8s. No exit.

## Frame 4 — Və ya…

- type: product_intro
- blueprint: comparison-split
- duration: 4s
- poster: 3.4s
- transition_in: cut
- src: compositions/frames/04-split.html
- status: animated
- sfx: soft whoosh
- scene: Frame splits top/bottom — the stalled cold chat shrinks to the top half, the real KINGSTON salon screen rises into the bottom half
- asset_candidates: capture/app/02-salon.png, capture/app/01-home.png

Top half keeps the frozen «yazır…» chat, desaturated. A thin divider with the pill «və ya» (or).
Bottom half: clean white app surface, salon card with the Atelier Nizami photo, name, ★, «Bərbərxana» chip — the colour arrives with the product. Music enters here.

**Shot sequence**

Scene 1 (0.0–0.8s): starts as the frozen chat (same layout as frame 03 at its end, desaturated, opacity .55) full-frame on #1A1F2B; the whole chat block scales to .86 and moves up so it occupies only the top 900px.
Scene 2 (0.8–2.4s): white app panel slides up from y=1920 to y=960 (power3.out, 0.9s) containing capture/app/02-salon.png at full 1080 width, top-cropped (KINGSTON photo + name visible); pill «və ya» (white, #3D4EDB text, 48px) pops on the seam at y≈930 at 1.2s (scale .6→1, back.out).
Scene 3 (2.4–4.0s): slow push on the app panel (scale 1→1.03), the image inside drifts up 60px revealing the services list; cold half dims further to .4. Music enters at frame start (orchestrator).

## Frame 5 — Bir toxunuş

- type: feature_showcase
- blueprint: cursor-ui-demo
- duration: 6s
- poster: 5.2s
- transition_in: cut
- src: compositions/frames/05-demo.html
- status: animated
- sfx: soft tap, soft tap, soft tap
- scene: Real app screens inside a phone frame on the light surface, ~1.4s each: «Xidmət seçin» → «Usta seçin» → «Tarix seçin» → «Vaxt seçin» 15:00 → tap «Yazılışı təsdiqlə»
- asset_candidates: capture/app/03-service.png, capture/app/04-master.png, capture/app/05-date.png, capture/app/06-time.png

The four real wizard screens slide left one after another (the app's own step bar fills 1/4 → 4/4); a tap ripple lands on each selection (Kişi saç kəsimi → Rəşad → Ş 10 → 15:00), last tap presses «Yazılışı təsdiqlə».
Caption pill above the phone: «4 addım. Zəngsiz.» (4 steps. No calls.)

**Shot sequence**

Ground: #F4F5F9 full-bleed clip. Phone frame (width 690px, aspect 390/844, #0B1120 bezel 20px, inner radius 80px) centered, top at y≈280, bottom ≈ 1590 — keep under 1600. Caption pill «4 addım. Zəngsiz.» (white, Manrope 800 64px, ink) at y≈100–200 fades/rises in at 0.3s.
Scene 1 (0.0–1.4s): screen shows capture/app/03-service.png; tap ripple (white ring, 90px→180px, opacity .9→0, 0.45s) on the «Kişi saç kəsimi» row at 0.7s.
Scene 2 (1.4–2.8s): screen content slides left (x: 0 → -100%, 0.35s power2.inOut) revealing 04-master.png entering from the right; ripple on Rəşad row at 2.1s.
Scene 3 (2.8–4.2s): slide to 05-date.png; ripple on the «10» tile at 3.5s.
Scene 4 (4.2–6.0s): slide to 06-time.png; ripple on 15:00 at 4.8s, then ripple on the «Yazılışı təsdiqlə» button at 5.4s with the button area pressed (an overlay rect scale .97 + darker indigo flash, 0.15s). Phone has a tiny continuous drift (y -12px across the frame).

## Frame 6 — Yazılış təsdiqləndi

- type: benefit_highlight
- blueprint: kinetic-type-beats
- duration: 4s
- poster: 3.4s
- transition_in: cut
- src: compositions/frames/06-confirmed.html
- status: animated
- sfx: notification chime
- scene: A beat of silence; the push banner drops — «BakuSpot · Yazılış təsdiqləndi · Kişi saç kəsimi — Şənbə, 15:00»; under it «Zəng yox. Gözləmək yox.»
- asset_candidates: capture/app/06-time.png

0.5s near-silence; the 06-time screen behind dims and blurs. Push banner (the app's real push copy) drops from the top with the single soft chime — the resolution of every busy tone before it.
Then two short lines settle: «Zəng yox.» / «Gözləmək yox.» (No calls. No waiting.)

**Shot sequence**

Ground: #F4F5F9 clip with capture/app/06-time.png (phone-width 1080, top) blurred 14px at opacity .35.
Scene 1 (0.0–0.5s): stillness — nothing moves (the silence beat).
Scene 2 (0.5–1.6s): iOS-style push banner (white .97, radius 54px, shadow 0 22px 64px rgba(11,17,32,.14), left/right 54px, top 110px): app icon (indigo 120px square, white check), «BAKUSPOT · indi» (32px, #8A93A6), «Yazılış təsdiqləndi» (Manrope 800, 48px), «Kişi saç kəsimi — Şənbə, 15:00» (40px, #3B4357) — drops from y=-300 with back.out(1.4) 0.55s at t=0.5 (chime lands here).
Scene 3 (1.6–4.0s): «Zəng yox.» (Manrope 800, 140px, ink, left 76, y≈980) rises in at 1.7s; «Gözləmək yox.» (140px, #3D4EDB, y≈1170) rises in at 2.3s; banner settles with a 1.5% scale breathe. Hold.

## Frame 7 — BakuSpot

- type: cta
- blueprint: logo-assemble-lockup
- duration: 4s
- poster: 3.4s
- transition_in: crossfade
- src: compositions/frames/07-outro.html
- status: animated
- sfx: none
- scene: Indigo field, BakuSpot wordmark assembles; tagline «Bakının salonları — bir toxunuşda»; CTA pill «Tətbiqi yüklə»
- asset_candidates: capture/assets/Manrope_800ExtraBold.ttf

Full indigo #3D4EDB ground, white BakuSpot wordmark (Manrope 800) with a small calendar-check mark.
Tagline: «Bakının salonları — bir toxunuşda» (Baku's salons — in one tap). CTA pill: «Tətbiqi yüklə» (Download the app).

**Shot sequence**

Ground: #3D4EDB full-bleed clip.
Scene 1 (0.0–1.2s): white rounded-square mark (216px, radius 54px) with indigo check draws in — square scales 0→1 (back.out), check stroke draws (stroke-dashoffset) 0.3–0.9s; at y≈620.
Scene 2 (1.2–2.4s): wordmark «BakuSpot» (Manrope 800, 162px, white, letter-spacing -6px) assembles letter by letter from y+40/opacity 0 (stagger 0.04s) at y≈900; tagline «Bakının salonları — bir toxunuşda» (Manrope 600, 52px, white .85) fades up at 1.9s at y≈1080.
Scene 3 (2.4–4.0s): CTA pill «Tətbiqi yüklə» (white bg, indigo Manrope 800 54px, padding 36/96) pops at y≈1420 at 2.5s (scale .8→1, back.out); final frame — gentle settle, poster at 3.4s.

## Video direction

- Canvas 1080×1920, 30fps. Two registers: Act I (frames 01–03) cold — black / #1A1F2B, #9AA3B5 type, no colour, no music, only busy tones and vibration; Act II (04–07) the app — white / #F4F5F9 / indigo #3D4EDB, music bed.
- Type: Manrope 500–800 everywhere (capital Ə falls back to Inter Bold). Headlines left-aligned at x=76, 88–162px, tracking -0.04em.
- Real app screens (capture/app/*.png, 1080×2337) are shown as-is — never redrawn. Only the push banner (OS UI) and the outro are built.
- Motion: entrances fromTo, power3.out / back.out for pops; hard in-place swaps for counters and clocks (the "cut" feel of the old way); smooth slides for the app (the new way feels fluid).
- Keep every element above y=1600.
