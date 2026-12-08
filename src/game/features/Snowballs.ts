import { strike } from '../../render/Crowd'
import type { Prisoner } from '../../npc/Prisoner'
import type { Body } from '../../render/Crowd'
import type { Game } from '../Game'

/** When in the throw the snowball leaves the hand (see People.throwing). */
export const RELEASE = 0.95
/** The whole throw, scoop to follow-through. */
export const THROW_TIME = 1.45
const G = 9.8

/** A prisoner, or you. */
type Who = Prisoner | 'player'

interface Flight {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  by: Who
  at: Who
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
  private winding: { by: Who; at: Who; t: number; sure?: boolean }[] = []
  private next = 3
  /** Hits so far (for the scenarios). */
  hits = 0
  /** Snowballs of yours that landed. */
  playerHits = 0
  thrown = 0

  constructor(private readonly game: Game) {}

  private body(w: Who): Body {
    return w === 'player' ? this.game.player.body : w.body
  }

  /** Up and about: not out cold, not in a scrap, not in cuffs. */
  private able(w: Who): boolean {
    return w === 'player' ? !this.game.over : w.ko <= 0 && !w.fighting && w.cuffed <= 0
  }

  /** Snow to throw, and you free to throw it. */
  get playerCan(): boolean {
    const g = this.game
    return g.snowLying > 0.5 && g.player.zone === 'yard' && !g.clock.locked && !g.player.inVent && g.player.body.throwT == null && g.basketball.held !== 'player'
  }

  /** Whoever is in front of you a few strides off, for R. */
  playerMark(): Prisoner | null {
    const b = this.game.player.body
    let best: Prisoner | null = null
    let score = Infinity
    for (const o of this.game.prisoners) {
      if (!this.able(o) || !o.body.visible) continue
      const dx = o.body.x - b.x
      const dz = o.body.z - b.z
      const d = Math.hypot(dx, dz)
      if (d < 2 || d > 11) continue
      const ahead = (dx * Math.sin(b.yaw) + dz * Math.cos(b.yaw)) / d
      if (ahead < 0.7) continue
      if (d * (2 - ahead) < score) {
        score = d * (2 - ahead)
        best = o
      }
    }
    return best
  }

  private free(p: Prisoner): boolean {
    const b = p.body
    return p.ko <= 0 && !p.fighting && p.cuffed <= 0 && (b.pose === 'stand' || b.pose === 'talk') && b.speed < 0.2 && b.visible && b.throwT == null && this.game.grid.zoneAtWorld(b.x, b.z) === 'yard'
  }

  /** Starts a throw: they turn to face their mark and stoop for the snow
   *  (`sure`: it will not go wide). */
  throwAt(by: Who, at: Who, sure = false): void {
    const b = this.body(by)
    const t = this.body(at)
    b.throwT = 0
    b.yaw = Math.atan2(t.x - b.x, t.z - b.z)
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
      const b = this.body(w.by)
      const was = w.t
      w.t += delta
      if (!this.able(w.by) || (b.pose !== 'stand' && b.pose !== 'talk')) {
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
      const t = this.body(f.at)
      // Small steps, so a quick throw cannot pass clean through someone.
      const steps = Math.max(1, Math.ceil(delta / 0.01))
      let hit = false
      for (let k = 0; k < steps && !hit && f.y > 0.05; k++) {
        const dt = delta / steps
        f.vy -= G * dt
        f.x += f.vx * dt
        f.y += f.vy * dt
        f.z += f.vz * dt
        hit = Math.hypot(f.x - t.x, f.z - t.z) < 0.42 && f.y > 0.3 && f.y < 1.9 && this.able(f.at)
      }
      if (hit || f.y <= 0.05) {
        g.dynamic.splat(f.x, Math.max(0.08, f.y), f.z, hit ? 1 : 0.6)
        if (hit) {
          this.hits++
          if (f.by === 'player' && ++this.playerHits === 5) g.achieve('snowball')
          strike(t, this.body(f.by), 0.3)
          t.snowy = 6
          if (f.at === 'player') g.toast(['Snow down your collar.', 'Right in the ear. Cold.', 'Splat. Everyone saw that.'][Math.floor(g.rng() * 3)], 'neutral')
          else if (g.rng() < 0.4 || f.by === 'player') g.say(t, ['Oi!', 'Right, you!', 'Down my neck!', "That's it, you're getting it.", 'Ha! Missed. No, wait.'][Math.floor(g.rng() * 5)], 1.8)
          // Payback, after a moment to scoop some up: always, if it was you.
          const target = f.at
          if (target !== 'player' && (f.by === 'player' ? g.rng() < 0.85 : g.rng() < 0.55) && this.free(target)) {
            const back = this.body(f.by)
            target.body.yaw = Math.atan2(back.x - t.x, back.z - t.z)
            target.body.throwT = 0
            this.winding.push({ by: target, at: f.by, t: -0.6 - g.rng() * 0.6 })
          }
        }
        this.flying.splice(i, 1)
      }
    }
    g.dynamic.drawSnowballs(this.flying)
  }

  /** Let go: aimed where the mark will be, a little off now and then. */
  private release(by: Who, at: Who, sure = false): void {
    const g = this.game
    const b = this.body(by)
    const x = b.x + Math.sin(b.yaw) * 0.35 + Math.cos(b.yaw) * 0.25
    const z = b.z + Math.cos(b.yaw) * 0.35 - Math.sin(b.yaw) * 0.25
    const y = 1.75 * b.height
    const tb = this.body(at)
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
