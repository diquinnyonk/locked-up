import {
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  DoubleSide,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  Points,
  RingGeometry,
  ShaderMaterial,
  InstancedMesh,
  InstancedBufferAttribute,
  CircleGeometry,
  PlaneGeometry,
  SphereGeometry,
  TorusGeometry,
  Matrix4,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { HEX, color } from '../art/palette'
import { mergePainted, paint } from '../art/paint'
import { toon } from '../art/toonMaterial'
import { ball, box, cyl, cylX, ring } from '../art/shapes'
import { SOLID_LAYER } from '../render/CelPipeline'
import type { ItemId } from '../game/Items'
import { itemGeometry } from '../art/itemModels'
import { carParts } from '../art/vehicles'
import { type Door, type Grate, type Grid, TILE } from './Grid'
import { PERIMETER_H, WALL_H } from './Build'
import { cosmetic } from '../core/random'

/**
 * Everything in the prison that moves or changes: doors and gates, vent
 * grilles, the ducts (only drawn while you are in them), loose items, the
 * officers' sight cones, the getaway car, the signal flag and riot smoke.
 */
/** Rays per sight cone: most across the front, a few round the back. */
export const CONE_RAYS = 40
export const CONE_FRONT_RAYS = 28

function solid(geometry: BufferGeometry): Mesh {
  const m = new Mesh(geometry, toon(0xffffff, { tinted: true }))
  m.layers.enable(SOLID_LAYER)
  return m
}

interface DoorVisual {
  door: Door
  pivot: Object3D
  mode: 'swing' | 'slide'
  /** What is drawn: openness on a spring, and its speed. */
  shown: number
  vel: number
}

export interface LooseItem {
  id: ItemId
  x: number
  z: number
  mesh: Mesh
  zone: string
}

interface PoolBall {
  m: Mesh
  x: number
  z: number
  vx: number
  vz: number
  /** Seconds since it dropped into a pocket; -1 on the table. */
  sunk: number
}

const ROLL = new Vector3()

/** The pockets, as fractions of the cloth's half length and width. */
const POCKETS: [number, number][] = [[-1, -1], [0, -1], [1, -1], [-1, 1], [0, 1], [1, 1]]

/** Where the canteen Christmas tree stands. */
export const TREE = { x: (44.6 + 0.5) * TILE, z: (17.4 + 0.5) * TILE }

export class Dynamic {
  readonly group = new Group()
  private readonly doors: DoorVisual[] = []
  private readonly grates = new Map<Grate, { open: Mesh; shut: Mesh; sealed: Mesh }>()
  readonly ducts = new Group()
  readonly items: LooseItem[] = []
  /** Items on their way into someone's pockets, and how far along. */
  private readonly flying: { mesh: Mesh; t: number; x: number; y: number; z: number; to: { x: number; y: number; z: number } }[] = []
  /** Items falling to the floor, with their speed. */
  private readonly falling = new Map<Mesh, { vy: number; bounced: boolean; squash: number }>()
  private readonly itemGroup = new Group()
  private readonly cones: Mesh[] = []
  private readonly coneGroup = new Group()
  readonly car = new Group()
  readonly flag = new Group()
  readonly smoke = new Group()
  readonly marker: Mesh
  private time = 0

  constructor(private readonly grid: Grid) {
    this.group.add(this.ducts, this.itemGroup, this.coneGroup, this.car, this.flag, this.smoke)
    for (const door of grid.doors) this.buildDoor(door)
    for (const g of grid.grates) this.buildGrate(g)
    this.buildDucts()
    this.buildCar()
    this.buildFlag()
    this.buildSmoke()

    const chevron = new ConeGeometry(0.28, 0.5, 4)
    chevron.rotateX(Math.PI)
    this.marker = new Mesh(chevron, new MeshBasicMaterial({ color: color(HEX.player), depthTest: false, transparent: true }))
    this.marker.renderOrder = 10
    this.group.add(this.marker)
    this.chevron = chevron
  }

  private chevron: ConeGeometry

  /**
   * The gym's punchbag hangs from its frame on a short chain and swings:
   * a damped pendulum in two directions, kicked by each punch that lands
   * (a beat after the swing starts, when the fist gets there), with a
   * little twist so it never moves quite straight.
   */
  private bag: { pivot: Object3D; x: number; z: number; ax: number; az: number; vx: number; vz: number; spin: number; vs: number; due: { t: number; fx: number; fz: number }[] } | null = null

  setPunchbag(x: number, z: number): void {
    const pivot = new Object3D()
    pivot.position.set(x, 2.35, z)
    const hang = solid(
      mergePainted([
        cyl(0.012, 0.012, 0.3, { x: 0, y: -0.33, z: 0 }, HEX.metal, 6),
        cyl(0.06, 0.25, 0.08, { x: 0, y: -0.4, z: 0 }, HEX.ink, 16),
        cyl(0.25, 0.25, 1.0, { x: 0, y: -1.42, z: 0 }, HEX.punchbag, 16),
        cyl(0.255, 0.255, 0.06, { x: 0, y: -1.0, z: 0 }, HEX.ink, 16),
        cyl(0.25, 0.2, 0.08, { x: 0, y: -1.5, z: 0 }, HEX.ink, 16),
      ]),
    )
    pivot.add(hang)
    this.group.add(pivot)
    this.bag = { pivot, x, z, ax: 0, az: 0, vx: 0, vz: 0, spin: 0, vs: 0, due: [] }
  }

  /**
   * The pool table's balls: a white and five more on the cloth. A shot
   * sends the white at one of the others; they knock each other about,
   * come off the cushions losing a little each time, and roll to a stop.
   */
  private pool: { x: number; z: number; balls: PoolBall[]; rack: number } | null = null
  /** Balls dropped into a pocket since last asked (for the sound), and how
   *  many of them came off the player's own shots. */
  pots = 0
  playerPots = 0
  private shotBy: 'player' | 'other' | null = null

  setPoolTable(x: number, z: number): void {
    // Bright, and not outlined: at this size an outline is most of the ball.
    const hexes = [HEX.paper, HEX.clothesRed, HEX.clothesYellow, HEX.bookBlue, HEX.clothesRed, HEX.clothesYellow]
    const balls = hexes.map((hex, i) => {
      // A spot on each side (the number circle; a red dot on the white), so
      // you can see them roll.
      const spot = i === 0 ? HEX.clothesRed : HEX.paper
      const sr = i === 0 ? 0.025 : 0.045
      const m = new Mesh(
        mergePainted([
          ball(0.1, { x: 0, y: 0, z: 0 }, hex),
          ball(sr, { x: 0, y: 0, z: 0.086 }, spot, 1, 1, 0.4),
          ball(sr, { x: 0, y: 0, z: -0.086 }, spot, 1, 1, 0.4),
        ]),
        toon(0xffffff, { tinted: true }),
      )
      m.rotation.set(cosmetic() * 6, cosmetic() * 6, cosmetic() * 6)
      this.group.add(m)
      return { m, x: 0, z: 0, vx: 0, vz: 0, sunk: -1 }
    })
    // The six pockets, dark holes at the corners and the middle of each side.
    const holes = POCKETS.map(([px, pz]) => cyl(0.13, 0.13, 0.012, { x: x + px * 1.86, y: 0.861, z: z + pz * 0.96 }, HEX.ink, 14))
    this.group.add(solid(mergePainted(holes)))
    this.pool = { x, z, balls, rack: 0 }
    this.rackUp()
  }

  /** Sets the balls out again: the white at one end, the rest in a little
   *  triangle at the other. */
  private rackUp(): void {
    const t = this.pool
    if (!t) return
    const spots = [[-0.95, 0], [0.7, 0], [0.88, -0.105], [0.88, 0.105], [1.06, -0.21], [1.06, 0]]
    t.balls.forEach((b, i) => {
      b.x = t.x + spots[i][0]
      b.z = t.z + spots[i][1]
      b.vx = b.vz = 0
      b.sunk = -1
      b.m.visible = true
      b.m.position.set(b.x, 0.96, b.z)
    })
  }

  /**
   * A player at (x, z), facing yaw, plays their shot. The white goes at the
   * ball most nearly in line with where they face (with a little error);
   * from anyone else, at one of them at random. True if it was at this table.
   */
  shoot(x: number, z: number, player = false, yaw = 0): boolean {
    const t = this.pool
    if (!t || Math.abs(x - t.x) > 3.2 || Math.abs(z - t.z) > 2.4) return false
    const cue = t.balls[0]
    if (cue.sunk >= 0) {
      cue.sunk = -1
      cue.m.visible = true
      cue.x = t.x - 0.95
      cue.z = t.z
    }
    const left = t.balls.slice(1).filter((b) => b.sunk < 0)
    if (!left.length) return false
    let target = left[Math.floor(cosmetic() * left.length)]
    let aimX = target.x
    let aimZ = target.z
    let cut = 0.6
    if (player) {
      const plan = this.planPot(yaw)
      if (plan) ({ target, aimX, aimZ, cut } = plan)
    }
    // A little error in every shot; more from the regulars, who are not trying.
    // Thin cuts are harder: the error grows as the cut does.
    const ang = Math.atan2(aimX - cue.x, aimZ - cue.z) + (cosmetic() - 0.5) * (player ? 0.025 + (1 - cut) * 0.13 : 0.12)
    const v = player ? 3.0 + cosmetic() * 0.8 : 2.4 + cosmetic() * 1.6
    cue.vx = Math.sin(ang) * v
    cue.vz = Math.cos(ang) * v
    this.shotBy = player ? 'player' : 'other'
    return true
  }

  /**
   * The pot that best suits someone facing yaw: of every ball and pocket,
   * the one whose shot lines up best with where they face and has the
   * straightest cut. The white goes at the ghost ball, the spot that sends
   * the target at the pocket. Null with nothing on.
   */
  private planPot(yaw: number): { target: PoolBall; aimX: number; aimZ: number; cut: number } | null {
    const t = this.pool
    if (!t) return null
    const cue = t.balls[0]
    const cx0 = cue.sunk >= 0 ? t.x - 0.95 : cue.x
    const cz0 = cue.sunk >= 0 ? t.z : cue.z
    const fx = Math.sin(yaw)
    const fz = Math.cos(yaw)
    let best = -Infinity
    let out: { target: PoolBall; aimX: number; aimZ: number; cut: number } | null = null
    for (const b of t.balls.slice(1)) {
      if (b.sunk >= 0) continue
      for (const [px, pz] of POCKETS) {
        const kx = t.x + px * 1.82 - b.x
        const kz = t.z + pz * 0.92 - b.z
        const kd = Math.hypot(kx, kz) || 1
        const gx = b.x - (kx / kd) * 0.2
        const gz = b.z - (kz / kd) * 0.2
        const cx = gx - cx0
        const cz = gz - cz0
        const cd = Math.hypot(cx, cz) || 1
        const cut = (cx * kx + cz * kz) / (cd * kd)
        if (cut < 0.35) continue
        const score = ((cx * fx + cz * fz) / cd) * 1.2 + cut - kd * 0.15 - cd * 0.1
        if (score > best) {
          best = score
          out = { target: b, aimX: gx, aimZ: gz, cut }
        }
      }
    }
    return out
  }

  /** A faint line from the white to where it will strike, while lining up. */
  private guide: Mesh | null = null

  aimGuide(yaw: number | null): void {
    const t = this.pool
    if (!t) return
    if (!this.guide) {
      this.guide = new Mesh(new PlaneGeometry(1, 0.025).rotateX(-Math.PI / 2).translate(0.5, 0, 0), new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45, depthWrite: false }))
      this.group.add(this.guide)
    }
    const plan = yaw == null ? null : this.planPot(yaw)
    this.guide.visible = !!plan
    if (!plan) return
    const cue = t.balls[0]
    const x0 = cue.sunk >= 0 ? t.x - 0.95 : cue.x
    const z0 = cue.sunk >= 0 ? t.z : cue.z
    const dx = plan.aimX - x0
    const dz = plan.aimZ - z0
    this.guide.position.set(x0, 0.866, z0)
    this.guide.rotation.set(0, Math.atan2(-dz, dx), 0)
    this.guide.scale.set(Math.hypot(dx, dz), 1, 1)
  }

  /**
   * Where the eye goes at the pool table: the fastest ball rolling, or the
   * white when all are still. False with no table.
   */
  poolWatch(out: { x: number; y: number; z: number }): boolean {
    const t = this.pool
    if (!t) return false
    let best = t.balls[0]
    let fast = 0.05
    for (const b of t.balls) {
      if (b.sunk >= 0) continue
      const v = Math.hypot(b.vx, b.vz)
      if (v > fast) {
        fast = v
        best = b
      }
    }
    out.x = best.x
    out.y = 0.96
    out.z = best.z
    return true
  }

  /** Where the table-tennis ball is, if a rally is on. */
  pingWatch(out: { x: number; y: number; z: number }): boolean {
    const b = this.pingBall
    if (!b || !b.visible) return false
    out.x = b.position.x
    out.y = b.position.y
    out.z = b.position.z
    return true
  }

  /** Clicks of ball on ball since last asked (for the sound). */
  clicks = 0

  private rollBalls(delta: number): void {
    const t = this.pool
    if (!t) return
    const r = 0.1
    const hx = 1.9 - r
    const hz = 1.0 - r
    const steps = 3
    const h = Math.min(delta, 1 / 20) / steps
    for (let s = 0; s < steps; s++) {
      for (const b of t.balls) {
        if (b.sunk >= 0) continue
        // Rolling resistance and a little slide: they slow, then stop.
        const sp = Math.hypot(b.vx, b.vz)
        if (sp > 0) {
          const slow = Math.max(0, sp - (0.25 + sp * 0.45) * h) / sp
          b.vx *= slow
          b.vz *= slow
        }
        b.x += b.vx * h
        b.z += b.vz * h
        // Into a pocket: it drops, and is out of play.
        if (POCKETS.some(([px, pz]) => Math.hypot(b.x - (t.x + px * 1.82), b.z - (t.z + pz * 0.92)) < (px === 0 ? 0.14 : 0.17))) {
          b.sunk = 0
          b.vx *= 0.3
          b.vz *= 0.3
          this.pots++
          if (this.shotBy === 'player' && b !== t.balls[0]) this.playerPots++
          continue
        }
        if (Math.abs(b.x - t.x) > hx) {
          b.x = t.x + Math.sign(b.x - t.x) * hx
          b.vx *= -0.75
        }
        if (Math.abs(b.z - t.z) > hz) {
          b.z = t.z + Math.sign(b.z - t.z) * hz
          b.vz *= -0.75
        }
      }
      // Ball on ball: equal masses, so along the line of centres they swap.
      for (let i = 0; i < t.balls.length; i++)
        for (let j = i + 1; j < t.balls.length; j++) {
          const a = t.balls[i]
          const c = t.balls[j]
          if (a.sunk >= 0 || c.sunk >= 0) continue
          const dx = c.x - a.x
          const dz = c.z - a.z
          const d2 = dx * dx + dz * dz
          if (d2 >= 4 * r * r || d2 < 1e-9) continue
          const d = Math.sqrt(d2)
          const nx = dx / d
          const nz = dz / d
          const push = (2 * r - d) / 2
          a.x -= nx * push
          a.z -= nz * push
          c.x += nx * push
          c.z += nz * push
          const rel = (a.vx - c.vx) * nx + (a.vz - c.vz) * nz
          if (rel <= 0) continue
          const k = rel * 0.96
          a.vx -= k * nx
          a.vz -= k * nz
          c.vx += k * nx
          c.vz += k * nz
          if (rel > 0.3) this.clicks++
        }
    }
    let moving = false
    for (const b of t.balls) {
      if (b.sunk >= 0) {
        // Dropping through the pocket and out of sight.
        b.sunk += delta
        b.x += b.vx * delta
        b.z += b.vz * delta
        b.m.position.set(b.x, 0.96 - b.sunk * b.sunk * 12, b.z)
        b.m.visible = b.sunk < 0.25
        continue
      }
      if (b.vx || b.vz) moving = true
      // Rolling: turned about the axis across its path by the distance over the radius.
      const mx = b.x - b.m.position.x
      const mz = b.z - b.m.position.z
      const dist = Math.hypot(mx, mz)
      if (dist > 1e-5 && dist < 0.5) b.m.rotateOnWorldAxis(ROLL.set(mz / dist, 0, -mx / dist), dist / 0.1)
      b.m.position.set(b.x, 0.96, b.z)
    }
    if (!moving) this.shotBy = null
    // Cleared: a moment's pause, then racked up again.
    if (!moving && t.balls.slice(1).every((b) => b.sunk >= 0)) {
      t.rack += delta
      if (t.rack > 2.5) {
        t.rack = 0
        this.rackUp()
      }
    } else t.rack = 0
  }

  /**
   * Table tennis: the ball goes end to end in an arc, bouncing once on the
   * far half each way; `rally` places it (0..2: out from the west end and
   * back), or hides it with no rally on.
   */
  private pingBall: Mesh | null = null
  private pingShadow: Mesh | null = null
  private pingAt = { x: 0, z: 0 }

  setPingTable(x: number, z: number): void {
    this.pingAt = { x, z }
    this.pingBall = new Mesh(mergePainted([ball(0.035, { x: 0, y: 0, z: 0 }, HEX.paper)]), toon(0xffffff, { tinted: true }))
    this.pingBall.visible = false
    this.group.add(this.pingBall)
    // Its shadow on the table: where the ball will land, as a player reads it.
    const shadow = new Mesh(new CircleGeometry(0.045, 12), new MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false }))
    shadow.rotation.x = -Math.PI / 2
    shadow.visible = false
    this.group.add(shadow)
    this.pingShadow = shadow
  }

  /** Knocks of the table-tennis ball since last asked: on a bat, on the table. */
  pings = { bat: 0, table: 0 }
  private lastU = -1

  /** A missed ball, carrying on past the end and down onto the floor. */
  private dead: { vx: number; vy: number; vz: number } | null = null

  /** The ball goes past the bat at the end it was heading for (dir -1 west,
   *  1 east), off the table and onto the floor, where it bounces and rolls. */
  missBall(dir: number): void {
    const b = this.pingBall
    if (!b || !b.visible) return
    b.position.x = this.pingAt.x + dir * 1.75
    this.dead = { vx: dir * 3.6, vy: 0.4, vz: (cosmetic() - 0.5) * 1.2 }
  }

  private dropBall(delta: number): void {
    const d = this.dead
    const b = this.pingBall
    if (!d || !b || !b.visible) return
    const dt = Math.min(delta, 1 / 30)
    d.vy -= 9.8 * dt
    // Off the walls: whichever way would take it into one turns back.
    const open = (x: number, z: number) => this.grid.passable(Math.floor(x / TILE), Math.floor(z / TILE))
    const nx = b.position.x + d.vx * dt
    const nz = b.position.z + d.vz * dt
    if (!open(nx, b.position.z)) d.vx *= -0.6
    else b.position.x = nx
    if (!open(b.position.x, nz)) d.vz *= -0.6
    else b.position.z = nz
    b.position.y += d.vy * dt
    // And off the furniture, below the height of a table top.
    if (b.position.y < 0.8) {
      const pos = { x: b.position.x, z: b.position.z }
      this.grid.pushOutOfProps(pos, 0.035)
      const px = pos.x - b.position.x
      const pz = pos.z - b.position.z
      const pd = Math.hypot(px, pz)
      if (pd > 1e-5) {
        const ux = px / pd
        const uz = pz / pd
        const into = d.vx * ux + d.vz * uz
        if (into < 0) {
          d.vx -= 1.6 * into * ux
          d.vz -= 1.6 * into * uz
        }
        b.position.x = pos.x
        b.position.z = pos.z
      }
    }
    const r = 0.035
    if (b.position.y < r) {
      b.position.y = r
      // A light ball: a lively bounce, then it skitters away.
      if (Math.abs(d.vy) > 0.4) this.pings.table++
      d.vy = Math.abs(d.vy) * 0.62
      d.vx *= 0.85
      d.vz *= 0.85
      if (d.vy < 0.3) d.vy = 0
    }
    if (d.vy === 0 && b.position.y <= r) {
      const k = Math.exp(-dt * 1.8)
      d.vx *= k
      d.vz *= k
    }
    const sh = this.pingShadow
    if (sh) {
      sh.position.set(b.position.x, 0.014, b.position.z)
      const lift = b.position.y
      sh.scale.setScalar(1 + lift * 0.8)
      ;(sh.material as MeshBasicMaterial).opacity = Math.max(0.08, 0.4 - lift * 0.35)
    }
  }

  /** Places the ball for a rally phase; null takes it away (keepDead: a
   *  missed ball still rolling stays where it is). */
  rally(phase: number | null, drift: number, keepDead = false): void {
    const b = this.pingBall
    if (!b) return
    if (phase == null && keepDead && this.dead) return
    if (phase != null || !keepDead) this.dead = null
    b.visible = phase != null
    if (this.pingShadow) this.pingShadow.visible = phase != null
    if (phase == null) {
      this.lastU = -1
      return
    }
    const out = phase < 1
    const u = out ? phase : phase - 1
    if (this.lastU >= 0) {
      if (u < this.lastU) this.pings.bat++
      else if (this.lastU < 0.7 && u >= 0.7) this.pings.table++
    }
    this.lastU = u
    // From bat to bat: 1.75 either side of the net, a bounce at 70% of the way.
    const from = out ? -1.75 : 1.75
    const x = this.pingAt.x + from + (-from * 2) * u
    const top = 0.86 + 0.035
    let y: number
    if (u < 0.7) {
      const a = u / 0.7
      y = 1.0 * (1 - a) + top * a + 4 * 0.22 * a * (1 - a)
    } else {
      const a = (u - 0.7) / 0.3
      y = top * (1 - a) + 1.0 * a + 4 * 0.1 * a * (1 - a)
    }
    b.position.set(x, y, this.pingAt.z + Math.sin(phase * Math.PI) * drift)
    const sh = this.pingShadow
    if (sh) {
      // On the top over the table, on the floor past its ends; softer the higher the ball.
      const over = Math.abs(x - this.pingAt.x) < 1.37
      const ground = over ? top - 0.03 : 0.01
      sh.position.set(x, ground + 0.004, b.position.z)
      const lift = y - ground
      sh.scale.setScalar(1 + lift * 0.8)
      ;(sh.material as MeshBasicMaterial).opacity = Math.max(0.08, 0.4 - lift * 0.35)
    }
  }

  /** The treadmill's belt: slats that run back under the runner's feet. */
  private belt: { slats: Mesh[]; z: number; shift: number; speed: number } | null = null

  setTreadmill(x: number, z: number): void {
    const g = mergePainted([box(0.66, 0.012, 0.06, { x: 0, y: 0, z: 0 }, HEX.steelDark)])
    const slats: Mesh[] = []
    for (let i = 0; i < 8; i++) {
      const m = solid(g)
      m.position.set(x, 0.2, z)
      this.group.add(m)
      slats.push(m)
    }
    this.belt = { slats, z, shift: 0, speed: 0 }
  }

  /** How fast the belt runs now (the runner's pace; 0 when empty). */
  setTreadmillSpeed(v: number): void {
    if (this.belt) this.belt.speed = v
  }

  private runBelt(delta: number): void {
    const b = this.belt
    if (!b) return
    const len = 1.6
    b.shift = (b.shift + b.speed * delta) % len
    b.slats.forEach((m, i) => {
      m.position.z = b.z - len / 2 + ((i * len) / b.slats.length + b.shift) % len
    })
  }

  /** Someone threw a punch at (x, z), facing yaw: if it reaches the bag,
   *  the bag takes it shortly. Returns true if it will land. */
  strike(x: number, z: number, yaw: number): boolean {
    const b = this.bag
    if (!b) return false
    const dx = b.x - x
    const dz = b.z - z
    const d = Math.hypot(dx, dz)
    if (d > 1.3 || (Math.sin(yaw) * dx + Math.cos(yaw) * dz) / (d || 1) < 0.5) return false
    b.due.push({ t: 0.24, fx: Math.sin(yaw), fz: Math.cos(yaw) })
    return true
  }

  private swingBag(delta: number): void {
    const b = this.bag
    if (!b) return
    for (let i = b.due.length - 1; i >= 0; i--) {
      const h = b.due[i]
      h.t -= delta
      if (h.t > 0) continue
      const kick = 0.75 + cosmetic() * 0.35
      // Rotating about x by +a swings the bottom towards -z; about z, towards +x.
      b.vx -= h.fz * kick
      b.vz += h.fx * kick
      b.vs += (cosmetic() - 0.5) * 1.6
      b.due.splice(i, 1)
    }
    // A pendulum about a metre and a half long, losing its swing slowly.
    const dt = Math.min(delta, 1 / 30)
    const k = 6.5
    const damp = 1.6
    b.vx += (-k * b.ax - damp * b.vx) * dt
    b.vz += (-k * b.az - damp * b.vz) * dt
    b.ax += b.vx * dt
    b.az += b.vz * dt
    b.vs += (-4 * b.spin - 1.2 * b.vs) * dt
    b.spin += b.vs * dt
    b.pivot.rotation.set(b.ax, b.spin, b.az)
  }
  private readonly beacons: Mesh[] = []

  /** Smaller chevrons over Keith and over whatever your jobs need. */
  setBeacons(list: { x: number; z: number; hex: number }[]): void {
    while (this.beacons.length < list.length) {
      const m = new Mesh(this.chevron, new MeshBasicMaterial({ depthTest: false, transparent: true, opacity: 0.9 }))
      m.renderOrder = 10
      m.scale.setScalar(0.75)
      this.beacons.push(m)
      this.group.add(m)
    }
    this.beacons.forEach((m, i) => {
      const b = list[i]
      m.visible = !!b
      if (!b) return
      ;(m.material as MeshBasicMaterial).color.copy(color(b.hex))
      m.position.set(b.x, 2.7 + Math.sin(this.time * 3 + i) * 0.08, b.z)
    })
  }

  private buildDoor(door: Door): void {
    const holder = new Group()
    holder.position.set((door.tx + 0.5) * TILE, 0, (door.ty + 0.5) * TILE)
    if (door.axis === 'y') holder.rotation.y = Math.PI / 2
    const pivot = new Group()
    holder.add(pivot)
    const parts: BufferGeometry[] = []
    let mode: 'swing' | 'slide' = 'swing'
    const w = TILE
    // Frame (fixed), shared by all.
    const frame: BufferGeometry[] = [
      box(0.16, WALL_H, 0.5, { x: -w / 2 + 0.08, y: 0, z: 0 }, HEX.steelDark),
      box(0.16, WALL_H, 0.5, { x: w / 2 - 0.08, y: 0, z: 0 }, HEX.steelDark),
      box(w, 0.4, 0.5, { x: 0, y: WALL_H - 0.4, z: 0 }, HEX.steelDark),
    ]
    const leaf = w - 0.3
    switch (door.kind) {
      case 'cell':
        pivot.position.x = -leaf / 2
        parts.push(box(leaf, 2.1, 0.14, { x: leaf / 2, y: 0, z: 0 }, HEX.doorBlue))
        parts.push(box(0.5, 0.3, 0.16, { x: leaf / 2, y: 1.35, z: 0 }, HEX.ink))
        parts.push(box(0.12, 0.12, 0.22, { x: leaf - 0.25, y: 1.0, z: 0 }, HEX.metal))
        break
      case 'room':
        pivot.position.x = -leaf / 2
        parts.push(box(leaf, 2.1, 0.1, { x: leaf / 2, y: 0, z: 0 }, HEX.wallGreen))
        parts.push(box(0.8, 0.6, 0.12, { x: leaf / 2, y: 1.2, z: 0 }, HEX.window))
        break
      case 'secure':
        pivot.position.x = -leaf / 2
        parts.push(box(leaf, 2.2, 0.16, { x: leaf / 2, y: 0, z: 0 }, HEX.doorRed))
        parts.push(box(leaf, 0.12, 0.18, { x: leaf / 2, y: 1.6, z: 0 }, HEX.gateYellow))
        break
      case 'gate':
      case 'perimeter': {
        mode = 'slide'
        const h = door.kind === 'perimeter' ? PERIMETER_H - 0.4 : WALL_H - 0.4
        if (door.kind === 'perimeter') frame.push(box(w, 0.6, 0.6, { x: 0, y: PERIMETER_H - 0.6, z: 0 }, HEX.steelDark), box(0.2, PERIMETER_H, 0.6, { x: -w / 2 + 0.1, y: 0, z: 0 }, HEX.steelDark), box(0.2, PERIMETER_H, 0.6, { x: w / 2 - 0.1, y: 0, z: 0 }, HEX.steelDark))
        for (let i = 0; i < 7; i++) parts.push(box(0.07, h, 0.07, { x: -leaf / 2 + 0.1 + i * ((leaf - 0.2) / 6), y: 0, z: 0 }, HEX.gateYellow))
        for (const y of [0.15, h * 0.5, h - 0.15]) parts.push(box(leaf, 0.1, 0.1, { x: 0, y, z: 0 }, HEX.gateYellow))
        break
      }
    }
    holder.add(solid(mergePainted(frame)))
    pivot.add(solid(mergePainted(parts)))
    this.group.add(holder)
    this.doors.push({ door, pivot, mode, shown: door.openness, vel: 0 })
  }

  private buildGrate(g: Grate): void {
    const x = (g.tx + 0.5) * TILE
    const z = (g.ty + 0.5) * TILE
    const grille: BufferGeometry[] = [box(1.0, 0.04, 1.0, { x, y: 0.01, z }, HEX.vent)]
    for (let i = 0; i < 5; i++) grille.push(box(0.9, 0.05, 0.06, { x, y: 0.03, z: z - 0.36 + i * 0.18 }, HEX.steelDark))
    const shut = solid(mergePainted(grille))
    const open = solid(mergePainted([box(1.0, 0.04, 1.0, { x: x + 0.8, y: 0.01, z: z + 0.3, ry: 0.4 }, HEX.vent), box(0.95, 0.02, 0.95, { x, y: 0.005, z }, HEX.ink)]))
    const sealed = solid(mergePainted([box(1.1, 0.06, 1.1, { x, y: 0.01, z }, HEX.steelDark), ...[-1, 1].flatMap((sx) => [-1, 1].map((sz) => ball(0.06, { x: x + sx * 0.42, y: 0.07, z: z + sz * 0.42 }, HEX.metal)))]))
    // The player's grille is on the cell wall, not the floor: same piece, stood up.
    if (g.id === 'your cell') {
      for (const m of [shut, open, sealed]) m.visible = false
    }
    this.group.add(shut, open, sealed)
    this.grates.set(g, { open, shut, sealed })
  }

  private buildDucts(): void {
    const parts: BufferGeometry[] = []
    for (const d of this.grid.ducts) {
      const x0 = d.x0 * TILE
      const x1 = (d.x1 + 1) * TILE
      const z0 = d.y0 * TILE
      const z1 = (d.y1 + 1) * TILE
      const w = x1 - x0
      const dd = z1 - z0
      const cx = (x0 + x1) / 2
      const cz = (z0 + z1) / 2
      parts.push(box(w - 0.2, 0.08, dd - 0.2, { x: cx, y: WALL_H + 0.05, z: cz }, HEX.duct))
      // Side rails so the duct reads as a tube from above.
      if (w > dd) {
        parts.push(box(w - 0.2, 0.5, 0.12, { x: cx, y: WALL_H + 0.05, z: z0 + 0.15 }, HEX.vent))
        parts.push(box(w - 0.2, 0.5, 0.12, { x: cx, y: WALL_H + 0.05, z: z1 - 0.15 }, HEX.vent))
        for (let x = x0 + 1; x < x1; x += 2) parts.push(box(0.08, 0.52, dd - 0.2, { x, y: WALL_H + 0.05, z: cz }, HEX.steel))
      } else {
        parts.push(box(0.12, 0.5, dd - 0.2, { x: x0 + 0.15, y: WALL_H + 0.05, z: cz }, HEX.vent))
        parts.push(box(0.12, 0.5, dd - 0.2, { x: x1 - 0.15, y: WALL_H + 0.05, z: cz }, HEX.vent))
        for (let z = z0 + 1; z < z1; z += 2) parts.push(box(w - 0.2, 0.52, 0.08, { x: cx, y: WALL_H + 0.05, z }, HEX.steel))
      }
    }
    for (const g of this.grid.grates) parts.push(box(1.1, 0.1, 1.1, { x: (g.tx + 0.5) * TILE, y: WALL_H + 0.1, z: (g.ty + 0.5) * TILE }, HEX.gateYellow))
    const mesh = new Mesh(mergePainted(parts), toon(0xffffff, { tinted: true, emissive: 0.55 }))
    mesh.layers.enable(SOLID_LAYER)
    this.ducts.add(mesh)
    this.ducts.visible = false
  }

  private buildCar(): void {
    const parts = carParts()
    const car = solid(mergePainted(parts))
    this.car.add(car)
    this.car.position.set(40 * TILE, 0, 65.6 * TILE)
    this.car.visible = false
  }

  private buildFlag(): void {
    const flag = solid(mergePainted([box(1.4, 0.9, 0.04, { x: 0.75, y: 0, z: 0 }, HEX.cloth), box(0.5, 0.5, 0.06, { x: 0.75, y: 0.2, z: 0 }, HEX.clothesRed)]))
    this.flag.add(flag)
    this.flag.visible = false
  }

  private buildSmoke(): void {
    for (let i = 0; i < 10; i++) {
      const puff = new Mesh(ball(0.8, { x: 0, y: 0, z: 0 }, i % 3 === 0 ? HEX.fire : HEX.smoke), toon(0xffffff, { tinted: true, emissive: i % 3 === 0 ? 0.8 : 0.1 }))
      this.smoke.add(puff)
    }
    this.smoke.visible = false
  }

  private bunkNote: Mesh | null = null

  /** The folded note on your bunk. */
  private readonly messes = new Map<string, Group>()

  /** What you left in a toilet: a brown heap in the bowl and green stink
   *  rising off it, until the owner finds it. */
  setToiletMess(key: string, x: number, z: number, on: boolean): void {
    let g = this.messes.get(key)
    if (!g && !on) return
    if (!g) {
      g = this.mess(0.5)
      this.messes.set(key, g)
    }
    g.position.set(x, 0, z)
    g.visible = on
  }

  /**
   * Stood up mid-business: it drops from about seat height onto the floor,
   * squashes as it lands, leaves a splat, and then sits there stinking.
   */
  dropFloorMess(key: string, x: number, z: number, fromY: number): void {
    let g = this.messes.get(key)
    if (!g) {
      g = this.mess(0.07)
      const splat = new Mesh(mergePainted([cyl(0.26, 0.26, 0.012, { x: 0, y: 0.004, z: 0 }, 0x4a2f1c, 14)]), toon(0xffffff, { tinted: true }))
      splat.userData.splat = true
      g.add(splat)
      this.messes.set(key, g)
    }
    g.position.set(x, 0, z)
    g.visible = true
    g.userData.fall = { t: 0, from: fromY }
  }

  hideFloorMess(key: string): void {
    const g = this.messes.get(key)
    if (g) g.visible = false
  }

  private mess(heapY: number): Group {
    {
      const g = new Group()
      const heap = new Mesh(mergePainted([ball(0.15, { x: 0, y: 0, z: 0 }, 0x5b3a22, 1.2, 0.55, 1.1), ball(0.09, { x: 0.05, y: 0.08, z: 0.02 }, 0x6b4630)]), toon(0xffffff, { tinted: true }))
      heap.position.y = heapY
      heap.userData.heap = heapY
      heap.layers.enable(SOLID_LAYER)
      g.add(heap)
      g.userData.wispY = heapY + 0.2
      for (let i = 0; i < 3; i++) {
        const wisp = new Mesh(mergePainted([box(0.1, 0.5, 0.1, { x: 0, y: 0, z: 0 }, 0x8ed15a), box(0.1, 0.1, 0.26, { x: 0, y: 0.45, z: 0.08 }, 0x8ed15a), box(0.1, 0.22, 0.1, { x: 0, y: 0.45, z: 0.2 }, 0x8ed15a)]), toon(0xffffff, { tinted: true, emissive: 0.6 }))
        wisp.userData.wisp = i
        g.add(wisp)
      }
      this.group.add(g)
      return g
    }
  }

  setBunkNote(x: number, z: number, visible: boolean): void {
    if (!this.bunkNote) {
      this.bunkNote = new Mesh(mergePainted([box(0.34, 0.02, 0.26, { x: 0, y: 0, z: 0, ry: 0.3 }, HEX.paper), box(0.34, 0.02, 0.13, { x: 0.02, y: 0.02, z: 0.05, ry: 0.25 }, HEX.cloth)]), toon(0xffffff, { tinted: true, emissive: 0.3 }))
      this.bunkNote.layers.enable(SOLID_LAYER)
      this.group.add(this.bunkNote)
    }
    this.bunkNote.visible = visible
    this.bunkNote.position.set(x, 0.76 + Math.sin(this.time * 2) * 0.01, z)
  }

  private tunnelHole: Mesh | null = null

  // ---- Weather: rain or snow, over open ground only (there are no roofs
  //      to keep it off the rooms) ----
  private rain: LineSegments | null = null
  private snow: Points | null = null
  private readonly drops = new Float32Array(900 * 3)
  /** Rings where raindrops land, and footprints in the snow: little flat
   *  marks on the ground that grow or fade with age (seconds). */
  private splashes: Marks | null = null
  private prints: Marks | null = null
  private weatherNow: string = 'clear'

  /** Moves the rain or snow along, around (x, z), only where `open` says outdoors. */
  updateWeather(kind: 'clear' | 'rain' | 'fog' | 'snow' | 'wind', x: number, z: number, delta: number, open: (x: number, z: number) => boolean): void {
    const n = 900
    this.weatherNow = kind
    if (!this.rain) {
      const g = new BufferGeometry()
      g.setAttribute('position', new BufferAttribute(new Float32Array(n * 6), 3))
      this.rain = new LineSegments(g, new LineBasicMaterial({ color: 0xbcd4e6, transparent: true, opacity: 0.5 }))
      this.rain.frustumCulled = false
      const s = new BufferGeometry()
      s.setAttribute('position', new BufferAttribute(new Float32Array(n * 3), 3))
      // Flakes come in sizes; each one is a soft round dot, smaller further off.
      s.setAttribute('size', new BufferAttribute(Float32Array.from({ length: n }, () => 0.6 + cosmetic() ** 2 * 1.2), 1))
      this.snow = new Points(s, flakeMaterial())
      this.snow.frustumCulled = false
      this.splashes = new Marks(160, splashMaterial(), new RingGeometry(0.62, 1, 14).rotateX(-Math.PI / 2))
      this.prints = new Marks(220, printMaterial(), footprintGeometry())
      this.group.add(this.rain, this.snow, this.splashes.mesh, this.prints.mesh)
      for (let i = 0; i < n; i++) this.drops[i * 3 + 1] = -100
    }
    this.splashes!.update(delta, 0.38)
    this.puffs?.update(delta)
    for (const pool of this.kicks.values()) pool.update(delta)
    this.prints!.update(delta, 45)
    this.rain.visible = kind === 'rain'
    this.snow!.visible = kind === 'snow'
    if (kind !== 'rain' && kind !== 'snow') return
    const fall = kind === 'rain' ? 22 : 1.6
    const R = 26
    const d = this.drops
    // The wind leans the rain and carries the snow, gusting.
    const gust = 0.5 + 0.5 * Math.sin(this.time * 0.37) * Math.sin(this.time * 0.91 + 1)
    const driftX = kind === 'rain' ? 2.6 + gust * 2 : 0.35 + gust * 0.5
    for (let i = 0; i < n; i++) {
      d[i * 3 + 1] -= fall * delta * (kind === 'snow' ? 0.75 + (i % 7) * 0.07 : 1)
      d[i * 3] += driftX * delta
      if (kind === 'snow') {
        // Flakes flutter: each on its own little loop.
        d[i * 3] += Math.sin(this.time * 1.3 + i) * delta * 0.4
        d[i * 3 + 2] += Math.cos(this.time * 0.9 + i * 1.7) * delta * 0.3
      }
      const far = Math.abs(d[i * 3] - x) > R || Math.abs(d[i * 3 + 2] - z) > R
      if (d[i * 3 + 1] < 0 || far) {
        // A drop that hits the ground near the player splashes.
        if (kind === 'rain' && !far && d[i * 3 + 1] > -50 && (d[i * 3] - x) ** 2 + (d[i * 3 + 2] - z) ** 2 < 15 * 15 && cosmetic() < 0.5)
          this.splashes!.add(d[i * 3], d[i * 3 + 2], 0, 0.1 + cosmetic() * 0.1)
        // Somewhere new above open ground, or nowhere this frame.
        const nx = x + (cosmetic() * 2 - 1) * R
        const nz = z + (cosmetic() * 2 - 1) * R
        d[i * 3] = nx
        d[i * 3 + 2] = nz
        d[i * 3 + 1] = open(nx, nz) ? (far ? cosmetic() * 12 : 12) : -100
      }
    }
    if (kind === 'rain') {
      const pos = this.rain.geometry.getAttribute('position') as BufferAttribute
      const a = pos.array as Float32Array
      // A streak along the way the drop is moving: as long as it falls in
      // about a thirtieth of a second.
      const lean = driftX / fall
      for (let i = 0; i < n; i++) {
        a[i * 6] = d[i * 3]
        a[i * 6 + 1] = d[i * 3 + 1]
        a[i * 6 + 3] = d[i * 3] - lean * 0.7
        a[i * 6 + 4] = d[i * 3 + 1] + 0.7
        a[i * 6 + 2] = a[i * 6 + 5] = d[i * 3 + 2] + 0.15
      }
      pos.needsUpdate = true
    } else {
      const pos = this.snow!.geometry.getAttribute('position') as BufferAttribute
      ;(pos.array as Float32Array).set(d)
      pos.needsUpdate = true
    }
  }

  /** A breath out on a cold day: a little cloud from the mouth that drifts
   *  forward, rises, swells and thins away in a second and a half. */
  breathe(x: number, y: number, z: number, yaw: number): void {
    if (!this.puffs) {
      this.puffs = new Puffs(240, BREATH)
      this.group.add(this.puffs.points)
    }
    const fx = Math.sin(yaw)
    const fz = Math.cos(yaw)
    for (let k = 0; k < 5; k++) {
      const v = 0.8 + cosmetic() * 0.5
      this.puffs.add(x + fx * 0.05, y, z + fz * 0.05, fx * v + (cosmetic() - 0.5) * 0.15, 0.12 + cosmetic() * 0.1, fz * v + (cosmetic() - 0.5) * 0.15, k * 0.04)
    }
  }
  private puffs: Puffs | null = null
  private sparks: Puffs | null = null
  private knocks: Puffs | null = null

  private kicks = new Map<PuffStyle, Puffs>()

  /** A running foot comes down on open ground: a scuff of dust, a kick of
   *  snow, or (on wet ground) a few drops thrown up behind. */
  kick(x: number, z: number, yaw: number, strength: number, ground: 'dust' | 'snow' | 'wet'): void {
    const style = ground === 'snow' ? POWDER : ground === 'wet' ? DROPS : DUST
    let pool = this.kicks.get(style)
    if (!pool) {
      pool = new Puffs(90, style)
      this.kicks.set(style, pool)
      this.group.add(pool.points)
    }
    const bx = -Math.sin(yaw)
    const bz = -Math.cos(yaw)
    const n = ground === 'wet' ? 4 : 3
    for (let k = 0; k < n; k++) {
      const v = (0.3 + cosmetic() * 0.6) * strength
      const side = (cosmetic() - 0.5) * 0.8
      const up = ground === 'wet' ? 1.2 + cosmetic() * 0.8 : 0.15 + cosmetic() * 0.2
      pool.add(x + (cosmetic() - 0.5) * 0.15, 0.06, z + (cosmetic() - 0.5) * 0.15, (bx + bz * side) * v, up, (bz - bx * side) * v)
    }
  }

  /** A tool stabbed into the tunnel floor: grit and chips thrown up and
   *  out of the hole, falling back, and a little dust hanging over it. */
  dig(x: number, z: number, yaw: number): void {
    for (const style of [GRIT, DUST]) {
      let pool = this.kicks.get(style)
      if (!pool) {
        pool = new Puffs(90, style)
        this.kicks.set(style, pool)
        this.group.add(pool.points)
      }
    }
    const grit = this.kicks.get(GRIT)!
    const dust = this.kicks.get(DUST)!
    // The hands are a little ahead of the knees.
    const fx = Math.sin(yaw)
    const fz = Math.cos(yaw)
    const hx = x + fx * 0.5
    const hz = z + fz * 0.5
    for (let k = 0; k < 8; k++) {
      const a = cosmetic() * Math.PI * 2
      const v = 0.8 + cosmetic() * 0.9
      grit.add(hx, 0.08, hz, Math.sin(a) * v, 1.8 + cosmetic() * 1.4, Math.cos(a) * v)
    }
    dust.add(hx, 0.1, hz, (cosmetic() - 0.5) * 0.3, 0.25, (cosmetic() - 0.5) * 0.3)
  }

  /** Flash and sparks run on real time: they play out through hit-stop. */
  updateEffects(delta: number): void {
    this.sparks?.update(delta)
    this.knocks?.update(delta)
  }

  /** A blow lands at (x, y, z), thrown from the direction (fx, fz): a white
   *  flash that swells and is gone, and sparks flying on through. */
  impact(x: number, y: number, z: number, fx: number, fz: number, strength: number): void {
    if (!this.sparks) {
      this.sparks = new Puffs(96, SPARK)
      this.knocks = new Puffs(12, KNOCK)
      this.group.add(this.sparks.points, this.knocks.points)
    }
    const d = Math.hypot(fx, fz) || 1
    fx /= d
    fz /= d
    // Up at head height, where the camera above can see it past the heads.
    this.knocks!.add(x - fx * 0.35, y + 0.55, z - fz * 0.35, 0, 0, 0)
    const n = 6 + Math.round(strength * 6)
    for (let k = 0; k < n; k++) {
      // A cone along the blow, opening out.
      const spread = (cosmetic() - 0.5) * 2.2
      const c = Math.cos(spread)
      const sn = Math.sin(spread)
      const v = 2.5 + cosmetic() * 3 * (0.6 + strength)
      this.sparks.add(x - fx * 0.35, y + 0.55 + (cosmetic() - 0.3) * 0.25, z - fz * 0.35, (fx * c - fz * sn) * v, (cosmetic() - 0.2) * 2.2, (fz * c + fx * sn) * v)
    }
  }

  /** A footstep outdoors: in snow it leaves a print (left or right of where
   *  they walk), which fades over the best part of a minute. */
  footstep(x: number, z: number, yaw: number, left: boolean): void {
    if (this.weatherNow !== 'snow' || !this.prints) return
    const side = left ? 0.11 : -0.11
    this.prints.add(x + Math.cos(yaw) * side, z - Math.sin(yaw) * side, yaw, 1)
  }

  // ---- Christmas: a tree in the canteen and paper chains ----
  private christmas: Mesh | null = null

  setChristmas(on: boolean): void {
    if (on && !this.christmas) {
      const tx = TREE.x
      const tz = TREE.z
      // Stood in a red tub, layered boughs in two greens, each tier a touch
      // turned from the last so the edges read as branches.
      const parts = [
        cyl(0.34, 0.27, 0.36, { x: tx, y: 0.18, z: tz }, HEX.doorRed, 12),
        cyl(0.33, 0.33, 0.03, { x: tx, y: 0.36, z: tz }, HEX.wood, 12),
        cyl(0.08, 0.1, 0.5, { x: tx, y: 0.55, z: tz }, HEX.wood, 8),
      ]
      // How far out the boughs reach at a height: the widest tier there.
      const radiusAt = (h: number) => {
        let r = 0
        for (let k = 0; k < 5; k++) {
          const f = (h - (0.85 + k * 0.42 - 0.36)) / 0.72
          if (f >= 0 && f <= 1) r = Math.max(r, 1.02 - k * 0.19 + (0.04 - (1.02 - k * 0.19)) * f)
        }
        return r
      }
      for (let k = 0; k < 5; k++) {
        const g = cyl(0.04, 1.02 - k * 0.19, 0.72, { x: 0, y: 0, z: 0 }, k % 2 ? 0x335a3e : HEX.bookGreen, 9)
        g.rotateY(k * 0.35)
        g.translate(tx, 0.85 + k * 0.42, tz)
        parts.push(g)
      }
      // Tinsel winding up round it, thinning towards the top.
      for (let k = 0; k < 46; k++) {
        const f = k / 45
        const h = 0.62 + f * 1.95
        const a = f * Math.PI * 2 * 3.2
        const r = radiusAt(h) + 0.02
        parts.push(ball(0.035 - f * 0.012, { x: tx + Math.sin(a) * r, y: h, z: tz + Math.cos(a) * r }, k % 3 ? HEX.stainedGold : HEX.paper))
      }
      const baubles = [HEX.clothesRed, HEX.stainedGold, HEX.bookBlue, HEX.paper, HEX.stainedRed]
      for (let k = 0; k < 22; k++) {
        const a = k * 2.4 + 0.5
        const h = 0.6 + ((k * 5) % 11) * 0.17
        const r = radiusAt(h - 0.07) + 0.03
        parts.push(ball(0.11 - h * 0.012, { x: tx + Math.sin(a) * r, y: h - 0.07, z: tz + Math.cos(a) * r }, baubles[k % baubles.length]))
      }
      // A five-pointed star on top, facing the room.
      parts.push(ball(0.09, { x: tx, y: 3.02, z: tz }, HEX.stainedGold, 1, 1, 0.6))
      for (let k = 0; k < 5; k++) {
        const ray = box(0.09, 0.24, 0.06, { x: 0, y: 0.12, z: 0 }, HEX.stainedGold)
        ray.rotateZ((k / 5) * Math.PI * 2)
        ray.translate(tx, 3.02, tz)
        parts.push(ray)
      }
      // Presents underneath, ribboned.
      const gifts: [number, number, number, number, number][] = [
        [0.62, 0.45, 0.32, 0.3, HEX.clothesRed],
        [-0.6, 0.5, 0.38, 0.22, HEX.bookBlue],
        [0.05, 0.95, 0.28, 0.26, HEX.paper],
        [-0.95, 0.05, 0.3, 0.2, HEX.stainedGold],
      ]
      for (const [dx, dz, w, h, c] of gifts) {
        parts.push(box(w, h, w, { x: tx + dx, y: h / 2, z: tz + dz }, c))
        const rib = c === HEX.clothesRed ? HEX.stainedGold : HEX.clothesRed
        parts.push(box(w + 0.01, h + 0.01, 0.05, { x: tx + dx, y: h / 2, z: tz + dz }, rib))
        parts.push(box(0.05, h + 0.01, w + 0.01, { x: tx + dx, y: h / 2, z: tz + dz }, rib))
        parts.push(ball(0.05, { x: tx + dx, y: h + 0.03, z: tz + dz }, rib, 1.4, 0.7, 1.4))
      }
      // Fairy lights in three strings that twinkle in turn (see twinkle).
      this.fairy = [0xfff1c4, 0xff8a6a, 0x9fd4ff].map((hex, set) => {
        const dots: BufferGeometry[] = []
        for (let k = 0; k < 16; k++) {
          const f = (k * 3 + set) / 48
          const h = 0.7 + f * 1.9
          const a = f * Math.PI * 2 * 4.1 + 1.3
          const r = radiusAt(h) + 0.035
          dots.push(new SphereGeometry(0.055, 6, 4).translate(tx + Math.sin(a) * r, h, tz + Math.cos(a) * r))
        }
        const m = new Mesh(mergeGeometries(dots), new MeshBasicMaterial({ color: hex }))
        m.userData.hex = hex
        this.group.add(m)
        return m
      })
      // Paper chains across the canteen: loops of red, green and gold
      // paper, each threaded through the last at right angles, sagging
      // between the walls, with a paper bell where each one is pinned.
      const papers = [HEX.clothesRed, HEX.bookGreen, HEX.stainedGold]
      // Drawn without the ink outline (paper this thin would be all line),
      // each string its own mesh so it can sway from its pins.
      this.chains = []
      for (const [row, zt] of [20.5, 24.5, 28.5].entries()) {
        const chains: BufferGeometry[] = []
        const x0 = 34.2 * TILE
        const x1 = 45.8 * TILE
        const n = Math.floor((x1 - x0) / 0.2)
        const y = (f: number) => 2.72 - Math.sin(f * Math.PI) * (0.38 + row * 0.04)
        for (let k = 0; k <= n; k++) {
          const f = k / n
          const slope = Math.atan2(y(f + 0.001) - y(f), (x1 - x0) * 0.001)
          const link = new TorusGeometry(0.085, 0.022, 3, 12)
          link.scale(1.5, 1, 1)
          if (k % 2) link.rotateX(Math.PI / 2)
          link.rotateZ(slope)
          link.translate(x0 + f * (x1 - x0), y(f) - 2.72, 0)
          chains.push(paint(link, papers[(k + row) % 3]))
        }
        const string = new Mesh(mergePainted(chains), toon(0xffffff, { tinted: true, emissive: 0.3 }))
        string.position.set(0, 2.72, zt * TILE)
        this.chains.push(string)
        for (const x of [x0, x1]) {
          parts.push(cyl(0.02, 0.12, 0.16, { x, y: 2.56, z: zt * TILE }, HEX.clothesRed, 10))
          parts.push(ball(0.03, { x, y: 2.55, z: zt * TILE }, HEX.stainedGold))
        }
      }
      this.christmas = new Mesh(mergePainted(parts), toon(0xffffff, { tinted: true, emissive: 0.15 }))
      this.christmas.layers.enable(SOLID_LAYER)
      for (const c of this.chains) this.christmas.add(c)
      this.group.add(this.christmas)
    }
    if (this.christmas) this.christmas.visible = on
    for (const m of this.fairy) m.visible = on
  }

  private fairy: Mesh[] = []
  private chains: Mesh[] = []
  private readonly glow = new Color()

  /** The fairy lights: each string swells and dims on its own slow beat,
   *  with now and then a quick sparkle, so the tree never blinks in step. */
  private twinkle(): void {
    if (!this.fairy.length || !this.fairy[0].visible) return
    // The paper chains stir in the draught from the doors, each string
    // swinging slowly on its pins, out of step with the others.
    this.chains.forEach((c, i) => {
      const t = this.time * (0.55 + i * 0.13) + i * 1.9
      c.rotation.x = Math.sin(t) * 0.07 + Math.sin(t * 2.3 + 0.4) * 0.02
    })
    this.fairy.forEach((m, i) => {
      const t = this.time + i * 2.1
      const swell = 0.55 + 0.45 * Math.sin(t * (1.1 + i * 0.37))
      const sparkle = Math.max(0, Math.sin(t * 5.3 + i)) ** 12
      const k = Math.min(1, swell * 0.8 + sparkle * 0.5)
      ;(m.material as MeshBasicMaterial).color.copy(this.glow.setHex(m.userData.hex as number).multiplyScalar(0.35 + 0.65 * k))
    })
  }

  // ---- Snowballs in the air, and where they burst ----
  private snowballMesh: InstancedMesh | null = null
  private readonly snowM = new Matrix4()

  /** Draws the snowballs in flight (up to sixteen). */
  drawSnowballs(list: readonly { x: number; y: number; z: number }[]): void {
    if (!list.length && !this.snowballMesh) return
    if (!this.snowballMesh) {
      this.snowballMesh = new InstancedMesh(new SphereGeometry(0.12, 12, 9), toon(0xf4f7fa, { emissive: 0.2 }), 16)
      this.snowballMesh.frustumCulled = false
      // Inked, or white on white snow is lost.
      this.snowballMesh.layers.enable(SOLID_LAYER)
      this.group.add(this.snowballMesh)
    }
    const n = Math.min(16, list.length)
    for (let i = 0; i < n; i++) this.snowballMesh.setMatrixAt(i, this.snowM.makeTranslation(list[i].x, list[i].y, list[i].z))
    // Loose powder shed along the way: a faint wake behind each.
    if (n) {
      const pool = this.powder()
      for (let i = 0; i < n; i++) if (cosmetic() < 0.3) pool.add(list[i].x, list[i].y, list[i].z, (cosmetic() - 0.5) * 0.3, -0.1 - cosmetic() * 0.2, (cosmetic() - 0.5) * 0.3)
    }
    this.snowballMesh.count = n
    this.snowballMesh.instanceMatrix.needsUpdate = true
  }

  /** A snowball bursts: a puff of powder thrown out all round, more for a
   *  square hit. */
  private powder(): Puffs {
    let pool = this.kicks.get(POWDER)
    if (!pool) {
      pool = new Puffs(140, POWDER)
      this.kicks.set(POWDER, pool)
      this.group.add(pool.points)
    }
    return pool
  }

  splat(x: number, y: number, z: number, strength: number): void {
    const pool = this.powder()
    const n = Math.round(5 + strength * 5)
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + cosmetic()
      const v = (0.8 + cosmetic() * 1.2) * strength
      pool.add(x, y, z, Math.sin(a) * v, 0.4 + cosmetic() * 0.8, Math.cos(a) * v)
    }
  }

  // ---- A snowman on the yard grass, when the snow has lain long enough ----
  private snowman: { root: Group; base: Mesh; middle: Mesh; head: Group } | null = null

  /**
   * `built` 0..1: rolled up a stage at a time (a fat base pushed bigger and
   * bigger, a middle lifted on, then the head with its face, scarf and stick
   * arms). `melt` 0..1: it slumps, sags lower and leans as the thaw sets in.
   */
  setSnowman(built: number, melt: number): void {
    if (built <= 0) {
      if (this.snowman) this.snowman.root.visible = false
      return
    }
    if (!this.snowman) {
      const mat = toon(0xffffff, { tinted: true, emissive: 0.1 })
      const root = new Group()
      root.position.set(52.5 * TILE, 0, 51.5 * TILE)
      root.rotation.y = 0.3
      const base = new Mesh(mergePainted([ball(0.48, { x: 0, y: 0.4, z: 0 }, 0xf4f7fa, 1, 0.86, 1)]), mat)
      const middle = new Mesh(mergePainted([
        ball(0.34, { x: 0, y: 1.0, z: 0 }, 0xf4f7fa, 1, 0.9, 1),
        ...[0.92, 1.06, 1.2].map((y) => ball(0.035, { x: 0, y, z: 0.31 }, HEX.ink)),
      ]), mat)
      const parts = [
        ball(0.24, { x: 0, y: 1.5, z: 0 }, 0xf4f7fa),
        ball(0.03, { x: -0.08, y: 1.56, z: 0.21 }, HEX.ink),
        ball(0.03, { x: 0.08, y: 1.56, z: 0.21 }, HEX.ink),
        ...[-0.1, -0.05, 0, 0.05, 0.1].map((x) => ball(0.018, { x, y: 1.43 + x * x * 4, z: 0.215 - x * x * 2 }, HEX.ink)),
        // A woolly hat with a bobble, and a scarf with a tail.
        cyl(0.2, 0.23, 0.16, { x: 0, y: 1.63, z: 0 }, HEX.clothesRed, 14),
        cyl(0.24, 0.24, 0.05, { x: 0, y: 1.62, z: 0 }, HEX.paper, 14),
        ball(0.06, { x: 0, y: 1.83, z: 0 }, HEX.paper),
        ring(0.25, 0.05, { x: 0, y: 1.3, z: 0 }, HEX.bookGreen),
        box(0.1, 0.32, 0.04, { x: 0.12, y: 1.0, z: 0.26 }, HEX.bookGreen),
      ]
      const nose = new ConeGeometry(0.035, 0.22, 8)
      nose.rotateX(Math.PI / 2)
      nose.translate(0, 1.5, 0.33)
      parts.push(paint(nose, 0xf08a3c))
      // Stick arms, out and up a little, with twig fingers.
      for (const side of [-1, 1]) {
        const arm = cylX(0.022, 0.62, { x: 0, y: 0, z: 0 }, HEX.wood, 6)
        arm.rotateZ(side * 0.45)
        arm.translate(side * 0.58, 1.18, 0)
        parts.push(arm)
        const twig = cylX(0.014, 0.16, { x: 0, y: 0, z: 0 }, HEX.wood, 5)
        twig.rotateZ(side * 1.2)
        twig.translate(side * 0.86, 1.36, 0)
        parts.push(twig)
      }
      const head = new Group()
      head.add(new Mesh(mergePainted(parts), mat))
      root.add(base, middle, head)
      for (const m of [base, middle, head.children[0] as Mesh]) m.layers.enable(SOLID_LAYER)
      this.group.add(root)
      this.snowman = { root, base, middle, head }
    }
    const s = this.snowman
    s.root.visible = true
    // Building: the base grows as it is rolled, then the middle, then the head.
    const roll = Math.min(1, built / 0.4)
    s.base.scale.setScalar(0.35 + 0.65 * roll)
    s.middle.visible = built > 0.45
    s.head.visible = built > 0.75
    // Thawing: shorter and fatter, sunk into its own slush, leaning over.
    const m = Math.min(1, Math.max(0, melt))
    s.root.scale.set(1 + 0.18 * m, 1 - 0.55 * m, 1 + 0.18 * m)
    s.root.rotation.z = 0.25 * m * m
    s.head.position.y = -0.1 * m
  }

  /** The hole under the loose tile by your bunk, open while you dig. */
  setTunnelHole(x: number, z: number, visible: boolean): void {
    if (!this.tunnelHole) {
      this.tunnelHole = new Mesh(
        mergePainted([
          box(0.78, 0.02, 0.78, { x: 0, y: 0, z: 0 }, HEX.brickShade),
          box(0.6, 0.025, 0.6, { x: 0, y: 0, z: 0 }, HEX.ink),
          // The tile, lifted out and leant against the bunk.
          box(0.6, 0.6, 0.05, { x: -0.55, y: 0, z: 0.1, ry: 1.2 }, HEX.floorCell),
          ball(0.12, { x: 0.5, y: 0.02, z: 0.35 }, HEX.brickShade, 1.3, 0.5, 1),
        ]),
        toon(0xffffff, { tinted: true }),
      )
      this.tunnelHole.layers.enable(SOLID_LAYER)
      this.group.add(this.tunnelHole)
    }
    this.tunnelHole.visible = visible
    this.tunnelHole.position.set(x, 0.01, z)
  }

  spawnItem(id: ItemId, x: number, z: number, zone: string): LooseItem {
    const mesh = new Mesh(itemGeometry(id), toon(0xffffff, { tinted: true, emissive: 0.2 }))
    mesh.layers.enable(SOLID_LAYER)
    // Dropped where it fell, at whatever angle: still, not spinning.
    mesh.position.set(x, 0.01, z)
    mesh.rotation.y = ((Math.sin(x * 12.9898 + z * 78.233) * 43758.5453) % 1) * Math.PI * 2
    mesh.scale.setScalar(1.6)
    // Dropped from about hip height: it falls, bounces once and settles.
    mesh.position.y = 0.75
    this.falling.set(mesh, { vy: 0, bounced: false, squash: 0 })
    this.itemGroup.add(mesh)
    const item = { id, x, z, mesh, zone }
    this.items.push(item)
    return item
  }

  /** Takes an item out of the world; with `into`, it is picked up by
   *  whoever that is, flying up into their hands rather than vanishing. */
  removeItem(item: LooseItem, into?: { x: number; y: number; z: number }): void {
    const i = this.items.indexOf(item)
    if (i >= 0) this.items.splice(i, 1)
    this.falling.delete(item.mesh)
    if (into) {
      const p = item.mesh.position
      this.flying.push({ mesh: item.mesh, t: 0, x: p.x, y: p.y, z: p.z, to: into })
    } else this.itemGroup.remove(item.mesh)
  }

  /** Falling and flying items, a frame on. */
  private moveItems(delta: number): void {
    const dt = Math.min(delta, 1 / 20)
    for (const [mesh, f] of this.falling) {
      f.vy -= 9.8 * dt
      mesh.position.y += f.vy * dt
      if (mesh.position.y <= 0.01) {
        mesh.position.y = 0.01
        if (!f.bounced && f.vy < -1) {
          f.vy = -f.vy * 0.32
          f.bounced = true
          f.squash = 1
        } else {
          f.vy = 0
          if (f.squash <= 0.01) {
            mesh.scale.setScalar(1.6)
            this.falling.delete(mesh)
            continue
          }
        }
      }
      f.squash = Math.max(0, f.squash - dt * 6)
      const k = f.squash * 0.3
      mesh.scale.set(1.6 * (1 + k), 1.6 * (1 - k), 1.6 * (1 + k))
    }
    for (let i = this.flying.length - 1; i >= 0; i--) {
      const f = this.flying[i]
      f.t += dt / 0.32
      const k = Math.min(1, f.t)
      // Lifted quickly, then into the hands, shrinking into the pocket.
      const e = 1 - (1 - k) * (1 - k)
      const to = f.to
      f.mesh.position.set(f.x + (to.x - f.x) * e, f.y + (to.y + 1 - f.y) * e + Math.sin(k * Math.PI) * 0.45, f.z + (to.z - f.z) * e)
      f.mesh.rotation.y += dt * 9
      f.mesh.scale.setScalar(1.6 * (1 + 0.25 * Math.sin(k * Math.PI * 0.6)) * (1 - k * k))
      if (k >= 1) {
        this.itemGroup.remove(f.mesh)
        this.flying.splice(i, 1)
      }
    }
  }

  /**
   * The sight guide: one flat fan per officer, laid on the floor and cut off
   * by walls. The wide part is how far they see in front; the small ring
   * behind is how close you can get before they notice you anyway.
   */
  ensureCones(count: number): void {
    while (this.cones.length < count) {
      const g = new BufferGeometry()
      const positions = new Float32Array((CONE_RAYS + 1) * 3)
      g.setAttribute('position', new BufferAttribute(positions, 3))
      const index: number[] = []
      for (let i = 1; i <= CONE_RAYS; i++) index.push(0, i, (i % CONE_RAYS) + 1)
      g.setIndex(index)
      const m = new Mesh(g, new MeshBasicMaterial({ color: new Color(HEX.visionCalm), transparent: true, opacity: 0.16, depthWrite: false, side: DoubleSide }))
      m.frustumCulled = false
      m.renderOrder = 2
      this.cones.push(m)
      this.coneGroup.add(m)
    }
  }

  /** `points` is CONE_RAYS pairs of world x, z around the officer. */
  setCone(i: number, x: number, z: number, points: Float32Array | null, alert: number): void {
    const m = this.cones[i]
    m.visible = !!points
    if (!points) return
    const attr = m.geometry.getAttribute('position') as BufferAttribute
    const a = attr.array as Float32Array
    a[0] = x
    a[1] = 0.05
    a[2] = z
    for (let k = 0; k < CONE_RAYS; k++) {
      a[(k + 1) * 3] = points[k * 2]
      a[(k + 1) * 3 + 1] = 0.05
      a[(k + 1) * 3 + 2] = points[k * 2 + 1]
    }
    attr.needsUpdate = true
    const mat = m.material as MeshBasicMaterial
    mat.color.copy(color(HEX.visionCalm)).lerp(color(HEX.visionAlert), Math.min(1, alert))
    mat.opacity = 0.2 + alert * 0.2
  }

  update(delta: number, opts: { flag: boolean; car: boolean; smokeAt: { x: number; z: number } | null; flagAt: { x: number; z: number } }): void {
    this.time += delta
    this.twinkle()
    this.swingBag(delta)
    this.runBelt(delta)
    this.rollBalls(delta)
    this.dropBall(delta)
    this.moveItems(delta)
    // Doors have weight. The game moves each door's openness steadily; what
    // is drawn follows it on a spring, so a door gathers speed, swings a
    // touch past fully open and settles, and a door slammed shut hits the
    // frame and bounces back a little. A heavy sliding cell door runs on a
    // stiffer, better damped spring: it rumbles to a stop with one small
    // knock. Only the picture lags; collision still uses the openness.
    const dt = Math.min(delta, 1 / 20)
    for (const v of this.doors) {
      const o = v.door.openness
      const swing = v.mode === 'swing'
      const k = swing ? 90 : 140
      const damp = swing ? 9 : 18
      const steps = dt > 1 / 90 ? 2 : 1
      for (let i = 0; i < steps; i++) {
        const h = dt / steps
        v.vel += (k * (o - v.shown) - damp * v.vel) * h
        v.shown += v.vel * h
        if (v.shown < 0) {
          // Against the frame: bounce back, losing most of the speed.
          v.shown = 0
          if (v.vel < 0) v.vel = -v.vel * (swing ? 0.3 : 0.15)
        }
        // A swing door may carry a few degrees past open (nothing behind
        // it at that point); a slider stops at the end of its runner.
        const end = swing ? 1.05 : 1
        if (v.shown > end) {
          v.shown = end
          if (v.vel > 0) v.vel = -v.vel * (swing ? 0.3 : 0.15)
        }
      }
      if (Math.abs(v.vel) < 1e-4 && Math.abs(o - v.shown) < 1e-4) v.shown = o
      if (swing) v.pivot.rotation.y = -v.shown * 1.6
      else v.pivot.position.x = v.shown * (TILE - 0.35)
    }
    for (const [g, m] of this.grates) {
      if (g.id === 'your cell') continue
      m.sealed.visible = g.sealed
      m.open.visible = !g.sealed && g.open
      m.shut.visible = !g.sealed && !g.open
    }
    for (const g of this.messes.values()) {
      if (!g.visible) continue
      // A drop with gravity, a squash on landing, then it settles.
      const fall = g.userData.fall as { t: number; from: number } | undefined
      let landed = true
      if (fall) {
        fall.t += delta
        const drop = fall.from - 4.9 * fall.t * fall.t
        const since = fall.t - Math.sqrt(fall.from / 4.9)
        landed = drop <= 0
        for (const c of g.children) {
          if (c.userData.heap !== undefined) {
            c.position.y = Math.max(c.userData.heap as number, drop)
            const squash = landed ? Math.max(0, 1 - since / 0.3) : 0
            c.scale.set(1 + squash * 0.6, 1 - squash * 0.55, 1 + squash * 0.6)
          }
          if (c.userData.splat) c.visible = landed
        }
        if (landed && since > 0.4) delete g.userData.fall
      }
      const wispY = (g.userData.wispY as number | undefined) ?? 0.7
      for (const c of g.children) {
        const i = c.userData.wisp as number | undefined
        if (i === undefined) continue
        c.visible = landed
        const t = (this.time * 0.6 + i / 3) % 1
        c.position.set(Math.sin(this.time * 2 + i * 2) * 0.12, wispY + t * 1.2, Math.cos(this.time * 1.7 + i) * 0.1)
        c.rotation.y = this.time + i
        c.scale.setScalar(1 - t * 0.6)
      }
    }
    this.flag.visible = opts.flag
    if (opts.flag) {
      this.flag.position.set(opts.flagAt.x, 5.7, opts.flagAt.z)
      this.flag.rotation.y = Math.sin(this.time * 2) * 0.3
    }
    this.car.visible = opts.car
    this.smoke.visible = !!opts.smokeAt
    if (opts.smokeAt) {
      this.smoke.children.forEach((puff, i) => {
        const t = (this.time * 0.6 + i / 10) % 1
        puff.position.set(opts.smokeAt!.x + Math.sin(i * 7.1) * 2.2, 0.6 + t * 4.5, opts.smokeAt!.z + Math.cos(i * 3.3) * 1.2)
        puff.scale.setScalar(0.4 + t * 1.2)
      })
    }
  }
}

// ---- Weather marks ----

/**
 * A pool of flat marks on the ground, each with an age: rain splashes that
 * spread and fade in a third of a second, footprints that fade over most of
 * a minute. The oldest is reused when the pool is full. Their materials
 * read the age (aAge, 0 new to 1 gone) and size (aSize).
 */
class Marks {
  readonly mesh: InstancedMesh
  private readonly age: InstancedBufferAttribute
  private readonly size: InstancedBufferAttribute
  private next = 0
  private live = 0
  private readonly m = new Matrix4()

  constructor(
    private readonly count: number,
    material: ShaderMaterial,
    geometry: BufferGeometry,
  ) {
    this.age = new InstancedBufferAttribute(new Float32Array(count).fill(1), 1)
    this.size = new InstancedBufferAttribute(new Float32Array(count).fill(0), 1)
    geometry.setAttribute('aAge', this.age)
    geometry.setAttribute('aSize', this.size)
    this.mesh = new InstancedMesh(geometry, material, count)
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = 2
    this.mesh.visible = false
  }

  add(x: number, z: number, yaw: number, size: number): void {
    const i = this.next
    this.next = (i + 1) % this.count
    this.m.makeRotationY(yaw).setPosition(x, 0.015, z)
    this.mesh.setMatrixAt(i, this.m)
    this.mesh.instanceMatrix.needsUpdate = true
    this.age.setX(i, 0)
    this.size.setX(i, size)
    this.size.needsUpdate = true
    this.live = this.count
    this.mesh.visible = true
  }

  /** Ages every mark; `life` is how many seconds one lasts. */
  update(delta: number, life: number): void {
    if (this.live === 0) return
    const a = this.age.array as Float32Array
    const step = delta / life
    let any = false
    for (let i = 0; i < this.count; i++) {
      if (a[i] >= 1) continue
      a[i] = Math.min(1, a[i] + step)
      any = true
    }
    this.age.needsUpdate = true
    if (!any) {
      this.live = 0
      this.mesh.visible = false
    }
  }
}

/** Soft round snowflakes, smaller with distance. */
function flakeMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      attribute float size;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        // About 0.12 of a unit across, in pixels on a screen ~1000 tall.
        gl_PointSize = clamp(size * 0.12 * projectionMatrix[1][1] * 500.0 / -mv.z, 1.5, 12.0);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        if (r > 1.0) discard;
        gl_FragColor = vec4(1.0, 1.0, 1.0, (1.0 - smoothstep(0.35, 1.0, r)) * 0.92);
      }`,
  })
}

/** A ring that spreads out from where a drop landed and fades as it goes. */
function splashMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      attribute float aAge;
      attribute float aSize;
      varying float vAge;
      void main() {
        vAge = aAge;
        float grow = aSize * (0.25 + 0.75 * sqrt(aAge));
        vec3 p = vec3(position.x * grow, position.y, position.z * grow);
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying float vAge;
      void main() {
        if (vAge >= 1.0) discard;
        gl_FragColor = vec4(0.82, 0.9, 0.96, (1.0 - vAge) * (1.0 - vAge) * 0.7);
      }`,
  })
}

/** A pressed-down print in the snow: a shadowy blue-grey, fading. */
function printMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      attribute float aAge;
      varying float vAge;
      varying vec2 vUv;
      void main() {
        vAge = aAge;
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying float vAge;
      varying vec2 vUv;
      void main() {
        if (vAge >= 1.0) discard;
        float edge = 1.0 - smoothstep(0.3, 0.5, length(vUv - 0.5));
        gl_FragColor = vec4(0.36, 0.42, 0.52, edge * 0.55 * (1.0 - vAge * vAge));
      }`,
  })
}

/** A boot print: a sole and a heel, lying flat, toe towards +z. */
function footprintGeometry(): BufferGeometry {
  const sole = new CircleGeometry(0.5, 12)
  sole.scale(0.15, 0.24, 1).translate(0, 0.06, 0)
  const heel = new CircleGeometry(0.5, 10)
  heel.scale(0.13, 0.12, 1).translate(0, -0.13, 0)
  const g = mergeGeometries([sole, heel])!
  return g.rotateX(-Math.PI / 2).rotateY(Math.PI)
}

/** How a kind of puff looks and moves. */
interface PuffStyle {
  /** Seconds it lasts. */
  life: number
  /** Across, in world units, when new and when gone. */
  from: number
  to: number
  colour: [number, number, number]
  alpha: number
  /** How fast the air slows it (per second), and how fast it rises. */
  drag: number
  rise: number
  /** Pulls it down (world units per second, per second), for thrown bits. */
  gravity?: number
  /** Drawn over everything, as a flash is: it must read from above. */
  onTop?: boolean
}

const BREATH: PuffStyle = { life: 1.5, from: 0.08, to: 0.5, colour: [0.94, 0.96, 1.0], alpha: 0.6, drag: 1.4, rise: 0.06 }
const SPARK: PuffStyle = { life: 0.28, from: 0.24, to: 0.04, colour: [1.0, 0.86, 0.45], alpha: 1, drag: 6, rise: 0, onTop: true }
const DUST: PuffStyle = { life: 0.8, from: 0.12, to: 0.55, colour: [0.72, 0.66, 0.58], alpha: 0.45, drag: 3, rise: 0.15 }
const POWDER: PuffStyle = { life: 0.6, from: 0.1, to: 0.4, colour: [0.95, 0.97, 1.0], alpha: 0.55, drag: 4, rise: 0.05 }
const GRIT: PuffStyle = { life: 0.9, from: 0.22, to: 0.15, colour: [0.78, 0.55, 0.36], alpha: 0.95, drag: 0.8, rise: 0, gravity: 9 }
const DROPS: PuffStyle = { life: 0.3, from: 0.07, to: 0.03, colour: [0.78, 0.86, 0.94], alpha: 0.8, drag: 1, rise: -3 }
const KNOCK: PuffStyle = { life: 0.18, from: 0.3, to: 1.3, colour: [1.0, 0.93, 0.7], alpha: 0.8, drag: 0, rise: 0, onTop: true }

/**
 * Soft round puffs: breath on the cold air, the sparks and flash of a blow.
 * Each has a velocity that the air slows, rising a little, changing size
 * as it goes and fading out.
 */
class Puffs {
  readonly points: Points
  private readonly pos: BufferAttribute
  private readonly age: BufferAttribute
  private readonly vel: Float32Array
  private next = 0
  private live = 0

  constructor(
    private readonly count: number,
    private readonly style: PuffStyle,
  ) {
    const g = new BufferGeometry()
    this.pos = new BufferAttribute(new Float32Array(count * 3).fill(-100), 3)
    this.age = new BufferAttribute(new Float32Array(count).fill(1), 1)
    g.setAttribute('position', this.pos)
    g.setAttribute('aAge', this.age)
    this.vel = new Float32Array(count * 3)
    this.points = new Points(g, puffMaterial(style))
    this.points.frustumCulled = false
    this.points.visible = false
    this.points.renderOrder = style.onTop ? 10 : 3
  }

  /** delay: seconds before it shows (a breath comes out over a moment). */
  add(x: number, y: number, z: number, vx: number, vy: number, vz: number, delay = 0): void {
    const i = this.next
    this.next = (i + 1) % this.count
    this.pos.setXYZ(i, x, y, z)
    this.vel.set([vx, vy, vz], i * 3)
    this.age.setX(i, -delay / this.style.life)
    this.live = this.style.life + delay + 0.1
    this.points.visible = true
  }

  update(delta: number): void {
    if (this.live <= 0) return
    this.live -= delta
    const p = this.pos.array as Float32Array
    const a = this.age.array as Float32Array
    const drag = Math.exp(-delta * this.style.drag)
    const life = this.style.life
    for (let i = 0; i < this.count; i++) {
      if (a[i] >= 1) continue
      a[i] = Math.min(1, a[i] + delta / life)
      if (a[i] < 0) continue
      for (let k = 0; k < 3; k++) {
        p[i * 3 + k] += this.vel[i * 3 + k] * delta
        this.vel[i * 3 + k] *= drag
      }
      p[i * 3 + 1] += this.style.rise * delta
      if (this.style.gravity) {
        this.vel[i * 3 + 1] -= this.style.gravity * delta
        // Lands and stays on the floor.
        if (p[i * 3 + 1] < 0.1) {
          p[i * 3 + 1] = 0.1
          this.vel[i * 3] *= 0.3
          this.vel[i * 3 + 1] = 0
          this.vel[i * 3 + 2] *= 0.3
        }
      }
    }
    this.pos.needsUpdate = true
    this.age.needsUpdate = true
    if (this.live <= 0) this.points.visible = false
  }
}

function puffMaterial(style: PuffStyle): ShaderMaterial {
  const f = (v: number) => v.toFixed(3)
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: !style.onTop,
    vertexShader: /* glsl */ `
      attribute float aAge;
      varying float vAge;
      void main() {
        vAge = aAge;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float across = mix(${f(style.from)}, ${f(style.to)}, sqrt(max(aAge, 0.0)));
        gl_PointSize = aAge < 0.0 || aAge >= 1.0 ? 0.0 : across * projectionMatrix[1][1] * 500.0 / -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying float vAge;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        if (r > 1.0 || vAge < 0.0) discard;
        float fade = smoothstep(0.0, 0.08, vAge) * (1.0 - vAge) * (1.0 - vAge);
        gl_FragColor = vec4(${style.colour.map(f).join(', ')}, (1.0 - r * r) * fade * ${f(style.alpha)});
      }`,
  })
}
