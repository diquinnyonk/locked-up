import { HEX } from '../art/palette'
import { type Body, type Pose, makeBody, strike } from '../render/Crowd'
import type { ItemId } from '../game/Items'
import { type CellInfo, type Door, TILE, blockOfZone } from '../world/Grid'
import { prisonerName, voiceSlug } from './names'
import { Agent } from './Agent'
import { GANGS, type GangId } from './Gangs'
import { type Node, type Status, bt, traced } from './BehaviourTree'
import type { Guard } from './Guard'
import type { World } from './World'
import { TREE } from '../world/Dynamic'

/**
 * A prisoner. Twenty to a wing, two to a cell.
 *
 *   select
 *   ├─ knocked out ............................. lie there
 *   ├─ cuffed by an officer .................... stand and take it
 *   ├─ in a fight .............................. swing at whoever it is
 *   ├─ landing kicking off at night ............ bang the door, shout
 *   ├─ brawl nearby ............................ hotheads join, the rest back off
 *   ├─ gang, and you are fair game ............. come for you
 *   ├─ saw you up to something (snitch) ........ tell an officer
 *   ├─ lights out .............................. bunk
 *   ├─ bang-up ................................. back to the cell
 *   └─ the regime .............................. meals, work, yard, association
 *
 * Each one remembers you: `trust` goes up with Greggs vouchers and favours, `grudge`
 * with every punch and every time your trouble lands on them. Snitches who
 * see a report pay off report more readily; the gang's grudge feeds the
 * prison-wide hostility that decides how this ends if you never get out.
 */
export type Temperament = 'lag' | 'gang' | 'snitch' | 'hothead' | 'old' | 'fixer'


const WALK = 2.2
const RUN = 4.6

/** What a fixer will sell you, for Greggs vouchers. */
export const STOCK: ItemId[][] = [
  ['razor', 'lighter', 'sleepingPills'],
  ['wire', 'tape'],
  ['battery', 'lighter', 'sleepingPills'],
  ['screwdriver', 'tape'],
  ['sock', 'poolBall', 'sleepingPills'],
]

export interface ActivitySpot {
  x: number
  z: number
  pose: Pose
  yaw?: number
  dwell: number
  /** A meal: they eat while they sit. */
  eat?: boolean
  /** A workout in the gym: 1 squats, 2 curls. */
  drill?: number
  /** Stood admiring the canteen Christmas tree. */
  tree?: boolean
  /** On the treadmill: the pace to jog at, and the belt's height. */
  jog?: number
  /** Playing pool, cue in hand. */
  cue?: boolean
  /** Playing table tennis, bat in hand. */
  bat?: boolean
}

export class Prisoner extends Agent {
  readonly role: 'prisoner' = 'prisoner'
  name: string
  readonly cell: CellInfo
  readonly bunk: number
  temperament: Temperament
  /** Which firm, if any, and whether they run it. */
  gang: GangId | null = null
  leader = false
  sells: ItemId[]
  private readonly tree: Node<Prisoner>

  trust = 0.15
  grudge = 0
  hp = 10
  fighting = false
  fightTarget: Prisoner | 'player' | null = null
  /** A shiv out: hits three times as hard, and shows in the hand. */
  armed = false
  /** Seconds left coming after you (an unflushed toilet, a trespass). */
  hunt = 0
  /** How long you have been standing in their cell while they watch. */
  trespass = 0
  private punchTimer = 0
  cuffed = 0
  /** Saw you crafting or carrying: off to tell someone. */
  report = false
  reportsMade = 0
  private spot: ActivitySpot | null = null
  private spotTimer = 0
  private lastPeriod = ''
  fearTimer = 0
  isCellmate = false
  /** The last punch they took was yours: jobs that want someone flattened check this. */
  lastHitByPlayer = false

  readonly index: number

  constructor(index: number, cell: CellInfo, bunk: number, world: World, rng: () => number) {
    const skins = [HEX.skin, HEX.skinTan, HEX.skinDeep, HEX.skinPale, HEX.skin]
    const hairs = [HEX.hairBlack, HEX.hairBrown, HEX.hairBlonde, HEX.hairGrey, HEX.hairRed, null]
    const roll = rng()
    const temperament: Temperament =
      roll < 0.1 ? 'snitch' : roll < 0.34 ? 'hothead' : roll < 0.44 ? 'old' : roll < 0.52 ? 'fixer' : 'lag'
    const body: Body = makeBody({
      top: rng() < 0.15 ? HEX.prisonBlue : HEX.prisonGrey,
      trousers: HEX.prisonGreyDark,
      skin: skins[Math.floor(rng() * skins.length)],
      beard: rng() < (temperament === 'old' ? 0.5 : 0.22),
      tache: rng() < 0.15,
      tuft: rng() < 0.25,
      hair: temperament === 'old' ? HEX.hairGrey : hairs[Math.floor(rng() * hairs.length)],
    })
    super(body, world)
    this.index = index
    this.cell = cell
    this.bunk = bunk
    this.block = cell.block
    this.temperament = temperament
    this.name = prisonerName(index)
    this.voiceId = voiceSlug(this.name)
    this.sells = temperament === 'fixer' ? STOCK[index % STOCK.length] : []
    if (temperament === 'old') this.trust = 0.3
    const b = cell.bunks[bunk]
    body.x = b.x + (bunk === 0 ? 0.55 : 0)
    body.z = b.z
    this.tree = buildPrisonerTree(world)
  }

  canUse(door: Door): boolean {
    if (this.ko > 0) return false
    const period = this.world.clock.period
    if (period === 'lightsOut') return door.cell === this.cell.zone && door.openness > 0.5
    if (door.kind === 'cell') return door.cell === this.cell.zone || !door.locked || door.openness > 0.5 || blockOfZone(door.cell ?? '') === this.block
    if (door.kind === 'room') return true
    if (door.kind === 'gate') return true
    return false
  }

  /** Signed up to a firm. Members wear its colour; the leader takes its name. */
  joinGang(gang: GangId, leader: boolean): void {
    this.gang = gang
    this.leader = leader
    this.temperament = 'gang'
    this.trust = 0
    this.body.top = GANGS[gang].hex
    if (leader) {
      this.name = `${GANGS[gang].leaderNick} ${this.name.split(' ').pop()}`
      // The boss of a firm always sounds like the boss.
      this.voiceId = voiceSlug(GANGS[gang].leaderNick)
    }
  }

  /** Will back you when it kicks off: a mate you have won over, or a member of a firm you have paid. */
  get supporter(): boolean {
    if (this.gang) return this.world.memory.backing(this.gang, this.world.clock.minutes)
    return this.trust >= 0.6 && this.temperament !== 'snitch'
  }

  tick(): void {
    this.tree.tick(this)
  }

  /** Hit by someone. Returns true if that put them down. */
  hit(damage: number, by: Prisoner | 'player'): boolean {
    this.hp -= damage
    if (by !== 'player') strike(this.body, by.body, 0.3 + damage * 0.08)
    this.lastHitByPlayer = by === 'player'
    if (by === 'player') {
      this.grudge = Math.min(1, this.grudge + 0.25)
      this.trust = Math.max(0, this.trust - 0.3)
      if (this.gang) this.world.memory.annoy(this.gang, this.leader ? 0.2 : 0.06)
    }
    if (this.hp <= 0) {
      this.ko = 14
      this.hp = 10
      this.fighting = false
      this.fightTarget = null
      this.stop()
      return true
    }
    if (this.temperament === 'old' || this.temperament === 'snitch') {
      this.fearTimer = 6
      return false
    }
    this.fighting = true
    this.fightTarget = by
    return false
  }

  /** An officer has hold of them. */
  subdue(): void {
    this.fighting = false
    this.fightTarget = null
    this.cuffed = 6
    if (this.world.riot.byPlayer) {
      this.grudge = Math.min(1, this.grudge + 0.15)
      // A firm you paid takes its lumps; anyone else blames you.
      if (this.gang && !this.supporter) this.world.memory.annoy(this.gang, 0.03)
    }
  }

  frame(delta: number): void {
    if (this.cuffed > 0) this.cuffed -= delta
    if (this.fearTimer > 0) this.fearTimer -= delta
    this.punchTimer -= delta
    this.spotTimer -= delta
  }

  /** Asked over to a spot (a game with the player): they go there and
   *  stay as long as it says, unless the period changes. */
  invite(spot: ActivitySpot): void {
    this.spot = spot
    this.spotTimer = spot.dwell + 8
  }

  /** What they are up to now, if they have settled on anything. */
  get doing(): ActivitySpot | null {
    return this.spotTimer > 0 ? this.spot : null
  }

  /** Spot for the current period, picked fresh each time it runs out. */
  activity(): ActivitySpot {
    const w = this.world
    const period = w.clock.period
    if (period !== this.lastPeriod) {
      this.lastPeriod = period
      this.spot = null
    }
    if (this.spot && this.spotTimer > 0) return this.spot
    const rng = w.rng
    const f = w.fixtures
    const anyTile = (zone: string, pose: Pose = 'stand', dwell = 6): ActivitySpot => {
      const t = w.grid.randomTileIn(zone, rng)
      return { x: (t.tx + 0.5) * TILE + (rng() - 0.5), z: (t.ty + 0.5) * TILE + (rng() - 0.5), pose, dwell }
    }
    // Nobody takes a place someone else has already: a seat on a bench, a
    // washer, a phone. Up to a few tries for a free one, then elsewhere.
    const others = w.prisoners.filter((o) => o !== this && o.spot)
    const free = (s: ActivitySpot, r: number) => !others.some((o) => Math.abs(o.spot!.x - s.x) < r && Math.abs(o.spot!.z - s.z) < r)
    const pick = (make: () => ActivitySpot, r = 0.75, tries = 6): ActivitySpot | null => {
      for (let i = 0; i < tries; i++) {
        const s = make()
        if (free(s, r)) return s
      }
      return null
    }
    /** A seat along a bench (or a pew), the seats a body's width apart. */
    const seat = (half: number) => {
      const n = Math.max(1, Math.floor((half * 2) / 0.8) + 1)
      const k = Math.floor(rng() * n)
      return n === 1 ? 0 : -half + (k * (half * 2)) / (n - 1)
    }
    /**
     * The gym, on the kit: working the punchbag, a jog on the treadmill, curls sat on a press
     * bench, squats on the mat, curls at the dumbbell rack; or, with the
     * kit taken, shadow-boxing in a free corner.
     */
    const workout = (dwell: number): ActivitySpot => {
      const r = rng()
      const bag = f.punchbag
      const kit: ActivitySpot | null =
        r < 0.17
          ? { x: bag.x + (rng() - 0.5) * 0.3, z: bag.z + 0.85, pose: 'fight', yaw: Math.PI, dwell }
          : r < 0.3
          ? { x: f.treadmill.x, z: f.treadmill.z + 0.2, pose: 'walk', yaw: Math.PI, dwell, jog: 2.4 + rng() * 0.8 }
          : r < 0.47 && f.gymBenches.length
            ? (() => {
                const b = f.gymBenches[Math.floor(rng() * f.gymBenches.length)]
                return { x: b.x, z: b.z + 0.3, pose: 'sit' as Pose, yaw: rng() < 0.5 ? Math.PI / 2 : -Math.PI / 2, dwell, drill: 2 }
              })()
            : r < 0.75
              ? { x: f.gymMat.x + (rng() - 0.5) * 3, z: f.gymMat.z + (rng() - 0.5) * 1.2, pose: 'stand', yaw: 0, dwell, drill: 1 }
              : { x: f.dumbbells.x + (rng() - 0.5) * 1.6, z: f.dumbbells.z + 0.8, pose: 'stand', yaw: 0, dwell, drill: 2 }
      return kit && free(kit, 0.75) ? kit : anyTile('gym', 'fight', dwell)
    }
    const cellSpot = (): ActivitySpot => {
      const b = this.cell.bunks[this.bunk]
      return this.bunk === 0
        ? { x: b.x + 0.55, z: b.z, pose: 'sit', yaw: Math.PI / 2, dwell: 20 }
        : { x: b.x, z: b.z, pose: 'sit', yaw: -Math.PI / 2, dwell: 20 }
    }
    let spot: ActivitySpot
    switch (period) {
      case 'breakfast':
      case 'lunch':
      case 'dinner': {
        const benches = f.benches.filter((b) => b.zone === 'hub')
        const meal = () => {
          const b = benches[Math.floor(rng() * benches.length)]
          return { x: b.x + seat(1.6), z: b.z, pose: 'sit' as Pose, yaw: b.z > 40 ? Math.PI : 0, dwell: 25, eat: true }
        }
        spot = pick(meal, 0.6, 10) ?? meal()
        break
      }
      case 'work':
        if (this.block === 'A' || this.block === 'B') {
          // A washer each, a few more about the room; the rest clean the block.
          const washer = () => {
            const m = f.washers[Math.floor(rng() * f.washers.length)]
            return { x: m.x + (rng() - 0.5) * 0.4, z: m.z + 0.3, pose: 'search' as Pose, yaw: Math.PI, dwell: 10 }
          }
          spot = (rng() < 0.6 ? pick(washer, 0.8) : null) ?? pick(() => anyTile('laundry'), 1.1) ?? pick(() => anyTile(`block${this.block}`, 'search', 5), 1.1) ?? anyTile(`block${this.block}`, 'search', 5)
        } else spot = pick(() => anyTile(`block${this.block}`, 'search', 5), 1.1) ?? anyTile(`block${this.block}`, 'search', 5)
        break
      case 'yard': {
        const r = rng()
        if (r < 0.3) {
          const benches = f.benches.filter((b) => b.zone === 'yard')
          spot =
            pick(() => {
              const b = benches[Math.floor(rng() * benches.length)]
              return { x: b.x + seat(1.0), z: b.z, pose: 'sit', dwell: 20 }
            }, 0.6) ?? pick(() => anyTile('yard', 'stand', 6), 0.8) ?? anyTile('yard', 'stand', 6)
        } else if (r > 0.88) spot = pick(() => workout(12), 1.0) ?? pick(() => anyTile('yard', 'stand', 6), 0.8) ?? anyTile('yard', 'stand', 6)
        else {
          // Most join someone already standing about, their own firm's
          // first, and face them: the yard falls into little knots.
          const standing = w.prisoners.filter((o) => o !== this && o.spot?.pose === 'stand' && w.grid.zoneAtWorld(o.spot.x, o.spot.z) === 'yard')
          const mates = standing.filter((o) => o.gang === this.gang)
          const pool = mates.length && rng() < 0.7 ? mates : standing
          const near = (o: Prisoner) => w.prisoners.filter((q) => q.spot && Math.abs(q.spot.x - o.spot!.x) + Math.abs(q.spot.z - o.spot!.z) < 2.5).length
          const host = rng() < 0.65 && pool.length ? pool[Math.floor(rng() * pool.length)] : null
          // A place in the ring round them that nobody else in the knot
          // has, a shoulder's width from the next: a few tries round it.
          let x = 0
          let z = 0
          let room = false
          for (let i = 0; host && i < 8 && !room; i++) {
            const a = rng() * Math.PI * 2
            x = host.spot!.x + Math.sin(a) * 1.15
            z = host.spot!.z + Math.cos(a) * 1.15
            room = w.grid.zoneAtWorld(x, z) === 'yard' && !others.some((o) => o !== host && Math.hypot(o.spot!.x - x, o.spot!.z - z) < 0.8)
          }
          if (host && room && near(host) < 4) {
            spot = { x, z, pose: 'stand', yaw: Math.atan2(host.spot!.x - x, host.spot!.z - z), dwell: 8 + rng() * 10 }
          } else spot = pick(() => anyTile('yard', 'stand', 4 + rng() * 8), 0.8) ?? anyTile('yard', 'stand', 4 + rng() * 8)
        }
        break
      }
      case 'association':
      case 'evening': {
        const r = rng()
        const m = w.clock.minuteOfDay
        const visiting = m >= 14 * 60 + 30 && m < 15 * 60 + 30
        if (visiting && r < 0.1 && f.visitTables.length) {
          const t = f.visitTables[this.index % f.visitTables.length]
          spot = { x: t.x, z: t.z + 0.9, pose: 'sit', yaw: Math.PI, dwell: 40 }
        } else if (r < 0.27) {
          // The annexes: lifting in the gym, a snooze in the library, or a
          // quiet word with the Almighty in the chapel.
          const room = ['gym', 'library', 'chapel'][Math.floor(rng() * 3)]
          if (room === 'chapel' && f.pews.length) {
            spot =
              pick(() => {
                const pew = f.pews[Math.floor(rng() * f.pews.length)]
                return { x: pew.x, z: pew.z + seat(0.8), pose: 'sit', yaw: -Math.PI / 2, dwell: 20 }
              }, 0.6) ?? anyTile('hub', 'stand', 10)
          } else spot = pick(() => (room === 'gym' ? workout(15) : anyTile(room, 'sit', 15)), 1.0) ?? anyTile('hub', 'stand', 10)
        } else if (r < 0.35) {
          // A game of pool: a player at the rim with a cue, leaning in to
          // take their shots; the rest stand back and watch the table.
          const pt = f.poolTable
          const playing = pick(() => {
            const end = rng() < 0.35
            const side = rng() < 0.5 ? -1 : 1
            const along = (rng() - 0.5) * (end ? 1.4 : 3.0)
            const x = end ? pt.x + side * 2.6 : pt.x + along
            const z = end ? pt.z + along : pt.z + side * 1.7
            return { x, z, pose: 'stand' as Pose, yaw: Math.atan2(pt.x + (end ? 0 : along * 0.3) - x, pt.z - z), dwell: 16, cue: true }
          }, 1.4, 3)
          const a = rng() * Math.PI * 2
          const wx = pt.x + Math.cos(a) * 2.9
          const wz = pt.z + Math.sin(a) * 1.9
          spot = rng() < 0.55 && playing ? playing : { x: wx, z: wz, pose: 'stand', yaw: Math.atan2(pt.x - wx, pt.z - wz), dwell: 12 }
        } else if (r < 0.42) {
          // Table tennis: one at each end, facing down the table.
          const tt = f.pingTable
          const end = rng() < 0.5 ? -1 : 1
          const at = { x: tt.x + end * 2.05, z: tt.z + (rng() - 0.5) * 0.3, pose: 'stand' as Pose, yaw: end < 0 ? Math.PI / 2 : -Math.PI / 2, dwell: 25, bat: true }
          const other = { ...at, x: tt.x - end * 2.05, yaw: -at.yaw }
          spot = pick(() => at, 0.9, 1) ?? pick(() => other, 0.9, 1) ?? anyTile('games', 'sit', 15)
        } else if (r < 0.5) spot = pick(() => anyTile('games', 'sit', 15), 1.0) ?? anyTile('hub', 'stand', 10)
        else if (r < 0.65) {
          // A phone to yourself; the rest queue up behind, or give up.
          spot =
            pick(() => {
              const ph = f.phones[Math.floor(rng() * f.phones.length)]
              return { x: ph.x, z: ph.z - 0.6, pose: 'phone', yaw: Math.PI, dwell: 15 }
            }, 0.5) ??
            pick(() => {
              const ph = f.phones[Math.floor(rng() * f.phones.length)]
              return { x: ph.x + (rng() - 0.5) * 0.3, z: ph.z - 1.5, pose: 'stand', yaw: Math.PI, dwell: 10 }
            }, 0.6) ??
            anyTile('hub', 'stand', 10)
        } else if (r < 0.75) {
          spot =
            pick(() => {
              const sh = f.showerHeads[Math.floor(rng() * f.showerHeads.length)]
              return { x: sh.x, z: sh.z, pose: 'stand', dwell: 10 }
            }, 0.6) ?? anyTile('hub', 'stand', 10)
        } else if (r < 0.88 && w.season === 'christmas' && rng() < 0.45) {
          // Christmas: a stand in front of the canteen tree, looking it up
          // and down, lights and all.
          spot =
            pick(() => {
              // In front of it and to the room side: the wall is close on its right.
              const a = Math.PI * (0.72 + rng() * 0.4)
              const d = 1.6 + rng() * 0.5
              const x = TREE.x + Math.sin(a) * d
              const z = TREE.z - Math.cos(a) * d
              return { x, z, pose: 'stand', yaw: Math.atan2(TREE.x - x, TREE.z - z), dwell: 8 + rng() * 6, tree: true }
            }, 0.8) ?? anyTile('hub', 'stand', 10)
        } else if (r < 0.88) spot = pick(() => anyTile('hub', 'stand', 10), 0.9) ?? anyTile('hub', 'stand', 10)
        else spot = cellSpot()
        break
      }
      case 'unlock':
        spot = rng() < 0.5 ? cellSpot() : anyTile(`block${this.block}`, 'stand', 6)
        break
      default:
        spot = cellSpot()
    }
    this.spot = spot
    this.spotTimer = spot.dwell + 8
    return spot
  }

  /** Swing at the current target. */
  brawl(): Status {
    const w = this.world
    const t = this.fightTarget
    if (!t) {
      this.fighting = false
      return 'failure'
    }
    const tx = t === 'player' ? w.player.body.x : t.x
    const tz = t === 'player' ? w.player.body.z : t.z
    if ((t !== 'player' && (t.ko > 0 || t.cuffed > 0)) || (t === 'player' && (w.player.inVent || w.player.health <= 0))) {
      this.fighting = false
      this.fightTarget = null
      return 'failure'
    }
    const d = this.distanceTo(tx, tz)
    if (d > 14) {
      this.fighting = false
      this.fightTarget = null
      return 'failure'
    }
    if (d > 1.1) {
      this.body.pose = 'walk'
      return this.goToWorld(tx, tz, RUN, 0.9)
    }
    this.stop()
    this.face(tx, tz)
    this.body.pose = 'fight'
    if (this.punchTimer <= 0) {
      this.punchTimer = 0.7 + w.rng() * 0.5
      w.emit({ x: this.x, z: this.z, radius: 12, kind: 'fight' })
      if (w.rng() < 0.65) {
        if (t === 'player') w.hurtPlayer(this.armed ? 20 : this.temperament === 'gang' ? 9 : 6, this)
        else t.hit(2 + Math.floor(w.rng() * 2), this)
      }
    }
    return 'running'
  }
}

function nearestGuard(world: World, x: number, z: number): { g: Guard; d: number } | null {
  let best: { g: Guard; d: number } | null = null
  for (const g of world.guards) {
    if (g.ko > 0) continue
    const d = Math.hypot(g.x - x, g.z - z)
    if (!best || d < best.d) best = { g, d }
  }
  return best
}

function buildPrisonerTree(world: World): Node<Prisoner> {
  const p = world.player

  const knockedOut = bt.sequence<Prisoner>(
    'knocked out',
    bt.when('ko', (s) => s.ko > 0),
    traced('lie there', (s) => {
      s.stop()
      s.body.pose = 'down'
      return 'running'
    }),
  )

  const cuffed = bt.sequence<Prisoner>(
    'cuffed',
    bt.when('held', (s) => s.cuffed > 0),
    traced('take it', (s) => {
      s.stop()
      s.body.pose = 'cuffed'
      return 'running'
    }),
  )

  const fight = bt.sequence<Prisoner>(
    'fight',
    bt.when('fighting', (s) => s.fighting),
    traced('brawl', (s) => s.brawl()),
  )

  const nightRiot = bt.sequence<Prisoner>(
    'night riot',
    bt.when('landing kicking off', (s) => world.riot.active && world.riot.night && world.riot.block === s.block),
    bt.when('in cell', (s) => s.zone === s.cell.zone),
    traced('bang the door', (s) => {
      s.stop()
      s.body.pose = s.supporter || world.rng() < 0.5 ? 'wave' : 'stand'
      const d = s.cell.door
      s.face((d.tx + 0.5) * TILE, (d.ty + 0.5) * TILE)
      if (world.rng() < 0.04) s.say(['Screws out!', 'Oi oi oi!', 'We want proper gravy!', 'Free the telly!', 'Bring back the custard!'][Math.floor(world.rng() * 5)], 1.5)
      return 'running'
    }),
  )

  const dayRiot = bt.sequence<Prisoner>(
    'brawl nearby',
    bt.when('riot', (s) => world.riot.active && !world.riot.night && s.distanceTo(world.riot.x, world.riot.z) < 16),
    traced('join in or back off', (s) => {
      if (s.temperament === 'hothead' || s.temperament === 'gang' || (s.supporter && world.riot.byPlayer)) {
        let best: Prisoner | null = null
        let bd = 8
        for (const o of world.prisoners) {
          if (o === s || o.ko > 0 || o.cuffed > 0) continue
          if (s.supporter && o.supporter) continue
          const d = s.distanceTo(o.x, o.z)
          if (d < bd) {
            bd = d
            best = o
          }
        }
        if (best) {
          s.fighting = true
          s.fightTarget = best
          if (world.rng() < 0.3) s.say(['Come on then!', 'Have it!', 'You what?!', "That's for the custard!", 'Not the face!'][Math.floor(world.rng() * 5)], 1.4)
          return 'running'
        }
      }
      // Back away from the middle of it.
      const dx = s.x - world.riot.x
      const dz = s.z - world.riot.z
      const d = Math.max(0.1, Math.hypot(dx, dz))
      s.body.pose = 'walk'
      const st = s.goToWorld(s.x + (dx / d) * 6, s.z + (dz / d) * 6, WALK * 1.3, 1)
      if (st === 'failure') {
        s.body.pose = 'stand'
        s.face(world.riot.x, world.riot.z)
      }
      return 'running'
    }),
  )

  const gangHunt = bt.sequence<Prisoner>(
    'gang',
    bt.when('gang', (s) => !!s.gang && (s.grudge > 0.5 || world.memory.gangs[s.gang].hostility > 0.55)),
    bt.when('you are close and alone', (s) => {
      if (p.inVent || p.health <= 0 || world.clock.locked) return false
      if (s.distanceTo(p.body.x, p.body.z) > 9) return false
      const g = nearestGuard(world, p.body.x, p.body.z)
      return !g || g.d > 13
    }),
    traced('come for you', (s) => {
      if (s.speechTimer <= 0) s.say([`${GANGS[s.gang!].name} send their regards.`, `Wrong place, ${p.name}.`, 'Nowhere to run in here.'][Math.floor(world.rng() * 3)], 2)
      s.fighting = true
      s.fightTarget = 'player'
      return 'running'
    }),
  )

  // Coming for you: they have worked out what you did, and they will find
  // you. Close enough, it turns into a fight.
  const hunt = bt.sequence<Prisoner>(
    'after you',
    bt.when('hunting you', (s) => s.hunt > 0 && !world.clock.locked && !p.inVent && p.health > 0),
    traced('find you', (s) => {
      const d = s.distanceTo(p.body.x, p.body.z)
      if (d < 9) {
        s.fighting = true
        s.fightTarget = 'player'
        return 'running'
      }
      s.body.pose = 'walk'
      s.goToWorld(p.body.x, p.body.z, RUN, 1)
      return 'running'
    }),
  )

  const flee = bt.sequence<Prisoner>(
    'scared',
    bt.when('frightened', (s) => s.fearTimer > 0),
    traced('get away', (s) => {
      const dx = s.x - p.body.x
      const dz = s.z - p.body.z
      const d = Math.max(0.1, Math.hypot(dx, dz))
      s.body.pose = 'walk'
      s.goToWorld(s.x + (dx / d) * 5, s.z + (dz / d) * 5, RUN, 1)
      return 'running'
    }),
  )

  const snitch = bt.sequence<Prisoner>(
    'snitch',
    bt.when('saw something', (s) => s.report),
    traced('tell an officer', (s) => {
      const g = nearestGuard(world, s.x, s.z)
      if (!g || world.clock.locked) {
        s.report = false
        return 'failure'
      }
      s.body.pose = 'walk'
      const st = s.goToWorld(g.g.x, g.g.z, WALK * 1.3, 1.4)
      if (st === 'success') {
        s.say(`Guv... ${p.name}'s carrying. You didn't hear it from me. I'm not here.`, 2.5)
        g.g.searchTarget = true
        s.report = false
        s.reportsMade++
      } else if (st === 'failure') s.report = false
      return 'running'
    }),
  )

  const sleep = bt.sequence<Prisoner>(
    'lights out',
    bt.when('locked', () => world.clock.locked),
    traced('bunk', (s) => {
      const bed = s.cell.bunks[0]
      s.stop()
      s.body.pose = 'sleep'
      s.body.x = bed.x
      s.body.z = bed.z + 1.1
      s.body.y = s.bunk === 0 ? 0.62 : 1.72
      s.body.yaw = 0
      // Forget whatever they last turned to look at, or the legs keep
      // swinging the body round to face it and they end up off the bunk.
      s.lookYaw = null
      return 'running'
    }),
  )

  const regime = traced<Prisoner>('the regime', (s) => {
    s.body.y = 0
    const spot = s.activity()
    // Bang-up is a hurry: officers chivvy everyone along.
    const st = s.goToWorld(spot.x, spot.z, world.clock.period === 'bangUp' ? WALK * 1.6 : WALK, 0.45)
    if (st === 'running') {
      s.body.pose = 'walk'
      s.body.eating = false
      s.body.drill = 0
      s.body.cue = false
      s.body.bat = false
      s.treadmill = 0
      return 'running'
    }
    s.body.pose = spot.pose
    // Stepped up onto the treadmill's belt.
    s.treadmill = spot.jog ?? 0
    if (spot.jog) s.body.y = 0.2
    s.body.eating = !!spot.eat
    s.body.drill = spot.drill ?? 0
    s.body.cue = !!spot.cue
    s.body.bat = !!spot.bat
    if (spot.yaw != null) s.lookYaw = spot.yaw
    // Watch the player if they are close and up to something.
    if (s.temperament === 'snitch' && (p.dodgy > 0 || p.disguise) && s.distanceTo(p.body.x, p.body.z) < 7 && !s.report && s.grudge + 0.4 + s.reportsMade * 0.15 > world.rng() * 1.2) {
      if (world.grid.sightClear(s.x, s.z, p.body.x, p.body.z)) s.report = true
    }
    return 'running'
  })

  return bt.select<Prisoner>('prisoner', knockedOut, cuffed, fight, nightRiot, dayRiot, hunt, gangHunt, flee, snitch, sleep, regime)
}

