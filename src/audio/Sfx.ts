/**
 * Synthesised sound, no files: a two-tone alarm, metal clanks for the ducts
 * and doors, a thump for a punch, a buzzer for the gates. WebAudio only
 * starts after a user gesture, so `unlock` is called from the title screen.
 */
import { type Scene, Soundscape, type Volumes, readVolumes } from './Soundscape'
import { cosmetic } from '../core/random'

export type Sound = 'clank' | 'fight' | 'throw' | 'alarm' | 'shout' | 'buzz' | 'caught' | 'good' | 'bounce'

/** How a footfall sounds on each kind of ground. */
const STEP = {
  floor: { freq: 520, q: 1.4, loud: 0.65, decay: 0.07 },
  tarmac: { freq: 1400, q: 0.9, loud: 0.5, decay: 0.09 },
  snow: { freq: 2300, q: 0.7, loud: 0.42, decay: 0.05 },
  wet: { freq: 3200, q: 0.55, loud: 0.55, decay: 0.12 },
  /** A tool biting into concrete and grit: bright, short, scratchy. */
  grit: { freq: 2600, q: 1.1, loud: 0.6, decay: 0.08 },
}

export class Sfx {
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  private siren: { osc: OscillatorNode; gain: GainNode } | null = null
  private last = new Map<Sound, number>()
  private soundscape: Soundscape | null = null
  private volumes: Volumes = readVolumes()
  private noise: AudioBuffer | null = null
  private lastStep = 0

  unlock(): void {
    if (this.ctx) return
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return
    this.ctx = new Ctor()
    this.master = this.ctx.createGain()
    this.master.gain.value = 0.35 * this.volumes.effects
    this.master.connect(this.ctx.destination)
    this.soundscape = new Soundscape(this.ctx, this.ctx.destination, this.volumes)
  }

  /**
   * A footstep: a short burst of filtered noise, the heel then the toe. Soft
   * soles on lino are a dull pat; outside on tarmac and grit, brighter and
   * scuffier. Each one is a little different in pitch and weight.
   */
  /**
   * A footfall: heel then toe, from filtered noise. What is underfoot sets
   * the sound: a dull knock on lino, a scuff on tarmac, a soft crunch in
   * snow (a little burst of grains, held longer) or a slap on wet ground.
   */
  step(volume: number, ground: keyof typeof STEP): void {
    const ctx = this.ctx
    if (!ctx || !this.master || volume < 0.02) return
    const now = ctx.currentTime
    if (now - this.lastStep < 0.045) return
    this.lastStep = now
    if (!this.noise) {
      const len = Math.floor(ctx.sampleRate * 0.25)
      this.noise = ctx.createBuffer(1, len, ctx.sampleRate)
      const d = this.noise.getChannelData(0)
      let brown = 0
      for (let i = 0; i < len; i++) {
        brown = (brown + (cosmetic() * 2 - 1) * 0.12) * 0.985
        d[i] = brown * 3 + (cosmetic() * 2 - 1) * 0.25
      }
    }
    const kind = STEP[ground]
    const parts: [number, number][] = [[0, 1], [0.035 + cosmetic() * 0.02, 0.45]]
    // Snow crunches: the weight settles through it in a few small bursts.
    if (ground === 'snow' || ground === 'grit') for (let k = 0; k < 3; k++) parts.push([0.05 + k * 0.03 + cosmetic() * 0.02, 0.35 - k * 0.08])
    for (const [delay, weight] of parts) {
      const src = ctx.createBufferSource()
      src.buffer = this.noise
      src.playbackRate.value = 0.85 + cosmetic() * 0.3
      const filter = ctx.createBiquadFilter()
      filter.type = 'bandpass'
      filter.frequency.value = kind.freq * (0.85 + cosmetic() * 0.3)
      filter.Q.value = kind.q
      const gain = ctx.createGain()
      const t = now + delay
      const peak = volume * weight * kind.loud
      gain.gain.setValueAtTime(0.0001, t)
      gain.gain.exponentialRampToValueAtTime(peak, t + 0.006)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + kind.decay)
      src.connect(filter).connect(gain).connect(this.master)
      src.start(t, cosmetic() * 0.15)
      src.stop(t + kind.decay + 0.03)
    }
  }

  /**
   * A small hard knock with a pitch to it: a celluloid ball on a bat or the
   * table (low, hollow), ivory on ivory (high, glassy). Two partials, the
   * upper one gone almost at once, and the pitch sags a touch as it rings.
   */
  tock(volume: number, pitch: number, ring = 0.07): void {
    const ctx = this.ctx
    if (!ctx || !this.master || volume < 0.02) return
    const now = ctx.currentTime
    const f = pitch * (0.94 + cosmetic() * 0.12)
    for (const [mult, weight, decay] of [[1, 1, ring], [2.76, 0.45, ring * 0.35]] as const) {
      const o = ctx.createOscillator()
      o.type = 'sine'
      o.frequency.setValueAtTime(f * mult, now)
      o.frequency.exponentialRampToValueAtTime(f * mult * 0.9, now + decay)
      const g = ctx.createGain()
      g.gain.setValueAtTime(0.0001, now)
      g.gain.exponentialRampToValueAtTime(volume * weight * 0.5, now + 0.002)
      g.gain.exponentialRampToValueAtTime(0.0001, now + decay)
      o.connect(g).connect(this.master)
      o.start(now)
      o.stop(now + decay + 0.02)
    }
  }

  /**
   * A radio keyed: the squelch tone, a hiss of static under the voice, and
   * the click of the button let go.
   */
  radio(volume: number, length = 1.6): void {
    const ctx = this.ctx
    if (!ctx || !this.master || volume < 0.02) return
    const now = ctx.currentTime
    // Squelch: a short high beep.
    const o = ctx.createOscillator()
    o.type = 'square'
    o.frequency.value = 1750
    const og = ctx.createGain()
    og.gain.setValueAtTime(0.0001, now)
    og.gain.exponentialRampToValueAtTime(0.09 * volume, now + 0.005)
    og.gain.exponentialRampToValueAtTime(0.0001, now + 0.09)
    o.connect(og).connect(this.master)
    o.start(now)
    o.stop(now + 0.1)
    // Static: band-passed noise, breathing a little as if under speech.
    const len = Math.floor(ctx.sampleRate * length)
    const buf = ctx.createBuffer(1, len, ctx.sampleRate)
    const d = buf.getChannelData(0)
    for (let i = 0; i < len; i++) d[i] = cosmetic() * 2 - 1
    const src = ctx.createBufferSource()
    src.buffer = buf
    const bp = ctx.createBiquadFilter()
    bp.type = 'bandpass'
    bp.frequency.value = 2200
    bp.Q.value = 0.8
    const g = ctx.createGain()
    const t0 = now + 0.08
    g.gain.setValueAtTime(0.0001, t0)
    g.gain.exponentialRampToValueAtTime(0.05 * volume, t0 + 0.03)
    for (let k = 1; k < 8; k++) g.gain.setValueAtTime((0.03 + cosmetic() * 0.035) * volume, t0 + (k / 8) * (length - 0.15))
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + length)
    src.connect(bp).connect(g).connect(this.master)
    src.start(t0)
    src.stop(t0 + length + 0.05)
    // The click as the button comes up.
    const c = ctx.createOscillator()
    c.type = 'square'
    c.frequency.value = 900
    const cg = ctx.createGain()
    const t1 = t0 + length
    cg.gain.setValueAtTime(0.0001, t1)
    cg.gain.exponentialRampToValueAtTime(0.07 * volume, t1 + 0.003)
    cg.gain.exponentialRampToValueAtTime(0.0001, t1 + 0.04)
    c.connect(cg).connect(this.master)
    c.start(t1)
    c.stop(t1 + 0.05)
  }

  /** Where you are and how it is going, for the ambience and the music. */
  scene(scene: Scene): void {
    this.soundscape?.update(scene)
  }

  setVolumes(v: Volumes): void {
    this.volumes = v
    if (this.ctx && this.master) this.master.gain.setTargetAtTime(0.35 * v.effects, this.ctx.currentTime, 0.05)
    this.soundscape?.setVolumes(v)
  }

  play(sound: Sound, volume = 1): void {
    const ctx = this.ctx
    if (!ctx || !this.master) return
    const now = ctx.currentTime
    // Rate-limit so a brawl is not a wall of noise.
    if ((this.last.get(sound) ?? -1) > now - 0.12) return
    this.last.set(sound, now)
    const gain = ctx.createGain()
    gain.connect(this.master)
    const env = (attack: number, decay: number, peak: number) => {
      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.exponentialRampToValueAtTime(peak * volume, now + attack)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + attack + decay)
    }
    switch (sound) {
      case 'clank': {
        for (const f of [420, 1130, 1870]) {
          const o = ctx.createOscillator()
          o.type = 'square'
          o.frequency.value = f * (0.9 + cosmetic() * 0.2)
          o.connect(gain)
          o.start(now)
          o.stop(now + 0.25)
        }
        env(0.004, 0.22, 0.12)
        break
      }
      case 'fight': {
        const o = ctx.createOscillator()
        o.type = 'sine'
        o.frequency.setValueAtTime(140, now)
        o.frequency.exponentialRampToValueAtTime(50, now + 0.15)
        o.connect(gain)
        o.start(now)
        o.stop(now + 0.2)
        env(0.005, 0.16, 0.6)
        break
      }
      case 'throw': {
        const o = ctx.createOscillator()
        o.type = 'triangle'
        o.frequency.setValueAtTime(900, now)
        o.frequency.exponentialRampToValueAtTime(300, now + 0.2)
        o.connect(gain)
        o.start(now)
        o.stop(now + 0.25)
        env(0.005, 0.2, 0.25)
        break
      }
      case 'buzz': {
        const o = ctx.createOscillator()
        o.type = 'sawtooth'
        o.frequency.value = 110
        o.connect(gain)
        o.start(now)
        o.stop(now + 0.45)
        env(0.01, 0.4, 0.18)
        break
      }
      case 'caught': {
        const o = ctx.createOscillator()
        o.type = 'square'
        o.frequency.setValueAtTime(330, now)
        o.frequency.setValueAtTime(220, now + 0.18)
        o.frequency.setValueAtTime(147, now + 0.36)
        o.connect(gain)
        o.start(now)
        o.stop(now + 0.7)
        env(0.01, 0.65, 0.25)
        break
      }
      case 'bounce': {
        // A basketball on tarmac: a short, low, rubbery thump.
        const o = ctx.createOscillator()
        o.type = 'sine'
        o.frequency.setValueAtTime(170, now)
        o.frequency.exponentialRampToValueAtTime(85, now + 0.09)
        o.connect(gain)
        o.start(now)
        o.stop(now + 0.14)
        env(0.004, 0.11, 0.9)
        break
      }
      case 'good': {
        const o = ctx.createOscillator()
        o.type = 'triangle'
        o.frequency.setValueAtTime(523, now)
        o.frequency.setValueAtTime(784, now + 0.09)
        o.connect(gain)
        o.start(now)
        o.stop(now + 0.3)
        env(0.01, 0.28, 0.25)
        break
      }
      default:
        break
    }
  }

  /** The prison alarm: a two-tone wail that runs while you are hunted. */
  setAlarm(on: boolean): void {
    const ctx = this.ctx
    if (!ctx || !this.master) return
    if (on && !this.siren) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      const lfo = ctx.createOscillator()
      const depth = ctx.createGain()
      osc.type = 'sawtooth'
      osc.frequency.value = 640
      lfo.frequency.value = 1.6
      lfo.type = 'square'
      depth.gain.value = 160
      lfo.connect(depth)
      depth.connect(osc.frequency)
      gain.gain.value = 0.05
      osc.connect(gain)
      gain.connect(this.master)
      osc.start()
      lfo.start()
      this.siren = { osc, gain }
    } else if (!on && this.siren) {
      const s = this.siren
      s.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.2)
      s.osc.stop(ctx.currentTime + 1)
      this.siren = null
    }
  }
}
