// ps2Animator: drives one character from the exact frame time t. No requestAnimationFrame, no deltas: every call
// rebuilds the pose from t alone, so frames can be drawn in any order (stills, seeking, video export all agree).
//
//   const a = new CharacterAnimator(THREE, character)
//   a.setCues([{ t: 0, anim: 'idle' }, { t: 2.4, anim: 'angry' }])   // from the script, sorted by t
//   a.update(t, { talk: 0..1 })                                       // talk = mouth/voice energy at t
//
// Two layers, so nobody ever freezes in a T-pose and every rig can play every universal animation:
//   1. CLIPS: the logical animations (idle, talk, angry, shock, walk, fall, point, ...) resolved by the loader from the shared
//      library in assets/models/ps2/animations/ (retargeted to this rig's bones) or from the model's own clips.
//   2. PROCEDURAL: gestures written in CHARACTER space (x = left, y = up, z = forward), converted to each bone's own axes, so the
//      same code works on KayKit, Mixamo or anything else with a head and two arms. A logical animation whose dedicated clip
//      is missing plays the idle clip + its procedural gesture.
// Crossfades are 0.3 s, evaluated as weights from the cue time (the stateless equivalent of crossFadeTo), chained so cues closer than
// 0.3 s still blend without a pop. A third layer (life) adds breathing, weight shift, listening nods, speech emphasis and head gaze.
import { findBones, roleOf } from './ps2Rig.js'
import { mouthLevel } from './ps2Timing.js'

export const FADE = 0.3
const YAW_MAX = 35 * Math.PI / 180, PITCH_MAX = 15 * Math.PI / 180
const REST_OUT = -0.3, REST_FORE = 0.2   // arms hang ~17 deg lower than the clip's A-pose, elbows bent ~11 deg
const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
const TAU = Math.PI * 2, S = Math.sin
const hash01 = (str) => { let h = 2166136261; for (const c of String(str)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) } return ((h >>> 0) % 100003) / 100003 }   // FNV-1a: same id, same number, always
const NONLOOP = /death|fall|lie_down|standup|sit_.*down/i
// explicit gestures: the real Mixamo pose rules, so the procedural arm layer fades out while one plays. shrug / dismiss / point / defeated play once and hold the last pose
// until the next cue; argue and laugh loop.
export const GESTURES = new Set(['shrug', 'point', 'dismiss', 'argue', 'laugh', 'defeated'])
const ONESHOT = new Set(['shrug', 'point', 'dismiss', 'defeated'])

export class CharacterAnimator {
  constructor(THREE, ch) {
    this.THREE = THREE; this.ch = ch; this.cues = []
    this.seed = hash01(ch.id)   // per-character phase: two actors never breathe or sway in sync
    this.mixer = new THREE.AnimationMixer(ch.root)
    this.actions = {}; this.procs = ch.proc || {}; this.dyn = ch.dyn || {}
    // several logical names often share one clip (talk/angry/point all stand on the idle clip): they must share ONE action,
    // because mixer.clipAction(clip) returns the same object and its weight is the sum of the names that use it
    const byClip = new Map()
    for (const [name, src] of Object.entries(ch.logical)) {
      let e = byClip.get(src)
      if (!e) {
        const dyn = this.dyn[name]   // on-demand Mixamo clip (cine.extraAnims / anim_<name>.glb): a one-shot that holds its last pose unless the scene says loop: true
        const loop = dyn ? dyn.loop === true : !(name === 'fall' || ONESHOT.has(name) || NONLOOP.test(src.name))
        // No clip but `fall` may move the pelvis: a downloaded Mixamo clip must never fly the actor out of frame or sink him under the floor. Drop the Hips position track so the
        // feet stay on y = 0; a jump / crouch / bow keeps only the vertical, with x and z locked to frame 0 and y clamped to a sane band around its first value.
        const isHipsPos = (t) => t.name.endsWith('.position') && roleOf(t.name.slice(0, t.name.lastIndexOf('.')))?.role === 'hips'
        const keepY = /jump|crouch|squat|kneel|duck|bow|sit|salto|agach/i.test(`${name} ${src.name}`)
        const lock = (t) => {
          if (!keepY || t.values.length < 3) return null
          const v = Float32Array.from(t.values), x0 = v[0], y0 = v[1], z0 = v[2], lo = y0 >= 0 ? y0 * 0.45 : y0 * 1.35, hi = y0 >= 0 ? y0 * 1.35 : y0 * 0.45
          for (let i = 0; i < v.length; i += 3) { v[i] = x0; v[i + 2] = z0; v[i + 1] = clamp(v[i + 1], lo, hi) }
          return new THREE.VectorKeyframeTrack(t.name, t.times, v)
        }
        const clip = name === 'fall' || (!dyn && !loop && NONLOOP.test(src.name) && /fall|death/i.test(src.name)) ? src
          : new THREE.AnimationClip(src.name, src.duration, src.tracks.flatMap((t) => (isHipsPos(t) ? [lock(t)].filter(Boolean) : [t])))
        const act = this.mixer.clipAction(clip); act.enabled = true; act.setEffectiveWeight(0)
        if (!loop) { act.setLoop(THREE.LoopOnce, 1); act.clampWhenFinished = true }   // time is set by hand, but this keeps the last pose if the mixer ever advances it
        act.play(); e = { act, dur: Math.max(0.001, clip.duration), loop }; byClip.set(src, e)
      }
      this.actions[name] = e
    }
    this.entries = [...byClip.values()]
    this.bones = { ...findBones(ch.root) }
    this.morphs = []
    ch.root.traverse((o) => {
      if (o.isMesh && o.morphTargetDictionary) {
        const keys = Object.keys(o.morphTargetDictionary).filter((k) => /jawopen|mouthopen|viseme_aa|viseme_o\b|mouth_?open/i.test(k))
        if (keys.length) this.morphs.push({ mesh: o, idx: keys.map((k) => o.morphTargetDictionary[k]) })
      }
    })
    this.hasMorph = this.morphs.length > 0
    // eyelid morph targets (blink only exists where the model really has them: never geometry floating over the eyes)
    this.blinks = []
    ch.root.traverse((o) => { if (o.isMesh && o.morphTargetDictionary) { const ix = Object.keys(o.morphTargetDictionary).filter((k) => /blink|eyes?_?clos|eyelid/i.test(k)).map((k) => o.morphTargetDictionary[k]); if (ix.length) this.blinks.push({ mesh: o, idx: ix }) } })
    // finger bones per side (Mixamo "HandIndex1..3", "HandThumb1..3"...), to close the hand around a held prop
    this.fingers = { L: [], R: [] }
    ch.root.traverse((o) => { const m = o.isBone && /(left|right)hand(index|middle|ring|pinky|thumb)([123])$/i.exec(o.name.replace(/^mixamorig\d*:?/i, '')); if (m) this.fingers[m[1][0].toUpperCase()].push({ b: o, thumb: /thumb/i.test(m[2]), j: +m[3] }) })
    this.undo = new Map()   // bone -> quaternion the mixer left there, before this frame's procedural offset
    this._q = [0, 1, 2, 3].map(() => new THREE.Quaternion()); this._e = new THREE.Euler()
    // a rig with no clips at all stands in a T-pose: measure how far the arms stick out and let 'rest' lower them
    this.armsDown = this._measureTPose()
  }

  _measureTPose() {
    const T = this.THREE, b = this.bones, out = []
    if (Object.keys(this.actions).length) return out
    this.ch.root.updateMatrixWorld(true)
    for (const [s, f, hand] of [['armL', 'foreL', 'handL'], ['armR', 'foreR', 'handR']]) {
      const a = b[s], h = b[hand] || b[f]; if (!a || !h) continue
      const d = h.getWorldPosition(new T.Vector3()).sub(a.getWorldPosition(new T.Vector3())).normalize()
      if (Math.abs(d.y) < 0.6) out.push([s, Math.atan2(d.y, Math.abs(d.x)) + Math.PI / 2 * 0.96, s === 'armL' ? 1 : -1])
    }
    return out
  }

  setCues(cues) { this.cues = [...cues].sort((a, b) => a.t - b.t) }
  has(name) { return !!this.actions[name] || !!this.procs[name] }

  // rotate `slot` by euler (x, y, z) expressed in character space (x = left, y = up, z = forward); undone at the next frame
  rot(slot, x, y, z) {
    const b = this.bones[slot]; if (!b || (!x && !y && !z)) return
    if (!this.undo.has(b)) this.undo.set(b, b.quaternion.clone())
    const [pq, rq, P, L] = this._q
    b.parent.updateWorldMatrix(true, false); b.parent.getWorldQuaternion(pq); this.ch.root.getWorldQuaternion(rq)
    P.copy(rq).invert().multiply(pq)                                   // parent orientation in character space
    L.setFromEuler(this._e.set(x, y, z)); L.premultiply(P.clone().invert()).multiply(P)   // P^-1 * delta * P
    b.quaternion.premultiply(L)
  }
  // plain local rotation of any bone (fingers): undone at the next frame like rot()
  rotBone(b, x, y, z) { if (!this.undo.has(b)) this.undo.set(b, b.quaternion.clone()); b.quaternion.multiply(this._q[3].setFromEuler(this._e.set(x, y, z))) }
  // arm helpers: forward(a) raises the arm in front of the body, out(a) to the side (left arm = +x side)
  arm(side, fwd, out, fore = 0, foreOut = 0) {
    const s = side === 'L' ? 1 : -1
    this.rot(`arm${side}`, -fwd, 0, s * out); this.rot(`fore${side}`, -fore, 0, s * foreOut)
  }

  // subtle additive layer on the real bones, a pure function of (t, seed): breathing, lateral weight shift, arm sway, listening nods + head tilt,
  // speech emphasis (head pitch + arms riding the voice envelope, alternating per line) and head/neck gaze (+-35 deg yaw, +-15 deg pitch)
  life(t, c) {
    const ph = this.seed * TAU, ph2 = ph * 1.7 + 1.1, ph3 = ph * 2.3 + 0.4, k = c.calm
    const breath = S(t * TAU / 4.2 + ph), shift = S(t * TAU / 9.5 + ph2), sway = S(t * TAU / 5.3 + ph3)
    this.rot('spine', 0.014 * breath * k, 0.012 * S(t * TAU / 13 + ph) * k, 0.028 * shift * k)
    this.rot('chest', 0.012 * breath * k, 0, -0.016 * shift * k)
    this.rot('shoulderL', 0, 0, (0.018 * breath + 0.008 * sway) * k); this.rot('shoulderR', 0, 0, -(0.018 * breath - 0.008 * sway) * k)
    // arms never freeze in the rigid A-pose: they hang close to the body with a slight elbow bend, plus a tiny out-of-phase swing (less while gesturing)
    const ak = c.armK ?? 1, loose = k * ak * (1 - 0.6 * c.speak), hd = (side) => (c.holdSide === side ? c.hold : 0)
    this.arm('L', 0.03 * sway * loose, k * ak * (REST_OUT + 0.025 * S(t * TAU / 6.1 + ph)), k * ak * (REST_FORE + 0.04 * S(t * TAU / 4.7 + ph2)))   // ak: fades out while a real Mixamo gesture clip plays
    this.arm('R', 0.03 * S(t * TAU / 5.9 + ph2) * loose, k * ak * (REST_OUT + 0.025 * S(t * TAU / 6.7 + ph3)), k * ak * (REST_FORE + 0.04 * S(t * TAU / 5.1 + ph)))
    // holding a prop (insert shots): elbow bent, hand lifted to the front, fingers closed around it
    for (const side of ['L', 'R']) {
      const h = hd(side); if (h < 1e-3) continue
      this.arm(side, 0.6 * h, -REST_OUT * h * 0.9, 1.0 * h); this.rot(`hand${side}`, 0.15 * h, (side === 'R' ? -1 : 1) * 0.7 * h, 0)   // chest height, palm turned to the front
      for (const f of this.fingers[side]) this.rotBone(f.b, h * (f.thumb ? 0.3 : 0.45 + 0.3 * f.j), 0, 0)   // +X curls the finger towards the palm on both hands (measured on the Mixamo rig)
    }
    // listening: slow head tilt towards the speaker plus an occasional nod (one every ~3-4 s, never at the same time for two actors)
    let hx = 0, hy = 0, hz = 0
    if (c.listen > 1e-3) {
      const per = 3.4 + (this.seed + c.listened * 0.37) % 1 * 1.2, u = ((t / per + this.seed + c.listened * 0.23) % 1 + 1) % 1, nod = u < 0.2 ? S(u / 0.2 * Math.PI) : 0
      hx += c.listen * (0.1 * nod + 0.01); hz += c.listen * (c.listened % 2 ? 0.05 : -0.05) * (0.7 + 0.3 * S(t * 0.4 + ph))
    }
    // speech: head pitch and arm beats follow the voice envelope; each line changes intensity, lead arm and style, then everything relaxes
    if (c.speak > 1e-3) {
      const n = c.spoken, I = 0.6 + 0.4 * (((n * 0.618 + this.seed) % 1 + 1) % 1), style = n % 3, w = c.speak * I, b = clamp(c.beat, 0, 1)
      const lead = n % 2 ? 'R' : 'L', off = lead === 'L' ? 'R' : 'L', sl = style === 2 ? 0.4 : 1, so = style === 1 ? 0.15 : 0.45
      const wa = w * ak, swing = 0.5 + 0.5 * S(t * 3.1 + ph3), sw2 = 0.5 + 0.5 * S(t * 2.3 + ph)
      hx += w * (0.11 * b + 0.02 * S(t * 5.1 + ph)); hy += w * 0.05 * S(t * 2.3 + ph2) * (style === 2 ? 2 : 1)
      // the leading hand rises to chest height on emphasis; the other follows more quietly; shoulders lift with the beat
      this.arm(lead, wa * sl * (0.3 + 0.35 * swing + 0.6 * b), wa * sl * 0.05 * b, wa * sl * (0.45 + 0.8 * b)); this.arm(off, wa * so * (0.15 + 0.3 * sw2 + 0.35 * b), 0, wa * so * (0.25 + 0.55 * b))
      this.rot('shoulderL', 0, 0, wa * 0.05 * b * (lead === 'L' ? 1 : 0.5)); this.rot('shoulderR', 0, 0, -wa * 0.05 * b * (lead === 'R' ? 1 : 0.5))
      this.rot('handL', wa * 0.14 * b * (lead === 'L' ? 1 : 0.3), 0, 0); this.rot('handR', wa * 0.14 * b * (lead === 'R' ? 1 : 0.3), 0, 0)
      this.rot('chest', w * 0.025 * b, 0, 0)
    }
    // gaze: neck takes 40 %, head 60 % of the turn, both limited so the neck never breaks
    const gy = clamp(c.gazeYaw, -YAW_MAX, YAW_MAX), gp = clamp(c.gazePitch, -PITCH_MAX, PITCH_MAX)
    this.rot('neck', 0.4 * (gp + hx), 0.4 * gy, 0.4 * hz); this.rot('head', 0.6 * (gp + hx), 0.6 * gy + hy, 0.6 * hz)
  }

  // pose at time t
  update(t, { hold = 0, holdSide = 'R', talk = 0, speak = 0, spoken = 0, beat = 0, listen = 0, listened = 0, gazeYaw = 0, gazePitch = 0 } = {}) {
    // Take back last frame's procedural offsets exactly. (The mixer only writes a bone when its own value changed, so bones must hold
    // what it last wrote; resetting them from outside, or skeleton.pose(), makes a frame depend on the ones before it.)
    for (const [b, q] of this.undo) b.quaternion.copy(q); this.undo.clear()
    // which cue is live, and which one it replaces
    let i = -1; for (let k = 0; k < this.cues.length; k++) if (this.cues[k].t <= t) i = k
    const list = i >= 0 ? this.cues.slice(0, i + 1) : [{ t: 0, anim: 'idle' }]
    const aw = new Map(), al = new Map(), pw = {}; let gw = 0   // gw: how much of an explicit gesture clip is playing
    const feed = (anim, wt, local) => {
      const key = this.actions[anim] || this.actions.idle || null
      if (key) { aw.set(key, (aw.get(key) || 0) + wt); if (!al.has(key) || wt > 0.5) al.set(key, local) }
      const p = this.procs[anim]; if (p) pw[p] = (pw[p] || 0) + wt
      if ((GESTURES.has(anim) || this.dyn[anim]) && this.actions[anim] && this.actions[anim] !== this.actions.talk && this.actions[anim] !== this.actions.idle) gw += wt
    }
    // chained crossfade: the newest cue takes its share of what is left, the older ones keep the rest
    let rem = 1
    for (let k = list.length - 1; k >= 0 && rem > 1e-4; k--) { const w = k === 0 ? 1 : clamp((t - list[k].t) / FADE, 0, 1); feed(list[k].anim, rem * w, t - list[k].t); rem -= rem * w }
    for (const a of this.entries) {
      a.act.setEffectiveWeight(Math.min(1, aw.get(a) || 0))
      // loops follow the clock (several logical names share one idle clip: switching must not restart it); one-shots follow their cue
      const local = a.loop ? t + (a === this.actions.idle ? this.seed * a.dur : 0) : (al.get(a) ?? 0)   // idle starts at a per-actor phase
      a.act.time = a.loop ? ((local % a.dur) + a.dur) % a.dur : Math.min(Math.max(local, 0), a.dur - 1e-3)
    }
    // clips animate the same bones as the procedural layer, so the mixer runs first and the offsets ride on top.
    // With every weight at 0 the mixer puts the bones back to their saved rest pose.
    this.mixer.update(0)
    const e = Math.max(0, Math.min(1, talk))
    // PS2 lip-sync: three crisp mouth states (closed / half / open) from the voice envelope, whatever the rig offers: morph targets, a jaw bone, or the painted decal
    const lvl = mouthLevel(e); this._lvl = lvl
    if (this.hasMorph) for (const m of this.morphs) for (const ix of m.idx) m.mesh.morphTargetInfluences[ix] = [0, 0.4, 0.9][lvl]
    else if (this.ch.mouth) this.ch.mouth.set(lvl)
    if (this.blinks.length) {   // a blink every 3-5 s (hash-jittered lattice), 0.16 s long, a pure function of t and the actor
      const P = 4, st = (n) => this.seed * P + n * P + hash01(`b${this.seed}:${n}`), n = Math.floor((t - this.seed * P) / P); let b = 0
      for (const m of [n, n - 1]) { const u = (t - st(m)) / 0.16; if (u >= 0 && u <= 1) b = Math.max(b, 1 - Math.abs(2 * u - 1)) }
      for (const m of this.blinks) for (const ix of m.idx) m.mesh.morphTargetInfluences[ix] = b
    }
    for (const [s, ang, sg] of this.armsDown) this.rot(s, 0, 0, -sg * ang)
    for (const [name, k] of Object.entries(pw)) if (k > 1e-3 && PROCS[name]) PROCS[name].call(this, t, Math.min(1, k), e)
    // life layer: calm = how much the body is free to idle (walking and falling own the pose)
    const calm = clamp(1 - (aw.get(this.actions.walk) || 0) * 0.85 - (aw.get(this.actions.fall) || 0), 0, 1)
    this.life(t, { armK: 1 - clamp(gw, 0, 1), hold: clamp(hold, 0, 1), holdSide, calm, e, beat, speak: clamp(speak, 0, 1), spoken, listen: clamp(listen, 0, 1) * (1 - clamp(speak, 0, 1)), listened, gazeYaw, gazePitch })
    this._talked = e > 0.02
    this.ch.root.updateMatrixWorld(true)
  }
}

// ---- procedural gestures (k = blend weight 0..1, e = mouth energy 0..1) ----------------------------------------------
const PROCS = {
  talk(t, k, e) {
    const s1 = S(t * 7.3), s2 = S(t * 4.1 + 1.3), s3 = S(t * 5.7 + 0.4), a = k * e
    if (!this.hasMorph) {
      this.rot('jaw', k * [0, 0.18, 0.45][this._lvl || 0], 0, 0)
      this.rot('head', a * (0.05 + s1 * 0.05), a * s2 * 0.08, a * s3 * 0.03)
      this.rot('chest', a * 0.02 * s1, a * 0.03 * s2, 0)
      this.arm('L', a * 0.25 * (0.5 + 0.5 * S(t * 3.3 + 2)), a * 0.12 * (0.6 + 0.4 * s2), a * 0.55 * (0.5 + 0.5 * s3))
      this.arm('R', a * 0.3 * (0.5 + 0.5 * s2), a * 0.12 * (0.6 + 0.4 * s3), a * 0.65 * (0.5 + 0.5 * s1))
    } else this.rot('head', a * s2 * 0.03, a * s3 * 0.04, 0)
  },
  angry(t, k, e) {
    // fists up and forward, torso leaning in, head shaking
    this.rot('chest', k * (0.14 + 0.02 * S(t * 12)), k * 0.04 * S(t * 9), 0)
    this.rot('head', k * (0.1 + 0.04 * S(t * 13)), k * 0.08 * S(t * 11), 0)
    this.arm('L', k * (0.45 + 0.05 * S(t * 15)), k * 0.15, k * (1.5 + 0.1 * S(t * 17)))
    this.arm('R', k * (0.45 + 0.05 * S(t * 14 + 1)), k * 0.15, k * (1.5 + 0.1 * S(t * 16)))
    this.rot('jaw', k * e * 0.4, 0, 0)
  },
  shock(t, k) {
    // lean back, head back, arms flung up and out, a nervous tremble
    this.rot('chest', -k * 0.2, 0, 0); this.rot('head', -k * 0.14, 0, k * 0.02 * S(t * 31))
    this.arm('L', k * 0.5, k * 0.75, k * 0.7, k * 0.2); this.arm('R', k * 0.5, k * 0.75, k * 0.7, k * 0.2)
    this.rot('foreL', 0, 0, k * 0.04 * S(t * 33)); this.rot('foreR', 0, 0, k * 0.04 * S(t * 35))
  },
  point(t, k) {
    this.arm('R', k * 1.45, k * 0.12, k * 0.1); this.rot('head', k * 0.03, -k * 0.1, 0); this.rot('chest', 0, -k * 0.1, 0)
    this.rot('handR', k * 0.1 * S(t * 4), 0, 0)
  },
  wave(t, k) {
    this.arm('R', k * 0.35, k * 2.0, k * 0.5); this.rot('foreR', 0, 0, -k * 0.5 * S(t * 9))
    this.rot('head', 0, k * 0.1, k * 0.05)
  },
}
