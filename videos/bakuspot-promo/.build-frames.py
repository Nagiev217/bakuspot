import os
os.makedirs('compositions/frames', exist_ok=True)

GSAP = '<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>'
FONTS = """@font-face { font-family: Manrope; font-weight: 500; src: url(assets/fonts/Manrope_500Medium.ttf); }
@font-face { font-family: Manrope; font-weight: 600; src: url(assets/fonts/Manrope_600SemiBold.ttf); }
@font-face { font-family: Manrope; font-weight: 700; src: url(assets/fonts/Manrope_700Bold.ttf); }
@font-face { font-family: Manrope; font-weight: 800; src: url(assets/fonts/Manrope_800ExtraBold.ttf); }
@font-face { font-family: IFB; font-weight: 800; src: url(assets/fonts/Inter_700Bold.ttf); }
#root { position: absolute; inset: 0; width: 1080px; height: 1920px; overflow: hidden; font-family: Manrope, IFB, sans-serif; -webkit-font-smoothing: antialiased; }
#root * { box-sizing: border-box; margin: 0; padding: 0; }"""


def frame(fid, dur, css, html, js):
    p = 'f' + fid  # id prefix (CSS ids can't start with a digit)
    out = f"""<template>
  {GSAP}
  <style>
{FONTS}
{css.replace('$', p)}
  </style>
  <div id="root" data-composition-id="{fid}" data-width="1080" data-height="1920" data-duration="{dur}">
{html.replace('$', p)}
  </div>
  <script>
    (function () {{
      const P = "#{p}-";
      const tl = gsap.timeline({{ paused: true }});
{js}
      window.__timelines["{fid}"] = tl;
    }})();
  </script>
</template>
"""
    open(f'compositions/frames/{fid}.html', 'w', encoding='utf8').write(out)


# ── 01 busy ────────────────────────────────────────────────────────────────
frame('01-busy', 3, """
#$-bg { position: absolute; inset: 0; background: #000; }
#$-bars { position: absolute; left: 76px; right: 76px; top: 476px; display: flex; gap: 20px; }
.$-bar { flex: 1; height: 6px; border-radius: 6px; background: #323A4B; }
#$-tuut { position: absolute; left: 76px; top: 1128px; font-weight: 600; font-size: 38px; color: #5B6478; letter-spacing: 0.02em; }
#$-word { position: absolute; left: 70px; top: 900px; font-weight: 800; font-size: 150px; line-height: 1; letter-spacing: -0.045em; color: #9AA3B5; }
""", """
    <div id="$-bg" class="clip" data-start="0" data-duration="3" data-track-index="0"></div>
    <div id="$-bars"><div class="$-bar" id="$-b0"></div><div class="$-bar" id="$-b1"></div><div class="$-bar" id="$-b2"></div><div class="$-bar" id="$-b3"></div></div>
    <div id="$-tuut">tuut… tuut… tuut…</div>
    <div id="$-word">Məşğuldur.</div>
""", """
      [0.15, 0.85, 1.55, 2.25].forEach(function (t, i) {
        tl.fromTo(P + "b" + i, { backgroundColor: "#323A4B" }, { backgroundColor: "#9AA3B5", duration: 0.04, ease: "none" }, t);
        tl.to(P + "b" + i, { backgroundColor: "#323A4B", duration: 0.12, ease: "power1.out" }, t + 0.35);
      });
      tl.fromTo(P + "tuut", { opacity: 0 }, { opacity: 1, duration: 0.5, ease: "power1.out" }, 0.3);
      tl.fromTo(P + "word", { opacity: 0, scale: 1.08, filter: "blur(8px)" }, { opacity: 1, scale: 1, filter: "blur(0px)", duration: 0.28, ease: "power3.out", transformOrigin: "0% 50%" }, 2.0);
      tl.to(P + "tuut", { opacity: 0.35, duration: 0.3 }, 2.0);
""")

# ── 02 calls ───────────────────────────────────────────────────────────────
frame('02-calls', 4, """
#$-bg { position: absolute; inset: 0; background: #1A1F2B; }
#$-call { position: absolute; left: 0; right: 0; top: 210px; text-align: center; }
#$-av { position: relative; width: 280px; height: 280px; margin: 0 auto; }
#$-avc { position: absolute; inset: 0; border-radius: 50%; background: #252B39; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 104px; color: #5F687C; }
#$-ring { position: absolute; inset: 0; border-radius: 50%; border: 4px solid #4A5265; }
#$-name { margin-top: 56px; font-weight: 800; font-size: 76px; color: #C3CAD7; letter-spacing: -0.02em; }
#$-status { margin-top: 12px; font-weight: 600; font-size: 44px; color: #9AA3B5; }
#$-count { position: absolute; left: 76px; top: 960px; height: 140px; width: 930px; }
.$-c { position: absolute; left: 0; top: 0; font-weight: 800; font-size: 120px; line-height: 1.1; letter-spacing: -0.04em; color: #C3CAD7; opacity: 0; }
#$-again { position: absolute; left: 76px; top: 1190px; font-weight: 800; font-size: 88px; letter-spacing: -0.035em; color: #9AA3B5; }
#$-end { position: absolute; left: 452px; top: 1390px; width: 176px; height: 176px; border-radius: 50%; background: #6B2E35; display: flex; align-items: center; justify-content: center; }
""", """
    <div id="$-bg" class="clip" data-start="0" data-duration="4" data-track-index="0"></div>
    <div id="$-call">
      <div id="$-av"><div id="$-ring"></div><div id="$-avc">S</div></div>
      <div id="$-name">Salon</div>
      <div id="$-status">zəng edilir…</div>
    </div>
    <div id="$-count"><div class="$-c" id="$-c1">1-ci cəhd</div><div class="$-c" id="$-c2">2-ci cəhd</div><div class="$-c" id="$-c3">3-cü cəhd</div></div>
    <div id="$-again">Yenə məşğuldur.</div>
    <div id="$-end"><svg width="84" height="84" viewBox="0 0 24 24" fill="none" stroke="#E7B3B9" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91"/><line x1="22" y1="2" x2="2" y2="22"/></svg></div>
""", """
      tl.fromTo(P + "call", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 0);
      [0.3, 1.1, 1.9, 2.7].forEach(function (t) {
        tl.fromTo(P + "ring", { scale: 1, opacity: 0.6 }, { scale: 1.16, opacity: 0, duration: 0.75, ease: "power1.out" }, t);
      });
      [[1.2, "c1"], [1.8, "c2"], [2.4, "c3"]].forEach(function (s, i, a) {
        tl.set(P + s[1], { opacity: 1 }, s[0]);
        if (i > 0) tl.set(P + a[i - 1][1], { opacity: 0 }, s[0]);
        tl.fromTo(P + "call", { x: -12 }, { x: 0, duration: 0.26, ease: "elastic.out(1.2, 0.25)", immediateRender: false }, s[0]);
        tl.fromTo(P + s[1], { y: 18 }, { y: 0, duration: 0.18, ease: "power2.out" }, s[0]);
      });
      tl.fromTo(P + "again", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.45, ease: "power3.out" }, 3.0);
      tl.fromTo(P + "end", { opacity: 0, scale: 0.7 }, { opacity: 1, scale: 1, duration: 0.4, ease: "back.out(1.6)" }, 3.15);
      tl.to(P + "status", { opacity: 0.5, duration: 0.3 }, 3.0);
""")

# ── chat block shared by 03 and 04 ─────────────────────────────────────────
CHAT_CSS = """
#$-chat { position: absolute; left: 0; right: 0; top: 0; height: 1100px; transform-origin: 50% 0%; }
#$-head { position: absolute; left: 0; right: 0; top: 0; height: 260px; background: #141822; }
#$-hav { position: absolute; left: 76px; top: 150px; width: 84px; height: 84px; border-radius: 50%; background: #252B39; }
#$-hname { position: absolute; left: 186px; top: 150px; font-weight: 800; font-size: 44px; color: #C3CAD7; }
#$-hstat { position: absolute; left: 186px; top: 204px; font-weight: 600; font-size: 30px; color: #9AA3B5; }
#$-hstat2 { position: absolute; left: 186px; top: 204px; font-weight: 600; font-size: 30px; color: #9AA3B5; }
#$-clock { position: absolute; right: 76px; top: 160px; width: 200px; height: 64px; }
.$-tm { position: absolute; right: 0; top: 0; font-weight: 800; font-size: 54px; color: #C3CAD7; }
.$-bub { position: absolute; padding: 32px 42px; border-radius: 42px; font-weight: 600; font-size: 46px; line-height: 1.3; }
.$-ts { display: block; text-align: right; font-size: 30px; opacity: 0.6; margin-top: 10px; }
#$-me { right: 76px; top: 360px; background: #2F4A3A; color: #C9D6CC; border-bottom-right-radius: 10px; }
#$-them { left: 76px; top: 580px; background: #252B39; color: #9AA3B5; border-bottom-left-radius: 10px; min-width: 620px; }
#$-dots { left: 76px; top: 800px; background: #252B39; border-bottom-left-radius: 10px; display: flex; gap: 18px; padding: 40px 46px; }
.$-dot { width: 20px; height: 20px; border-radius: 50%; background: #9AA3B5; opacity: 0.35; }
#$-wait { position: absolute; left: 76px; top: 1360px; font-weight: 800; font-size: 108px; letter-spacing: -0.04em; color: #C3CAD7; }
"""
CHAT_HTML = """
    <div id="$-chat">
      <div id="$-head">
        <div id="$-hav"></div><div id="$-hname">Salon</div>
        <div id="$-hstat">onlayn</div><div id="$-hstat2">yazır…</div>
        <div id="$-clock"><div class="$-tm" id="$-t1">14:02</div><div class="$-tm" id="$-t2">15:30</div><div class="$-tm" id="$-t3">17:40</div></div>
      </div>
      <div class="$-bub" id="$-me">Salam! Şənbə 15:00 boşdur?<span class="$-ts">14:02</span></div>
      <div class="$-bub" id="$-them"><span id="$-typed">REPLY</span><span class="$-ts" id="$-ts2">14:09</span></div>
      <div class="$-bub" id="$-dots"><div class="$-dot" id="$-d0"></div><div class="$-dot" id="$-d1"></div><div class="$-dot" id="$-d2"></div></div>
    </div>
    <div id="$-wait">Və gözləyirsən.</div>
"""
REPLY = "Ustadan soruşub yazaram"
reply_spans = ''.join(f'<span class="$-ch">{c}</span>' for c in REPLY)

frame('03-chat', 5, """
#$-bg { position: absolute; inset: 0; background: #1A1F2B; }
#$-since { position: absolute; left: 76px; top: 1520px; font-weight: 600; font-size: 38px; color: #9AA3B5; opacity: 0.7; }
""" + CHAT_CSS, """
    <div id="$-bg" class="clip" data-start="0" data-duration="5" data-track-index="0"></div>
""" + CHAT_HTML.replace('REPLY', reply_spans) + """
    <div id="$-since">14:02 → 17:40</div>
""", """
      tl.set([P + "t2", P + "t3", P + "hstat2"], { opacity: 0 }, 0);
      tl.fromTo(P + "head", { opacity: 0 }, { opacity: 1, duration: 0.3 }, 0);
      tl.fromTo(P + "me", { opacity: 0, scale: 0.9, transformOrigin: "100% 100%" }, { opacity: 1, scale: 1, duration: 0.3, ease: "back.out(1.6)" }, 0.05);
      tl.fromTo(P + "them", { opacity: 0, scale: 0.9, transformOrigin: "0% 100%" }, { opacity: 1, scale: 1, duration: 0.25, ease: "back.out(1.6)" }, 0.95);
      const chars = document.querySelectorAll(P + "typed .f03-chat-ch");
      tl.set(chars, { opacity: 0 }, 0);
      tl.set(P + "ts2", { opacity: 0 }, 0);
      chars.forEach(function (c, i) { tl.set(c, { opacity: 1 }, 1.0 + i * 0.062); });
      tl.to(P + "ts2", { opacity: 0.6, duration: 0.2 }, 2.5);
      tl.fromTo(P + "dots", { opacity: 0, scale: 0.9, transformOrigin: "0% 100%" }, { opacity: 1, scale: 1, duration: 0.25, ease: "back.out(1.6)" }, 2.6);
      tl.set(P + "hstat", { opacity: 0 }, 2.6);
      tl.set(P + "hstat2", { opacity: 1 }, 2.6);
      for (let k = 0; k < 7; k++) {
        const t = 2.75 + k * 0.32;
        tl.fromTo(P + "d" + (k % 3), { opacity: 0.35 }, { opacity: 1, duration: 0.12 }, t);
        tl.to(P + "d" + (k % 3), { opacity: 0.35, duration: 0.2 }, t + 0.18);
      }
      tl.set(P + "t1", { opacity: 0 }, 3.2); tl.set(P + "t2", { opacity: 1 }, 3.2);
      tl.set(P + "t2", { opacity: 0 }, 3.55); tl.set(P + "t3", { opacity: 1 }, 3.55);
      tl.fromTo(P + "clock", { y: -10 }, { y: 0, duration: 0.2, immediateRender: false }, 3.2);
      tl.fromTo(P + "clock", { y: -10 }, { y: 0, duration: 0.2, immediateRender: false }, 3.55);
      tl.fromTo(P + "wait", { opacity: 0, y: 46 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 3.8);
      tl.fromTo(P + "since", { opacity: 0 }, { opacity: 0.7, duration: 0.4 }, 4.2);
""".replace('.f03-chat-ch', '.f03-chat-ch'))

# ── 04 split ───────────────────────────────────────────────────────────────
frame('04-split', 4, """
#$-bg { position: absolute; inset: 0; background: #1A1F2B; }
#$-panel { position: absolute; left: 0; right: 0; top: 960px; height: 960px; background: #fff; border-radius: 48px 48px 0 0; overflow: hidden; transform-origin: 50% 0%; }
#$-shot { position: absolute; left: 0; top: 0; width: 1080px; display: block; }
#$-or { position: absolute; left: 0; right: 0; top: 900px; text-align: center; z-index: 3; }
#$-orp { display: inline-block; background: #fff; color: #3D4EDB; font-weight: 800; font-size: 48px; padding: 16px 62px; border-radius: 100px; box-shadow: 0 10px 36px rgba(11,17,32,.22); }
#$-brand { position: absolute; left: 0; right: 0; top: 1500px; text-align: center; z-index: 2; }
#$-brandp { display: inline-block; background: #3D4EDB; color: #fff; font-weight: 800; font-size: 44px; padding: 14px 44px; border-radius: 100px; letter-spacing: -0.01em; }
""" + CHAT_CSS, """
    <div id="$-bg" class="clip" data-start="0" data-duration="4" data-track-index="0"></div>
""" + CHAT_HTML.replace('REPLY', REPLY) + """
    <div id="$-panel" data-layout-allow-overflow><img id="$-shot" data-layout-allow-overflow src="assets/app/02-salon.png" alt=""></div>
    <div id="$-or"><span id="$-orp">və ya</span></div>
""", """
      tl.set([P + "t1", P + "t2", P + "hstat"], { opacity: 0 }, 0);
      tl.set([P + "d0", P + "d1", P + "d2"], { opacity: 0.35 }, 0);
      tl.fromTo(P + "chat", { scale: 1, opacity: 1, filter: "saturate(1)" }, { scale: 0.86, opacity: 0.55, filter: "saturate(0.2)", duration: 0.8, ease: "power2.inOut" }, 0);
      tl.fromTo(P + "wait", { opacity: 1 }, { opacity: 0, duration: 0.4, ease: "power1.in" }, 0);
      tl.fromTo(P + "panel", { y: 960 }, { y: 0, duration: 0.9, ease: "power3.out" }, 0.8);
      tl.fromTo(P + "orp", { opacity: 0, scale: 0.6 }, { opacity: 1, scale: 1, duration: 0.4, ease: "back.out(1.8)" }, 1.2);
      tl.fromTo(P + "shot", { y: 0 }, { y: -60, duration: 1.6, ease: "power1.inOut" }, 2.4);
      tl.fromTo(P + "panel", { scale: 1 }, { scale: 1.03, duration: 1.6, ease: "power1.inOut", immediateRender: false }, 2.4);
      tl.to(P + "chat", { opacity: 0.4, duration: 1.2 }, 2.4);
""")

# ── 05 demo ────────────────────────────────────────────────────────────────
# screen coordinates: phone screen is 600px wide; screenshots are 1080 wide → ×0.5556
frame('05-demo', 6, """
#$-bg { position: absolute; inset: 0; background: #F4F5F9; }
#$-cap { position: absolute; left: 0; right: 0; top: 80px; text-align: center; }
#$-capp { display: inline-block; background: #fff; color: #0B1120; font-weight: 800; font-size: 64px; letter-spacing: -0.03em; padding: 30px 74px; border-radius: 100px; box-shadow: 0 14px 44px rgba(11,17,32,.08); }
#$-phone { position: absolute; left: 220px; top: 236px; width: 640px; height: 1340px; border-radius: 92px; background: #0B1120; padding: 20px; box-shadow: 0 40px 100px rgba(11,17,32,.22); }
#$-screen { position: relative; width: 600px; height: 1300px; border-radius: 74px; overflow: hidden; background: #fff; }
#$-strip { position: absolute; left: 0; top: 0; width: 2400px; height: 1300px; display: flex; }
.$-s { width: 600px; height: 1298px; display: block; flex: none; }
.$-rip { position: absolute; width: 96px; height: 96px; margin: -48px 0 0 -48px; border-radius: 50%; border: 6px solid rgba(255,255,255,.95); background: rgba(61,78,219,.25); box-shadow: 0 0 0 2px rgba(61,78,219,.35); opacity: 0; }
#$-press { position: absolute; left: 33px; top: 1178px; width: 534px; height: 84px; border-radius: 30px; background: #1F2BA8; opacity: 0; }
""", """
    <div id="$-bg" class="clip" data-start="0" data-duration="6" data-track-index="0"></div>
    <div id="$-cap"><span id="$-capp">4 addım. Zəngsiz.</span></div>
    <div id="$-phone"><div id="$-screen">
      <div id="$-strip" data-layout-allow-overflow>
        <img class="$-s" src="assets/app/03-service.png" alt=""><img class="$-s" src="assets/app/04-master.png" alt=""><img class="$-s" src="assets/app/05-date.png" alt=""><img class="$-s" src="assets/app/06-time.png" alt="">
      </div>
      <div id="$-press"></div>
      <div class="$-rip" id="$-r0" style="left:300px;top:367px"></div>
      <div class="$-rip" id="$-r1" style="left:300px;top:262px"></div>
      <div class="$-rip" id="$-r2" style="left:360px;top:425px"></div>
      <div class="$-rip" id="$-r3" style="left:93px;top:640px"></div>
      <div class="$-rip" id="$-r4" style="left:300px;top:1220px"></div>
    </div></div>
""", """
      tl.fromTo(P + "phone", { opacity: 0, y: 80 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 0);
      tl.fromTo(P + "phone", { y: 0 }, { y: -12, duration: 5.5, ease: "none", immediateRender: false }, 0.5);
      tl.fromTo(P + "capp", { opacity: 0, y: 30 }, { opacity: 1, y: 0, duration: 0.45, ease: "power3.out" }, 0.3);
      [[0.7, "r0"], [2.1, "r1"], [3.5, "r2"], [4.8, "r3"], [5.4, "r4"]].forEach(function (r) {
        tl.fromTo(P + r[1], { opacity: 0.95, scale: 0.5 }, { opacity: 0, scale: 1.9, duration: 0.5, ease: "power2.out", immediateRender: false }, r[0]);
      });
      [1.4, 2.8, 4.2].forEach(function (t, i) {
        tl.fromTo(P + "strip", { x: -600 * i }, { x: -600 * (i + 1), duration: 0.38, ease: "power2.inOut", immediateRender: false }, t);
      });
      tl.set(P + "strip", { x: 0 }, 0);
      tl.fromTo(P + "press", { opacity: 0 }, { opacity: 0.35, duration: 0.08 }, 5.4);
      tl.to(P + "press", { opacity: 0, duration: 0.25 }, 5.55);
""")

# ── 06 confirmed ───────────────────────────────────────────────────────────
frame('06-confirmed', 4, """
#$-bg { position: absolute; inset: 0; background: #F4F5F9; overflow: hidden; }
#$-blur { position: absolute; left: 0; top: 0; width: 1080px; filter: blur(14px); opacity: 0.35; }
#$-banner { position: absolute; left: 54px; right: 54px; top: 110px; background: rgba(255,255,255,.97); border-radius: 54px; padding: 40px; display: flex; gap: 34px; align-items: flex-start; box-shadow: 0 22px 64px rgba(11,17,32,.14); }
#$-icon { flex: none; width: 120px; height: 120px; border-radius: 28px; background: #3D4EDB; display: flex; align-items: center; justify-content: center; }
#$-txt { flex: 1; }
#$-meta { display: flex; justify-content: space-between; font-weight: 700; font-size: 30px; color: #8A93A6; letter-spacing: 0.04em; }
#$-t1 { margin-top: 8px; font-weight: 800; font-size: 48px; color: #0B1120; letter-spacing: -0.02em; }
#$-t2 { margin-top: 6px; font-weight: 600; font-size: 40px; color: #3B4357; }
#$-l1 { position: absolute; left: 76px; top: 960px; font-weight: 800; font-size: 140px; line-height: 1.05; letter-spacing: -0.045em; color: #0B1120; }
#$-l2 { position: absolute; left: 76px; top: 1150px; font-weight: 800; font-size: 140px; line-height: 1.05; letter-spacing: -0.045em; color: #3D4EDB; }
""", """
    <div id="$-bg" class="clip" data-start="0" data-duration="4" data-track-index="0"><img id="$-blur" data-layout-allow-overflow src="assets/app/06-time.png" alt=""></div>
    <div id="$-banner">
      <div id="$-icon"><svg width="66" height="66" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></div>
      <div id="$-txt"><div id="$-meta"><span>BAKUSPOT</span><span>indi</span></div><div id="$-t1">Yazılış təsdiqləndi</div><div id="$-t2">Kişi saç kəsimi — Şənbə, 15:00</div></div>
    </div>
    <div id="$-l1">Zəng yox.</div>
    <div id="$-l2">Gözləmək yox.</div>
""", """
      tl.fromTo(P + "banner", { y: -360, opacity: 1 }, { y: 0, duration: 0.55, ease: "back.out(1.4)" }, 0.5);
      tl.fromTo(P + "banner", { scale: 1 }, { scale: 1.015, duration: 1.8, ease: "sine.inOut", immediateRender: false }, 1.6);
      tl.fromTo(P + "l1", { opacity: 0, y: 50 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 1.7);
      tl.fromTo(P + "l2", { opacity: 0, y: 50 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 2.3);
""")

# ── 07 outro ───────────────────────────────────────────────────────────────
word = ''.join(f'<span class="$-lt">{c}</span>' for c in 'BakuSpot')
frame('07-outro', 4, """
#$-bg { position: absolute; inset: 0; background: #3D4EDB; }
#$-mark { position: absolute; left: 432px; top: 560px; width: 216px; height: 216px; border-radius: 54px; background: #fff; display: flex; align-items: center; justify-content: center; }
#$-check { stroke-dasharray: 30; stroke-dashoffset: 30; }
#$-word { position: absolute; left: 0; right: 0; top: 860px; text-align: center; font-weight: 800; font-size: 162px; line-height: 1; letter-spacing: -6px; color: #fff; }
.$-lt { display: inline-block; }
#$-tag { position: absolute; left: 90px; right: 90px; top: 1070px; text-align: center; font-weight: 600; font-size: 52px; line-height: 1.35; color: rgba(255,255,255,.85); }
#$-cta { position: absolute; left: 0; right: 0; top: 1400px; text-align: center; }
#$-ctap { display: inline-block; background: #fff; color: #3D4EDB; font-weight: 800; font-size: 54px; padding: 36px 96px; border-radius: 100px; box-shadow: 0 18px 50px rgba(11,17,32,.22); }
""", """
    <div id="$-bg" class="clip" data-start="0" data-duration="4" data-track-index="0"></div>
    <div id="$-mark"><svg width="120" height="120" viewBox="0 0 24 24" fill="none" stroke="#3D4EDB" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path id="$-check" d="M20 6 9 17l-5-5"/></svg></div>
    <div id="$-word">""" + word + """</div>
    <div id="$-tag">Bakının salonları — bir toxunuşda</div>
    <div id="$-cta"><span id="$-ctap">Tətbiqi yüklə</span></div>
""", """
      tl.fromTo(P + "mark", { scale: 0, rotation: -12 }, { scale: 1, rotation: 0, duration: 0.55, ease: "back.out(1.7)" }, 0.05);
      tl.fromTo(P + "check", { strokeDashoffset: 30 }, { strokeDashoffset: 0, duration: 0.5, ease: "power2.out" }, 0.35);
      tl.fromTo(document.querySelectorAll(P + "word .f07-outro-lt"), { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.45, ease: "power3.out", stagger: 0.04 }, 1.0);
      tl.fromTo(P + "tag", { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 1.75);
      tl.fromTo(P + "ctap", { opacity: 0, scale: 0.8 }, { opacity: 1, scale: 1, duration: 0.5, ease: "back.out(1.7)" }, 2.45);
""")
print('frames written')
