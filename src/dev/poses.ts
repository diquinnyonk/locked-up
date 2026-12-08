/**
 * Dev-only pose viewer (npm run dev, then /poses.html): one person per pose
 * in a row, under the game's own cel pipeline, so animation work can be
 * judged up close. `?pose=walk&t=0.4` freezes one pose at one moment;
 * `?cam=side` looks from the side. `?demo=loco` is a test bench for the
 * blends: people circling, speeding up from a stand to a sprint and back,
 * turning sharply, and stopping to fight or sit (`&clock=3.5` holds the
 * bench at that second, for screenshots).
 */
import { Mesh, PlaneGeometry, Vector3 } from 'three'
import { HEX, SUN_DIRECTION } from '../art/palette'
import { box } from '../art/shapes'
import { setToonSunDirection, toon } from '../art/toonMaterial'
import { Engine } from '../core/Engine'
import { CelPipeline } from '../render/CelPipeline'
import { type Body, Crowd, makeBody, type Pose } from '../render/Crowd'
import { People } from '../render/People'
import { SOLID_LAYER } from '../render/CelPipeline'

const q = new URLSearchParams(location.search)
const canvas = document.getElementById('viewport') as HTMLCanvasElement
const engine = new Engine(canvas, { capture: true })
const pipeline = new CelPipeline(1, 1)
engine.onResized((w, h) => pipeline.setSize(w, h))
engine.onRender((r, s, c) => pipeline.render(r, s, c))
setToonSunDirection(new Vector3().setFromSphericalCoords(1, Math.PI / 2 - SUN_DIRECTION.elevation, SUN_DIRECTION.azimuth))

const floor = new Mesh(new PlaneGeometry(40, 20).rotateX(-Math.PI / 2), toon(HEX.floorLino))
floor.layers.enable(SOLID_LAYER)
engine.scene.add(floor)

type Spec = { pose: Pose; speed: number; label: string; seat?: boolean; style?: Partial<Body> }
const all: Spec[] = [
  { pose: 'stand', speed: 0, label: 'idle', style: { tuft: true } },
  { pose: 'walk', speed: 2.2, label: 'walk', style: { beard: true, hair: HEX.hairBlack } },
  { pose: 'walk', speed: 5.4, label: 'run' },
  { pose: 'walk', speed: 1.3, label: 'sneak', style: { sneak: true } },
  { pose: 'stand', speed: 0, label: 'crouch', style: { sneak: true } },
  { pose: 'fight', speed: 0, label: 'fight', style: { top: HEX.prisonMaroon, tache: true, hair: HEX.hairRed } },
  { pose: 'sit', speed: 0, label: 'sit', seat: true },
  { pose: 'crawl', speed: 1.4, label: 'crawl' },
  { pose: 'crawl', speed: 0, label: 'crawlstill' },
  { pose: 'walk', speed: 2.0, label: 'officer', style: { top: HEX.guardShirt, trousers: HEX.guardTrousers, cap: true, uniform: true, tache: true, hair: null } },
  { pose: 'stand', speed: 0, label: 'chaplain', style: { top: HEX.ink, trousers: HEX.ink, hair: HEX.hairGrey, clergy: true } },
  { pose: 'stand', speed: 0, label: 'visitor', style: { top: HEX.dress, skirt: HEX.dress, hair: HEX.hairBlonde, longHair: true } },
  { pose: 'sleep', speed: 0, label: 'sleep', style: { stance: 0 } },
  { pose: 'sleep', speed: 0, label: 'sleep1', style: { stance: 1 } },
  { pose: 'sleep', speed: 0, label: 'sleep2', style: { stance: 2 } },
  { pose: 'sleep', speed: 0, label: 'sleep3', style: { stance: 3 } },
  { pose: 'talk', speed: 0, label: 'talk', style: { talking: true } },
  { pose: 'sit', speed: 0, label: 'eat', seat: true, style: { eating: true } },
  { pose: 'stand', speed: 0, label: 'folded', style: { stance: 1 } },
  { pose: 'stand', speed: 0, label: 'behind', style: { stance: 2, top: HEX.guardShirt, trousers: HEX.guardTrousers, cap: true, uniform: true, hair: null } },
  { pose: 'stand', speed: 0, label: 'hips', style: { stance: 3 } },
  { pose: 'search', speed: 0, label: 'search' },
  { pose: 'phone', speed: 0, label: 'phone' },
  { pose: 'cuffed', speed: 1.6, label: 'cuffed' },
  { pose: 'wave', speed: 0, label: 'wave' },
  { pose: 'wave', speed: 0, label: 'climb', style: { climbing: true } },
  { pose: 'stand', speed: 0, label: 'squat', style: { drill: 1 } },
  { pose: 'stand', speed: 0, label: 'curl', style: { drill: 2 } },
  { pose: 'sit', speed: 0, label: 'sitcurl', seat: true, style: { drill: 2 } },
  { pose: 'stand', speed: 0, label: 'pool', style: { cue: true } },
  { pose: 'stand', speed: 0, label: 'bat', style: { bat: true } },
  { pose: 'walk', speed: 2.4, label: 'torch', style: { torch: true, top: HEX.guardShirt, trousers: HEX.guardTrousers, cap: true, uniform: true, hair: null } },
  { pose: 'stand', speed: 0, label: 'radio', style: { radio: true, top: HEX.guardShirt, trousers: HEX.guardTrousers, cap: true, uniform: true, hair: null } },
  { pose: 'sit', speed: 0, label: 'sitlean', seat: true, style: { stance: 1 } },
  { pose: 'sit', speed: 0, label: 'sitback', seat: true, style: { stance: 2 } },
  { pose: 'search', speed: 0, label: 'dig', style: { digging: true } },
  { pose: 'stand', speed: 0, label: 'throw', style: { throwT: 0 } },
  { pose: 'stand', speed: 0, label: 'splat', style: { snowy: 6 } },
]
const demo = q.get('demo') === 'loco' || q.get('demo') === 'getup'
// `?demo=getup`: one person punched from the front and behind in turn,
// going down and getting up again (with &clock= to hold a moment).
const getup = q.get('demo') === 'getup'
if (demo) {
  all.length = 0
  if (getup) all.push({ pose: 'stand', speed: 0, label: 'getup' }, { pose: 'stand', speed: 0, label: 'getup2' })
  else for (const label of ['circle', 'zigzag', 'stopstart']) all.push({ pose: 'walk', speed: 0, label })
}
const only = q.get('pose')
const specs = only ? all.filter((s) => s.label === only) : all
const crowd = q.get('old') ? new Crowd(16) : new People(16)
engine.scene.add(crowd.group)
const bodies = specs.map((s, i) => {
  const b = makeBody({ top: HEX.player, height: 1, build: 1.05, ...s.style })
  b.pose = s.pose
  b.speed = s.speed
  b.x = (i - (specs.length - 1) / 2) * 2.6
  b.z = 0
  b.yaw = q.get('yaw') !== null ? Number(q.get('yaw')) : q.get('cam') === 'side' ? Math.PI / 2 : 0.5
  if (s.seat) {
    const bench = new Mesh(box(1.2, 0.45, 0.45, { x: b.x, y: 0, z: b.z - 0.05 }, HEX.steel), toon(0xffffff, { tinted: true }))
    bench.layers.enable(SOLID_LAYER)
    engine.scene.add(bench)
  }
  crowd.paint(i, b)
  return b
})

const cam = engine.camera
const wide = Math.max(2.2, specs.length) * 2.6
if (q.get('cam') === 'side') cam.position.set(0, 1.2, wide * 0.5 + 1.5)
else cam.position.set(0, 2.6, wide * 0.42 + 1.5)
if (only) cam.position.set(q.get('cam') === 'side' ? 0 : 2.2, 1.3, 4.2)
if (only && q.get('cam') === 'top') cam.position.set(0, 5.5, 3.2)
if (demo) cam.position.set(0, 6, 11)
cam.lookAt(0, 0.6, 0)
// `?eye=x,y,z&at=x,y,z`: any camera, for poses the presets show badly.
if (q.get('eye')) {
  const [ex, ey, ez] = q.get('eye')!.split(',').map(Number)
  const [ax, ay, az] = (q.get('at') ?? '0,0.6,0').split(',').map(Number)
  cam.position.set(ex, ey, ez)
  cam.lookAt(ax, ay, az)
}
const freeze = q.get('t')
let t = 0
/** The bench's script: where each tester is and how fast, at time t. */
function bench(b: Body, i: number, time: number): void {
  if (getup) {
    // Down at 0.5 s (hit from in front, or from behind), up at 3 s.
    const cycle = time % 5
    b.x = i * 3 - 1.5
    b.z = 0
    b.yaw = 0.5
    b.speed = 0
    const was = b.pose
    b.pose = cycle > 0.5 && cycle < 3 ? 'down' : 'stand'
    if (b.pose === 'down' && was !== 'down') {
      b.hitFromX = b.x + Math.sin(b.yaw) * (i ? -1 : 1)
      b.hitFromZ = b.z + Math.cos(b.yaw) * (i ? -1 : 1)
    }
    b.poseTime = time
    return
  }
  const cycle = time % 12
  // 0..1..0 over twelve seconds: stand, walk, run, sprint, and back.
  const effort = Math.max(0, Math.sin((cycle / 12) * Math.PI) * 1.25 - 0.1)
  const speed = effort * 6
  b.speed = speed
  b.pose = 'walk'
  b.poseTime = time
  if (i === 0) {
    const a = (b.stride * 0.06) % (Math.PI * 2)
    b.x = -6 + Math.sin(a) * 2.5
    b.z = Math.cos(a) * 2.5
    b.yaw = a + Math.PI / 2
    b.stride += speed * (1 / 60) * 3.2
  } else if (i === 1) {
    b.speed = 3.2
    const leg = Math.floor(time / 1.6) % 2
    b.yaw = leg ? 0.9 : -0.9
    b.x = Math.sin(time * 0.3) * 1.5
    b.z = 0
  } else {
    const phase = time % 8
    if (phase < 2) b.speed = 0
    else if (phase < 4) b.speed = 2
    else if (phase < 5) b.speed = 5.5
    else if (phase < 6.5) {
      b.speed = 0
      b.pose = 'fight'
    } else b.speed = 0
    b.x = 6
    b.z = 0
    b.yaw = 0.4
  }
}
function tick(delta: number): void {
  t += delta
  if (demo) {
    const hold = q.get('clock')
    if (hold !== null) {
      // Run the bench up to the held moment in small steps, once.
      if (t === delta) for (let s = 0; s < Number(hold); s += 1 / 60) {
        bodies.forEach((b, i) => bench(b, i, s))
        crowd.update(bodies, 1 / 60)
      }
      return
    }
    bodies.forEach((b, i) => bench(b, i, t))
    crowd.update(bodies, delta)
    return
  }
  if (freeze !== null) {
    for (const b of bodies) {
      b.poseTime = Number(freeze)
      b.stride = Number(freeze) * 3.2 * b.speed
      // A table-tennis player is in a rally: a stroke every 1.7 s.
      if (b.bat) b.rally = 1.7 - (Number(freeze) % 1.7)
      if (b.throwT != null) b.throwT = Number(freeze) % 1.45
      if (b.snowy != null) b.snowy = 6 - (Number(freeze) % 6)
    }
    crowd.update(bodies, 0)
  } else {
    for (const b of bodies) if (b.bat) b.rally = 1.7 - (t % 1.7)
    for (const b of bodies) if (b.throwT != null) b.throwT = (t % 2.2) < 1.45 ? t % 2.2 : 1.45
    crowd.update(bodies, delta)
  }
  for (const b of bodies) if (b.speed) b.x += 0
}
engine.onUpdate((delta) => {
  tick(delta)
  if ('cull' in crowd) crowd.cull(bodies, cam)
  // `&blink=0.5` holds every pair of eyes that far shut, to judge the lids.
  const shut = q.get('blink')
  if (shut !== null)
    crowd.group.traverse((o) => {
      const u = ((o as Mesh).material as { uniforms?: Record<string, { value: unknown }> } | undefined)?.uniforms?.uBlink
      if (u) u.value = Number(shut)
    })
})
engine.start()
;(window as unknown as { __ready: boolean }).__ready = true
