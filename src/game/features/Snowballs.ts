import { strike } from '../../render/Crowd'
import type { Prisoner } from '../../npc/Prisoner'
import type { Game } from '../Game'

/** When in the throw the snowball leaves the hand (see People.throwing). */
export const RELEASE = 0.95
/** The whole throw, scoop to follow-through. */
export const THROW_TIME = 1.45
const G = 9.8

interface Flight {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  by: Prisoner
  at: Prisoner
}

/**
 * Snowball fights in the yard. Once the snow has lain a while, someone
 * standing about stoops, scoops up a handful, packs it and lets fly at
 * somebody a few strides off. It flies on a real arc; a hit bursts into
 * powder and makes them flinch, a miss bursts on the ground. Now and then
 * whoever was hit throws one back.
 */
export class Snowballs {
  readonly flying: Flight[] = []
  /** Throws under way: who, at whom, how far in. */
  private winding: { by: Prisoner; at: Prisoner; t: number; sure?: boolean }[] = []
  private next = 3
  /** Hits so far (for the scenarios). */
  hits = 0
  thrown = 0

  constructor(private readonly game: Game) {}

  private free(p: Prisoner): boolean {
    const b = p.body
    return p.ko <= 0 && !p.fighting && p.cuffed <= 0 && (b.pose === 'stand' || b.pose === 'talk') && b.speed < 0.2 && b.visible && b.throwT == null && this.game.grid.zoneAtWorld(b.x, b.z) === 'yard'
  }

  /** Starts a throw: they turn to face their mark and stoop for the snow
   *  (`sure`: it will not go wide). */
  throwAt(by: Prisoner, at: Prisoner, sure = false): void {
    by.body.throwT = 0
    by.body.yaw = Math.atan2(at.body.x - by.body.x, at.body.z - by.body.z)
    this.winding.push({ by, at, t: 0, sure })
  }

  update(delta: number): void {
    const g = this.game
    const snowy = g.snowLying > 0.5 && g.clock.period === 'yard' && !g.clock.locked
    if (snowy) {
      this.next -= delta
      if (this.next <= 0) {
        this.next = 1.5 + g.rng() * 3
        const ready = g.prisoners.filter((p) => this.free(p))
        const by = ready[Math.floor(g.rng() * ready.length)]
        // Anyone in the yard a few strides off will do, walking or not.
        const range = (o: Prisoner) => Math.hypot(o.body.x - by.body.x, o.body.z - by.body.z)
        const at = by && g.prisoners.filter((o) => o !== by && o.ko <= 0 && o.cuffed <= 0 && o.body.visible && g.grid.zoneAtWorld(o.body.x, o.body.z) === 'yard' && range(o) > 3 && range(o) < 10)
        if (at?.length) this.throwAt(by, at[Math.floor(g.rng() * at.length)])
      }
    }
    // The throws: release at the top of the swing, or abandon it if they
    // are knocked about, wander off or the yard empties.
    for (let i = this.winding.length - 1; i >= 0; i--) {
      const w = this.winding[i]
      const b = w.by.body
      const was = w.t
      w.t += delta
      if (w.by.ko > 0 || w.by.fighting || (b.pose !== 'stand' && b.pose !== 'talk')) {
        b.throwT = undefined
        this.winding.splice(i, 1)
        continue
      }
      b.throwT = w.t
      if (was < RELEASE && w.t >= RELEASE) this.release(w.by, w.at, w.sure)
      if (w.t >= THROW_TIME) {
        b.throwT = undefined
        this.winding.splice(i, 1)
      }
    }
    // In the air.
    for (let i = this.flying.length - 1; i >= 0; i--) {
      const f = this.flying[i]
      const t = f.at.body
      // Small steps, so a quick throw cannot pass clean through someone.
      const steps = Math.max(1, Math.ceil(delta / 0.01))
      let hit = false
      for (let k = 0; k < steps && !hit && f.y > 0.05; k++) {
        const dt = delta / steps
        f.vy -= G * dt
        f.x += f.vx * dt
        f.y += f.vy * dt
        f.z += f.vz * dt
        hit = Math.hypot(f.x - t.x, f.z - t.z) < 0.42 && f.y > 0.3 && f.y < 1.9 && f.at.ko <= 0
      }
      if (hit || f.y <= 0.05) {
        g.dynamic.splat(f.x, Math.max(0.08, f.y), f.z, hit ? 1 : 0.6)
        if (hit) {
          this.hits++
          strike(t, f.by.body, 0.3)
          if (g.rng() < 0.4) g.say(t, ['Oi!', 'Right, you!', 'Down my neck!', "That's it, you're getting it.", 'Ha! Missed. No, wait.'][Math.floor(g.rng() * 5)], 1.8)
          // Payback, after a moment to scoop some up.
          if (g.rng() < 0.55 && this.free(f.at)) {
            const back = { by: f.at, at: f.by, t: -0.6 - g.rng() * 0.6 }
            f.at.body.yaw = Math.atan2(f.by.body.x - t.x, f.by.body.z - t.z)
            f.at.body.throwT = 0
            this.winding.push(back)
          }
        }
        this.flying.splice(i, 1)
      }
    }
    g.dynamic.drawSnowballs(this.flying)
  }

  /** Let go: aimed where the mark will be, a little off now and then. */
  private release(by: Prisoner, at: Prisoner, sure = false): void {
    const g = this.game
    const b = by.body
    const x = b.x + Math.sin(b.yaw) * 0.35 + Math.cos(b.yaw) * 0.25
    const z = b.z + Math.cos(b.yaw) * 0.35 - Math.sin(b.yaw) * 0.25
    const y = 1.75 * b.height
    const tb = at.body
    const d = Math.hypot(tb.x - x, tb.z - z)
    const t = 0.35 + d * 0.06
    const miss = !sure && g.rng() < 0.35 ? 0.45 + g.rng() * 0.5 : 0
    const ang = g.rng() * Math.PI * 2
    const tx = tb.x + Math.sin(tb.yaw) * tb.speed * t + Math.cos(ang) * miss
    const tz = tb.z + Math.cos(tb.yaw) * tb.speed * t + Math.sin(ang) * miss
    const ty = 1.2
    this.flying.push({ x, y, z, vx: (tx - x) / t, vy: (ty - y) / t + 0.5 * G * t, vz: (tz - z) / t, by, at })
    this.thrown++
    g.sounds.push({ sound: 'throw', volume: 0.25 })
  }
}
