// ps2Timing: dialogue timing shared by the browser engine and the node voice script. Pure functions, no DOM.
// With a voice.json the real times win; without one lines are laid out from an estimate so stills and silent renders work.
export const LEAD = 0.5, GAP = 0.32, TAIL = 1.2

export function estimateLines(dialogue) {
  let t = LEAD
  return dialogue.map((d, i) => {
    const ws = d.text.trim().split(/\s+/); let at = t; const words = []
    for (const w of ws) { const dur = 0.1 + w.length * 0.04 + (/[,;:]$/.test(w) ? 0.12 : 0) + (/[.!?…]$/.test(w) ? 0.22 : 0); words.push({ text: w, start: at, end: at + dur - (/[.!?…,;:]$/.test(w) ? 0.08 : 0) }); at += dur }
    const line = { i, char: d.char, text: d.text.trim(), start: t, end: at, words }
    t = at + GAP + (d.pause || 0)
    return line
  })
}

// voice.json lines (real audio) if they match the script, else the estimate
export function resolveLines(dialogue, voice) {
  if (voice?.lines?.length === dialogue.length && voice.lines.every((l, i) => l.char === dialogue[i].char)) return { lines: voice.lines, real: true }
  return { lines: estimateLines(dialogue), real: false }
}

// mouth energy 0..1 at time t for the speaker of the line that is live. env = voice.json envelope, else word pulses.
export function talkEnergy(lines, voice, t) {
  const l = lines.find((x) => t >= x.start - 0.02 && t <= x.end + 0.05)
  if (!l) return { char: null, e: 0 }
  if (voice?.env?.length) {
    const f = t * voice.envFps, a = Math.floor(f), k = f - a, v = voice.env
    return { char: l.char, e: ((v[a] ?? 0) * (1 - k) + (v[a + 1] ?? 0) * k) / 100 }
  }
  // no recorded audio (silent render / stills): a synthetic envelope with a syllable cadence, a pure function of t and the line. Each word is split into
  // syllables (about one per 2.6 letters); every syllable is a rounded pulse with its own hash-based height, so the mouth opens and closes at speech pace.
  const hash = (n) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x) }
  const wi = l.words?.findIndex((x) => t >= x.start && t <= x.end) ?? -1
  if (wi >= 0) {
    const w = l.words[wi], n = Math.max(1, Math.round(String(w.text || '').replace(/[^\p{L}]/gu, '').length / 2.6)), u = (t - w.start) / Math.max(0.05, w.end - w.start) * n, k = Math.min(n - 1, Math.floor(u))
    return { char: l.char, e: Math.pow(Math.sin(Math.PI * Math.min(1, u - k)), 0.7) * (0.55 + 0.45 * hash(l.i * 31 + wi * 7 + k)) }
  }
  if (l.words?.length) return { char: l.char, e: 0.04 }   // pause between words: closed
  const ph = (t - l.start) * 4.4, k = Math.floor(ph)   // a line without word times: steady 4.4 syllables per second
  return { char: l.char, e: Math.pow(Math.sin(Math.PI * (ph - k)), 0.7) * (0.55 + 0.45 * hash((l.i || 0) * 31 + k)) }
}

/** mouth level for PS2-style lip-sync: 0 closed, 1 half open, 2 open (three crisp states, no in-betweens) */
export const mouthLevel = (e) => (e < 0.14 ? 0 : e < 0.45 ? 1 : 2)

export const totalSeconds = (lines) => (lines.length ? lines[lines.length - 1].end : 0) + TAIL
