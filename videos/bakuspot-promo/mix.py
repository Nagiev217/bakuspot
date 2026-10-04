# BakuSpot «Sonra zəng edin» — the whole 30s soundtrack in one file.
# Act I (0–12s): no music — synthesized 425 Hz busy tones (AZ/CIS standard, 0.35 on / 0.35 off),
# phone vibration, quiet chat pops/ticks. Act II (12–30s): the HeyGen bed (120 BPM) extended by
# repeating two bars, a short dip to near-silence before the push, one chime, gentle tail.
import subprocess, wave
import numpy as np

FF = 'C:/Users/Ferid/Downloads/bookspot/brag-output-2026-10-04-voice-az/work/node_modules/ffmpeg-static/ffmpeg.exe'
SR = 44100
TOTAL = 30.0
N = int(TOTAL * SR)


def load(path):
    raw = subprocess.check_output([FF, '-v', 'error', '-i', path, '-f', 's16le', '-ac', '2', '-ar', str(SR), '-'])
    return np.frombuffer(raw, np.int16).reshape(-1, 2).astype(np.float32) / 32768


def S(t):
    return int(round(t * SR))


def place(buf, clip, at, gain=1.0):
    i = S(at)
    n = min(len(clip), len(buf) - i)
    if n > 0:
        buf[i:i + n] += clip[:n] * gain


def stereo(m):
    return np.repeat(m[:, None], 2, axis=1).astype(np.float32)


def env_ad(n, a=0.008, r=0.012):
    e = np.ones(n, np.float32)
    na, nr = S(a), S(r)
    e[:na] = np.linspace(0, 1, na)
    e[-nr:] = np.linspace(1, 0, nr)
    return e


# ── synthesized sounds ─────────────────────────────────────────────────────
def busy_tone(dur=0.35):
    t = np.arange(S(dur)) / SR
    # a phone line is band-limited and slightly gritty: sine + a little 2nd/3rd harmonic
    x = np.sin(2 * np.pi * 425 * t) + 0.18 * np.sin(2 * np.pi * 850 * t) + 0.08 * np.sin(2 * np.pi * 1275 * t)
    return stereo(x * env_ad(len(t)) * 0.30)


def vibration(dur=0.26):
    t = np.arange(S(dur)) / SR
    rng = np.random.default_rng(7)
    motor = np.sin(2 * np.pi * 155 * t) + 0.5 * np.sin(2 * np.pi * 310 * t + 0.4)
    rattle = rng.normal(0, 0.25, len(t)) * (0.5 + 0.5 * np.sin(2 * np.pi * 155 * t))
    x = (motor + rattle) * (0.75 + 0.25 * np.sin(2 * np.pi * 22 * t))
    return stereo(x * env_ad(len(t), 0.015, 0.05) * 0.22)


def soft_whoosh(dur=0.7):
    n = S(dur)
    rng = np.random.default_rng(3)
    noise = rng.normal(0, 1, n).astype(np.float32)
    # moving low-pass whose cutoff rises then falls → airy swish
    out = np.zeros(n, np.float32)
    y = 0.0
    for i in range(n):
        p = i / n
        a = 0.02 + 0.25 * np.sin(np.pi * p) ** 2
        y += a * (noise[i] - y)
        out[i] = y
    e = np.sin(np.pi * np.linspace(0, 1, n)) ** 1.5
    return stereo(out * e * 0.5)


# ── library sounds (HeyGen catalog via media-use) ──────────────────────────
tap = load('.media/audio/sfx/sfx_002.mp3')      # quiet short click
chime = load('.media/audio/sfx/sfx_003.mp3')    # notification chime
pop = load('.media/audio/sfx/sfx_004.mp3')      # quick pop

fx = np.zeros((N, 2), np.float32)

# Frame 01 (0–3): four busy tones, synced to the four bars on screen
for t0 in (0.15, 0.85, 1.55, 2.25):
    place(fx, busy_tone(), t0)
# Frame 02 (3–7): vibration on each attempt swap, then busy again under «Yenə məşğuldur.»
for t0 in (4.2, 4.8, 5.4):
    place(fx, vibration(), t0)
for t0 in (6.0, 6.7):
    place(fx, busy_tone(), t0, 0.8)
# Frame 03 (7–12): bubble pop, typing ticks, reply pop, clock flips
place(fx, pop, 7.05, 0.35)
for k in range(9):
    place(fx, tap, 8.0 + k * 0.17, 0.10)
place(fx, pop, 9.6, 0.30)
for t0 in (10.2, 10.55, 10.9):
    place(fx, tap, t0, 0.22)
# Frame 04 (12–16): the app slides up, «və ya» pops
place(fx, soft_whoosh(), 12.55, 0.9)
place(fx, pop, 13.2, 0.4)
# Frame 05 (16–22): taps on each selection, last one presses the CTA
for t0 in (16.7, 18.1, 19.5, 20.8):
    place(fx, tap, t0, 0.55)
place(fx, tap, 21.4, 0.75)
# Frame 06 (22–26): the one chime, as the banner lands
place(fx, chime, 22.52, 0.85)
# Frame 07 (26–30): CTA pop
place(fx, pop, 28.5, 0.3)

# ── music bed: track 1.0→9.0, repeat bars 5.0→9.0, then 9.0→15.0  (= 18s) ──
src = load('assets/bgm/track.mp3')
xf = S(0.02)


def seg(a, b):
    return src[S(a):S(b)].copy()


parts = [seg(1.0, 9.0), seg(5.0, 9.0), seg(9.0, 15.0)]
bed = parts[0]
for p in parts[1:]:
    ramp = np.linspace(0, 1, xf)[:, None]
    p[:xf] = p[:xf] * ramp + bed[-xf:] * (1 - ramp)
    bed = np.concatenate([bed[:-xf], p])
music = np.zeros((N, 2), np.float32)
place(music, bed, 12.0)
g = np.ones(N, np.float32)
fi = S(12.0)
g[:fi] = 0
g[fi:fi + S(0.8)] = np.linspace(0, 1, S(0.8))           # music swells in with the app
# the silence beat before the push: dip to ~-20 dB at 21.85–22.5, back in with the chime
d0, d1, d2 = S(21.85), S(22.05), S(22.5)
g[d0:d1] = np.linspace(1, 0.1, d1 - d0)
g[d1:d2] = 0.1
g[d2:d2 + S(0.6)] = np.linspace(0.1, 1, S(0.6))
music *= g[:, None]

mix = music * 0.55 + fx
fade = S(1.4)
mix[-fade:] *= np.linspace(1, 0, fade)[:, None]
mix *= 0.89 / np.abs(mix).max()

pcm = (np.clip(mix, -1, 1) * 32767).astype(np.int16)
import os
os.makedirs('assets/audio', exist_ok=True)
with wave.open('assets/audio/mix.wav', 'wb') as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())
print('wrote assets/audio/mix.wav', len(pcm) / SR, 's')
