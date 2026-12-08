// Per-frame cost of a crowd going about its business long enough for the
// hand posing (stances, gestures, sitting) to kick in. npx tsx scripts/dev/bench-posing.ts
import { makeBody } from '../../src/render/Crowd'
import { People } from '../../src/render/People'
const N = 100
const bodies = Array.from({ length: N }, (_v, i) => {
  const b = makeBody({ uniform: i % 7 === 0 })
  b.pose = (['walk', 'stand', 'sit', 'stand', 'talk'] as const)[i % 5]
  b.speed = b.pose === 'walk' ? 2 : 0
  b.x = (i % 10) * 2
  b.z = Math.floor(i / 10) * 2
  return b
})
const c = new People(N)
bodies.forEach((b, i) => c.paint(i, b))
const step = () => { for (const b of bodies) b.poseTime += 1 / 60; c.update(bodies, 1 / 60) }
for (let i = 0; i < 300; i++) step()
const res: number[] = []
for (let r = 0; r < 5; r++) { const t1 = performance.now(); for (let i = 0; i < 200; i++) step(); res.push((performance.now() - t1) / 200) }
res.sort((a, b) => a - b)
console.log('update ms/frame median', res[2].toFixed(2), 'min', res[0].toFixed(2))
