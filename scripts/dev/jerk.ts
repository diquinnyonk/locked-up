/**
 * How smoothly people move: drives one person through stand, walk, run,
 * sprint, sharp turns, a stop into a fight, sitting and standing, at 60fps,
 * and reports how far any bone's frame departs from the midpoint of the
 * frames either side of it (the "kink", in degrees). Steady motion, however
 * fast, has almost none; a pop, a snap or a cut-off clip shows as a spike.
 *
 *   npx tsx scripts/dev/jerk.ts
 */
import { Quaternion } from 'three'
import { type Body, makeBody, type Pose } from '../../src/render/Crowd'
import { Person } from '../../src/render/People'
import { mulberry32 } from '../../src/core/random'

// The same little differences every run (idle phase, tempo, blinks), so two
// runs can be compared: cosmetic randomness draws from Math.random.
Math.random = mulberry32(7)

const p = new Person()
const b = makeBody({})
p.dress(b, 0)
const dt = 1 / 60
type Step = { until: number; speed: number; pose?: Pose; yaw?: number; style?: Partial<Body> }
const script: Step[] = [
  { until: 1, speed: 0 },
  { until: 2.5, speed: 2 },
  { until: 3.2, speed: 3.4 }, // hovering at the walk/run edge
  { until: 3.6, speed: 3.0 },
  { until: 4.0, speed: 3.5 },
  { until: 5.5, speed: 6 },
  { until: 6.0, speed: 6, yaw: Math.PI / 2 }, // a hard turn at a sprint
  { until: 6.4, speed: 0 }, // a dead stop
  { until: 8.5, speed: 0, pose: 'fight' },
  { until: 9.5, speed: 0 },
  { until: 11, speed: 0, pose: 'sit' },
  { until: 12, speed: 1.5, yaw: Math.PI },
  { until: 13, speed: 0, pose: 'phone' },
  { until: 14, speed: 2.2, pose: 'cuffed' },
  { until: 14.6, speed: 0 },
  { until: 16.5, speed: 0, pose: 'down' }, // knocked down
  { until: 18.5, speed: 0 }, // and up again
  // The laid-over poses, each in and out of a walk.
  { until: 20.5, speed: 0, pose: 'sit', style: { eating: true } },
  { until: 21.2, speed: 2 },
  { until: 23.5, speed: 0, pose: 'stand', style: { drill: 1 } },
  { until: 24.2, speed: 2 },
  { until: 26.5, speed: 0, pose: 'stand', style: { drill: 2 } },
  { until: 27.2, speed: 2 },
  { until: 29.5, speed: 0, pose: 'search' },
  { until: 30.2, speed: 2 },
  { until: 32, speed: 0, pose: 'wave' },
  { until: 32.7, speed: 2 },
  { until: 37, speed: 0, pose: 'stand', style: { uniform: true } }, // long enough to settle into a stance
  { until: 38, speed: 2, style: { torch: true } },
  { until: 39.5, speed: 0, pose: 'stand', style: { torch: true } },
  { until: 41, speed: 0, pose: 'fight', style: { torch: true } },
  { until: 43, speed: 0, pose: 'sit' }, // long enough to settle back or lean
  { until: 44, speed: 2 },
]
const END = script[script.length - 1].until
const plain = { eating: false, drill: 0, torch: false, uniform: false }
const hist: Map<string, Quaternion>[] = []
const q = new Quaternion()
const mid = new Quaternion()
const kinks: { t: number; bone: string; d: number; pose: string }[] = []
let t = 0
const poses: string[] = []
for (; t < END; t += dt) {
  const s = script.find((x) => t < x.until)!
  // Speed eases as the game's own movement does.
  b.speed += (s.speed - b.speed) * Math.min(1, dt * 10)
  const pose = s.pose ?? 'walk'
  b.poseTime = pose === b.pose ? b.poseTime + dt : 0
  b.pose = pose
  Object.assign(b, plain, s.style)
  if (s.yaw != null) b.yaw += (s.yaw - b.yaw) * Math.min(1, dt * 12)
  b.x += Math.sin(b.yaw) * b.speed * dt
  b.z += Math.cos(b.yaw) * b.speed * dt
  p.update(b, dt, true)
  p.root.updateMatrixWorld(true)
  const frame = new Map<string, Quaternion>()
  for (const bone of [p.root, ...p.bones]) {
    if (/IK|control|slot/.test(bone.name)) continue
    frame.set(bone.name || 'facing', bone.getWorldQuaternion(q).clone().normalize())
  }
  hist.push(frame)
  poses.push(b.pose)
  const n = hist.length
  if (n < 3) continue
  const [a, m, c] = [hist[n - 3], hist[n - 2], hist[n - 1]]
  for (const [name, qm] of m) {
    mid.copy(a.get(name)!).slerp(c.get(name)!, 0.5)
    kinks.push({ t: t - dt, bone: name, d: (mid.angleTo(qm) * 180) / Math.PI, pose: poses[n - 2] })
  }
}
// A seat or a bunk is a cut by design: leave the frames round one out.
const cut = (k: { t: number }) => script.some((s, i) => i > 0 && (s.pose === 'sit' || script[i - 1].pose === 'sit') && Math.abs(k.t - script[i - 1].until) < 0.05)
const real = kinks.filter((k) => !cut(k))
real.sort((x, y) => y.d - x.d)
const over = (v: number) => new Set(real.filter((k) => k.d > v).map((k) => k.t.toFixed(2))).size
console.log(`worst kink: ${real[0].d.toFixed(1)}° (${real[0].bone} at ${real[0].t.toFixed(2)}s, ${real[0].pose})`)
console.log(`frames with a kink over 1°: ${over(1)}, over 3°: ${over(3)}`)
const mean = real.reduce((t, k) => t + k.d, 0) / real.length
console.log(`mean kink: ${mean.toFixed(3)}°`)
for (const k of real.slice(0, 8)) console.log(`  ${k.t.toFixed(2)}s ${k.bone} ${k.d.toFixed(1)}° ${k.pose}`)
