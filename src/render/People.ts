import {
  AnimationClip,
  InstancedMesh,
  PlaneGeometry,
  DynamicDrawUsage,
  type AnimationAction,
  AnimationMixer,
  Bone,
  Box3,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Color,
  CylinderGeometry,
  Frustum,
  LoopOnce,
  Matrix4,
  Mesh,
  Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  ShaderMaterial,
  Skeleton,
  SkinnedMesh,
  Sphere,
  SphereGeometry,
  TorusGeometry,
  Vector3,
  VectorKeyframeTrack,
  InterpolateLinear,
  InterpolateDiscrete,
  AdditiveBlending,
  CanvasTexture,
  Sprite,
  SpriteMaterial,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { HEX, color } from '../art/palette'
import { paint } from '../art/paint'
import { createToonMaterial, toon } from '../art/toonMaterial'
import { BANDING, FRESNEL, TORCH } from '../shaders/chunks'
import { SOLID_LAYER } from './CelPipeline'
import type { Body } from './Crowd'
import { BODY_HEIGHT } from './Crowd'
import data from './people.json'
import { cosmetic } from '../core/random'

/**
 * Everybody in the prison as proper rigged characters: the KayKit
 * Adventurers (CC0, Kay Lousberg), stripped to one skeleton, a handful of
 * heads and bodies, and the animations the prison needs, by
 * tools/people.py. Every vertex carries a colour role (skin, hair, top,
 * trousers...), so the same tunic is a grey prison sweatshirt on one man and
 * an officer's white shirt on the next.
 *
 * Each person is one skinned mesh and an animation mixer. What they are doing
 * (Body.pose and speed) picks the clip, with a short cross-fade between. The
 * officers' caps and ties, the chaplain's collar and the visitors' skirts are
 * small meshes riding on bones. Crawling has no clip in the pack, so it is
 * posed by hand on the bones each frame.
 */

// ---- Decoding the data file ----

const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const f32 = (s: string) => new Float32Array(bytes(s).buffer)
const boneName = (n: string) => n.replace(/[.\s]/g, '_')

interface PartData {
  count: number
  position: string
  normal: string
  joints: string
  weights: string
  colour: string
  role: string
  shade: string
  index: string
}
interface TrackData {
  bone: string
  path: string
  interp: string
  times: string
  values: string
}
interface PeopleData {
  bones: { name: string; parent: number; t: number[]; r: number[]; s: number[] }[]
  ibm: string
  rig: { t: number[]; r: number[]; s: number[] }
  parts: Record<string, PartData>
  clips: { name: string; tracks: TrackData[] }[]
}
const D = data as unknown as PeopleData

/** Colour roles baked per vertex, in this order. */
const ROLES = 8 // keep, skin, hair, top, trim, trousers, shoes, belt

function partGeometry(p: PartData, name: string): BufferGeometry {
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(f32(p.position), 3))
  g.setAttribute('normal', new BufferAttribute(f32(p.normal), 3))
  g.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(bytes(p.joints)), 4))
  g.setAttribute('skinWeight', new BufferAttribute(f32(p.weights), 4))
  g.setAttribute('atlas', new BufferAttribute(new Float32Array(bytes(p.colour)).map((v) => v / 255), 3))
  g.setAttribute('role', new BufferAttribute(new Float32Array(bytes(p.role)), 1))
  g.setAttribute('shade', new BufferAttribute(new Float32Array(bytes(p.shade)).map((v) => v / 100), 1))
  g.setIndex(new BufferAttribute(new Uint16Array(bytes(p.index).buffer), 1))
  g.setAttribute('lid', new BufferAttribute(lids(g, name.startsWith('head.')), 3))
  return g
}

/**
 * The eyelids, per vertex: each eye is a little dark blob of its own on the
 * face, and a blink paints skin down over it from the top (and a little up
 * from the bottom) to a lash line a third of the way up, where the lids
 * meet. (lo, meet, hi) in bind-space height for eye vertices, -1 for the
 * rest. Painted, not squashed, so the face's outlines never change shape.
 */
function lids(g: BufferGeometry, head: boolean): Float32Array {
  const pos = g.getAttribute('position')
  const atlas = g.getAttribute('atlas')
  const role = g.getAttribute('role')
  const out = new Float32Array(pos.count * 3).fill(-1)
  if (!head) return out
  const eye = (i: number) => role.getX(i) === 0 && atlas.getX(i) + atlas.getY(i) + atlas.getZ(i) < 150 / 255 && pos.getZ(i) > 0
  const lo = [Infinity, Infinity]
  const hi = [-Infinity, -Infinity]
  for (let i = 0; i < pos.count; i++) {
    if (!eye(i)) continue
    const side = pos.getX(i) < 0 ? 0 : 1
    lo[side] = Math.min(lo[side], pos.getY(i))
    hi[side] = Math.max(hi[side], pos.getY(i))
  }
  for (let i = 0; i < pos.count; i++) {
    if (!eye(i)) continue
    const side = pos.getX(i) < 0 ? 0 : 1
    out.set([lo[side], lo[side] + (hi[side] - lo[side]) * 0.32, hi[side]], i * 3)
  }
  return out
}

const PARTS = new Map(Object.entries(D.parts).map(([k, p]) => [k, partGeometry(p, k)]))
const IBM = (() => {
  const a = f32(D.ibm)
  return D.bones.map((_b, i) => new Matrix4().fromArray(a, i * 16))
})()
const BONE_INDEX = new Map(D.bones.map((b, i) => [boneName(b.name), i]))

/** Keys added between each pair the clips were baked with. */
const SPLINE_STEPS = 4

/**
 * The clips were baked at thirty keys a second and play back with straight
 * lines between them, so every key is a corner: limbs change speed with a
 * jolt thirty times a second, which reads as stiffness. Each track is
 * rebuilt here on a Catmull-Rom spline through the same keys, four times
 * as dense, so the motion is the animator's but with its corners rounded.
 * A track that ends where it starts is a loop, and the spline wraps round.
 * Quaternions are kept in one hemisphere and renormalised.
 */
function spline(times: Float32Array, values: Float32Array, size: number): [Float32Array, Float32Array] {
  const n = times.length
  const v = values.slice()
  if (size === 4)
    for (let i = 1; i < n; i++) {
      let dot = 0
      for (let c = 0; c < 4; c++) dot += v[i * 4 + c] * v[(i - 1) * 4 + c]
      if (dot < 0) for (let c = 0; c < 4; c++) v[i * 4 + c] = -v[i * 4 + c]
    }
  let loop = true
  for (let c = 0; c < size; c++) if (Math.abs(v[c] - v[(n - 1) * size + c]) > 1e-4) loop = false
  // Neighbour of key i, wrapping round the loop (whose last key repeats the first).
  const at = (i: number, c: number) => {
    if (loop) i = ((i % (n - 1)) + (n - 1)) % (n - 1)
    else i = Math.min(n - 1, Math.max(0, i))
    return v[i * size + c]
  }
  const m = (n - 1) * SPLINE_STEPS + 1
  const outT = new Float32Array(m)
  const outV = new Float32Array(m * size)
  for (let i = 0; i < n - 1; i++)
    for (let s = 0; s < SPLINE_STEPS; s++) {
      const k = i * SPLINE_STEPS + s
      const u = s / SPLINE_STEPS
      outT[k] = times[i] + (times[i + 1] - times[i]) * u
      const u2 = u * u
      const u3 = u2 * u
      let len = 0
      for (let c = 0; c < size; c++) {
        const p0 = at(i - 1, c)
        const p1 = at(i, c)
        const p2 = at(i + 1, c)
        const p3 = at(i + 2, c)
        const x = 0.5 * (2 * p1 + (p2 - p0) * u + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 + (3 * p1 - p0 - 3 * p2 + p3) * u3)
        outV[k * size + c] = x
        len += x * x
      }
      if (size === 4) for (let c = 0; c < 4; c++) outV[k * 4 + c] /= Math.sqrt(len)
    }
  outT[m - 1] = times[n - 1]
  for (let c = 0; c < size; c++) outV[(m - 1) * size + c] = v[(n - 1) * size + c]
  return [outT, outV]
}

const CLIPS = new Map(
  D.clips.map((c) => {
    const tracks = c.tracks.map((t) => {
      const name = `${boneName(t.bone)}.${t.path === 'rotation' ? 'quaternion' : t.path === 'translation' ? 'position' : 'scale'}`
      let times: Float32Array = f32(t.times)
      let values: Float32Array = f32(t.values)
      const interp = t.interp === 'STEP' ? InterpolateDiscrete : InterpolateLinear
      if (interp === InterpolateLinear && times.length >= 4) [times, values] = spline(times, values, t.path === 'rotation' ? 4 : 3)
      return t.path === 'rotation' ? new QuaternionKeyframeTrack(name, times, values, interp) : new VectorKeyframeTrack(name, times, values, interp)
    })
    // Drop keys a bone holds still through (most of them, on most clips):
    // the spline made every track dense, and sparse ones are cheaper to play.
    return [c.name, new AnimationClip(c.name, -1, tracks).optimize()]
  }),
)

/** Bind-pose bounds of a part, for fitting caps, ties and collars to it. */
function bounds(part: string): Box3 {
  const g = PARTS.get(part)!
  g.computeBoundingBox()
  return g.boundingBox!.clone()
}
const HEAD = bounds('head.short')
const BODY = bounds('body.tunic')
const LEGS = bounds('leg.l')
const MODEL_HEIGHT = HEAD.max.y - Math.min(LEGS.min.y, 0)
/** Where a bone sits in the bind pose (model space). */
function bindPos(bone: string): Vector3 {
  const m = IBM[BONE_INDEX.get(boneName(bone))!].clone().invert()
  return new Vector3().setFromMatrixPosition(m)
}

// ---- The skinned toon material ----

const VERTEX = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
attribute vec3 atlas;
attribute float role;
attribute float shade;
attribute vec3 lid;
uniform vec3 uRoles[${ROLES}];
varying vec4 vLid;
varying vec3 vWorldNormal;
varying vec3 vWorldPos;
varying vec3 vAlbedo;
void main() {
  #include <skinbase_vertex>
  #include <begin_vertex>
  vLid = vec4(lid, position.y);
  #include <skinning_vertex>
  #include <beginnormal_vertex>
  #include <skinnormal_vertex>
  int r = int(role + 0.5);
  vAlbedo = r == 0 ? atlas : uRoles[r] * clamp(shade, 0.55, 1.35);
  vec4 world = modelMatrix * vec4(transformed, 1.0);
  vWorldPos = world.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
  gl_Position = projectionMatrix * viewMatrix * world;
}
`
const FRAGMENT = /* glsl */ `
${BANDING}
${FRESNEL}
${TORCH}
uniform vec3 uShadeTint;
uniform vec3 uRimColour;
uniform vec3 uSunDirection;
uniform vec3 uWorldTint;
varying vec3 vWorldNormal;
varying vec3 vWorldPos;
varying vec3 vAlbedo;
varying vec4 vLid;
uniform vec3 uRoles[${ROLES}];
uniform float uBlink;
void main() {
  vec3 albedo = vAlbedo;
  if (vLid.x > -0.5 && uBlink > 0.001) {
    // An eye: the lids close in to where they meet, a dark lash line on the
    // upper one's edge.
    float top = mix(vLid.z + 0.004, vLid.y, uBlink);
    float bottom = mix(vLid.x - 0.004, vLid.y, uBlink);
    float y = vLid.w;
    if (y > top + 0.011 || y < bottom) albedo = uRoles[1] * 0.86;
    else if (y > top) albedo = vec3(0.09, 0.07, 0.06);
  }
  vec3 normal = normalize(vWorldNormal);
  vec3 viewDir = normalize(cameraPosition - vWorldPos);
  float light = bandedDiffuse(normal, uSunDirection);
  vec3 colour = albedo * mix(uShadeTint, vec3(1.0), light);
  colour += uRimColour * fresnel(normal, viewDir, 3.0) * 0.18;
  gl_FragColor = vec4(colour * uWorldTint + albedo * torchLight(vWorldPos, normal), 1.0);
}
`

/** Borrow the shared sun, world tint and ramp from an ordinary toon material,
 *  so people are lit exactly like the building round them. */
const SHARED = toon(0xffffff)
function personMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    uniforms: {
      uRoles: { value: Array.from({ length: ROLES }, () => new Color(1, 1, 1)) },
      uBlink: { value: 0 },
      uShadeTint: { value: color(HEX.shade) },
      uRimColour: { value: color(HEX.paper) },
      uSunDirection: SHARED.uniforms.uSunDirection,
      uWorldTint: SHARED.uniforms.uWorldTint,
      uRamp: SHARED.uniforms.uRamp,
      uTorch: SHARED.uniforms.uTorch,
      uNight: SHARED.uniforms.uNight,
    },
  })
}

// ---- Accessories, built in bind space and parked on a bone ----

function onBone(geometry: BufferGeometry, bone: string): BufferGeometry {
  return geometry.applyMatrix4(IBM[BONE_INDEX.get(boneName(bone))!])
}
const headTop = HEAD.max.y
const headW = HEAD.max.x - HEAD.min.x
const headFront = HEAD.max.z
const headMidY = (HEAD.min.y + HEAD.max.y) / 2
const chestFront = BODY.max.z
const neck = bindPos('head')
const hips = bindPos('hips')

function capGeometry(): BufferGeometry {
  const r = headW * 0.5
  const crown = new CylinderGeometry(r * 0.98, r * 0.9, r * 0.5, 22)
  crown.translate(0, headTop - r * 0.12, -r * 0.02)
  const top = new CylinderGeometry(r * 1.02, r * 0.98, r * 0.1, 22)
  top.translate(0, headTop + r * 0.16, -r * 0.02)
  const band = new CylinderGeometry(r * 0.92, r * 0.92, r * 0.14, 22)
  band.translate(0, headTop - r * 0.36, -r * 0.02)
  const peak = new SphereGeometry(r * 0.7, 16, 6, 0, Math.PI, 0, Math.PI / 2)
  peak.scale(1.15, 0.16, 0.9)
  peak.rotateY(-Math.PI / 2)
  peak.translate(0, headTop - r * 0.44, r * 0.62)
  const badge = new SphereGeometry(r * 0.12, 10, 8)
  badge.scale(1, 1, 0.4)
  badge.translate(0, headTop - r * 0.1, r * 0.95)
  return onBone(mergeGeometries([paint(crown.toNonIndexed(), HEX.guardCap), paint(top.toNonIndexed(), HEX.guardCap), paint(band.toNonIndexed(), 0x0b0e10), paint(peak.toNonIndexed(), 0x0b0e10), paint(badge.toNonIndexed(), HEX.gateYellow)]), 'head')
}

function uniformGeometry(): BufferGeometry {
  const w = BODY.max.x - BODY.min.x
  const top = neck.y
  const tie = new BoxGeometry(w * 0.09, (top - hips.y) * 0.62, 0.02)
  tie.translate(0, top - (top - hips.y) * 0.36, chestFront + 0.005)
  const knot = new BoxGeometry(w * 0.12, w * 0.08, 0.03)
  knot.translate(0, top - 0.02, chestFront)
  const parts = [paint(tie.toNonIndexed(), 0x14181c), paint(knot.toNonIndexed(), 0x14181c)]
  for (const side of [1, -1]) {
    const ep = new BoxGeometry(w * 0.26, 0.05, w * 0.22)
    ep.translate(side * w * 0.4, top - 0.06, 0)
    parts.push(paint(ep.toNonIndexed(), 0x14181c))
  }
  const radio = new BoxGeometry(w * 0.1, w * 0.17, 0.05)
  radio.translate(-w * 0.26, top - (top - hips.y) * 0.25, chestFront - 0.01)
  parts.push(paint(radio.toNonIndexed(), 0x14181c))
  return onBone(mergeGeometries(parts), 'chest')
}

function clergyGeometry(): BufferGeometry {
  const w = BODY.max.x - BODY.min.x
  const band = new TorusGeometry(w * 0.2, w * 0.045, 8, 24)
  band.rotateX(Math.PI / 2)
  band.translate(0, neck.y + 0.01, 0)
  const tab = new BoxGeometry(w * 0.09, w * 0.08, 0.02)
  tab.translate(0, neck.y - 0.02, w * 0.2)
  const upright = new BoxGeometry(w * 0.05, w * 0.22, 0.02)
  upright.translate(0, neck.y - (neck.y - hips.y) * 0.42, chestFront + 0.01)
  const arm = new BoxGeometry(w * 0.15, w * 0.05, 0.02)
  arm.translate(0, neck.y - (neck.y - hips.y) * 0.36, chestFront + 0.012)
  return onBone(mergeGeometries([paint(band.toNonIndexed(), 0xf6f7f6), paint(tab.toNonIndexed(), 0xf6f7f6), paint(upright.toNonIndexed(), 0xc79a62), paint(arm.toNonIndexed(), 0xc79a62)]), 'chest')
}

function skirtGeometry(): BufferGeometry {
  const w = BODY.max.x - BODY.min.x
  const len = (hips.y - LEGS.min.y) * 0.62
  const flare = new CylinderGeometry(w * 0.5, w * 0.68, len, 24, 2, true)
  flare.translate(0, hips.y + 0.05 - len / 2, 0)
  flare.scale(1, 1, 0.85)
  return onBone(flare, 'hips')
}

function tacheGeometry(): BufferGeometry {
  const parts: BufferGeometry[] = []
  for (const side of [1, -1]) {
    const half = new SphereGeometry(headW * 0.07, 10, 6)
    half.scale(1.7, 0.55, 0.7)
    half.rotateZ(side * -0.25)
    half.translate(side * headW * 0.08, headMidY - (headTop - headMidY) * 0.32, headFront - 0.01)
    parts.push(half)
  }
  return onBone(mergeGeometries(parts), 'head')
}

/** A toothbrush-handle shiv with a taped grip and a razor edge. */
function shivGeometry(): BufferGeometry {
  const hand = bindPos('handslot.r')
  const grip = new BoxGeometry(0.06, 0.06, 0.2)
  grip.translate(hand.x, hand.y, hand.z + 0.02)
  const blade = new BoxGeometry(0.03, 0.05, 0.22)
  blade.translate(hand.x, hand.y, hand.z + 0.22)
  return onBone(mergeGeometries([paint(grip.toNonIndexed(), HEX.plastic), paint(blade.toNonIndexed(), HEX.metal)]), 'handslot.r')
}

/** A canteen spoon in the right hand: a handle and a shallow bowl. */
function spoonGeometry(): BufferGeometry {
  const hand = bindPos('handslot.r')
  const handle = new BoxGeometry(0.035, 0.02, 0.22)
  handle.translate(hand.x, hand.y, hand.z + 0.08)
  const bowl = new SphereGeometry(0.055, 8, 6)
  bowl.scale(0.8, 0.35, 1.15)
  bowl.translate(hand.x, hand.y + 0.005, hand.z + 0.22)
  return onBone(mergeGeometries([paint(handle.toNonIndexed(), HEX.metal), paint(bowl.toNonIndexed(), HEX.metal)]), 'handslot.r')
}

/** An officer's torch in the right hand: a black barrel, a wider head and
 *  a bright lens, pointing along the hand. */
function torchGeometry(): BufferGeometry {
  // Along the hand slot's z, which runs out of the fist along the forearm.
  const hand = bindPos('handslot.r')
  const barrel = new CylinderGeometry(0.03, 0.03, 0.22, 10)
  barrel.rotateX(Math.PI / 2)
  barrel.translate(hand.x, hand.y, hand.z + 0.04)
  const head = new CylinderGeometry(0.05, 0.035, 0.07, 12)
  head.rotateX(Math.PI / 2)
  head.translate(hand.x, hand.y, hand.z + 0.17)
  const lens = new CylinderGeometry(0.042, 0.042, 0.012, 12)
  lens.rotateX(Math.PI / 2)
  lens.translate(hand.x, hand.y, hand.z + 0.21)
  return onBone(mergeGeometries([paint(barrel.toNonIndexed(), HEX.ink), paint(head.toNonIndexed(), HEX.ink), paint(lens.toNonIndexed(), 0xfff3c4)]), 'handslot.r')
}

/** A dumbbell gripped in one fist: a short bar across the hand with a
 *  plate at each end. */
function dumbbellGeometry(side: 'l' | 'r'): BufferGeometry {
  const hand = bindPos(`handslot.${side}`)
  const bar = new CylinderGeometry(0.02, 0.02, 0.3, 8)
  bar.rotateZ(Math.PI / 2)
  bar.translate(hand.x, hand.y, hand.z)
  const parts = [paint(bar.toNonIndexed(), HEX.metal)]
  for (const end of [-1, 1]) {
    const plate = new CylinderGeometry(0.065, 0.065, 0.05, 12)
    plate.rotateZ(Math.PI / 2)
    plate.translate(hand.x + end * 0.125, hand.y, hand.z)
    parts.push(paint(plate.toNonIndexed(), HEX.ink))
  }
  return onBone(mergeGeometries(parts), `handslot.${side}`)
}

/** A packed snowball in the right fist, sat in the palm. */
function snowballGeometry(): BufferGeometry {
  const hand = bindPos('handslot.r')
  const g = new SphereGeometry(0.085, 12, 9)
  g.translate(hand.x, hand.y + 0.02, hand.z + 0.06)
  return onBone(paint(g.toNonIndexed(), 0xf4f7fa), 'handslot.r')
}

/** Snow that a snowball left stuck to the front of a jumper: a flattened
 *  burst with a few crumbs thrown out round it. */
function splatGeometry(): BufferGeometry {
  const w = BODY.max.x - BODY.min.x
  const y = neck.y - (neck.y - hips.y) * 0.38
  const parts: BufferGeometry[] = []
  const lump = (x: number, dy: number, r: number, sx = 1, sy = 1) => {
    const g = new SphereGeometry(r, 9, 7)
    g.scale(sx, sy, 0.6)
    g.translate(x, y + dy, chestFront - 0.035 - Math.abs(x) * 0.25)
    parts.push(paint(g.toNonIndexed(), 0xf2f6f9))
  }
  lump(w * 0.06, 0, w * 0.13, 1.15, 0.9)
  lump(w * -0.05, w * 0.06, w * 0.08)
  lump(w * 0.16, w * -0.05, w * 0.055)
  lump(w * -0.09, w * -0.08, w * 0.045)
  lump(w * 0.02, w * 0.14, w * 0.035)
  lump(w * 0.2, w * 0.09, w * 0.03)
  return onBone(mergeGeometries(parts), 'chest')
}

/** A table-tennis bat in the right hand: a short handle and a red blade
 *  running on out of the fist. */
function batGeometry(): BufferGeometry {
  const hand = bindPos('handslot.r')
  const handle = new BoxGeometry(0.03, 0.025, 0.11)
  handle.translate(hand.x, hand.y, hand.z + 0.02)
  // The face square to the slot's y, so from above it reads as a red disc.
  const blade = new CylinderGeometry(0.085, 0.085, 0.016, 14)
  blade.translate(hand.x, hand.y, hand.z + 0.15)
  return onBone(mergeGeometries([paint(handle.toNonIndexed(), HEX.wood), paint(blade.toNonIndexed(), HEX.clothesRed)]), 'handslot.r')
}

/** A pool cue in the right hand: held near the butt, the shaft running
 *  forward out of the fist and tapering to a pale tip. */
function cueGeometry(): BufferGeometry {
  // Along the hand slot's z, out of the fist towards the bridge hand.
  const hand = bindPos('handslot.r')
  const shaft = new CylinderGeometry(0.008, 0.016, 1.1, 8)
  shaft.rotateX(Math.PI / 2)
  shaft.translate(hand.x, hand.y, hand.z + 0.5)
  const butt = new CylinderGeometry(0.016, 0.022, 0.34, 8)
  butt.rotateX(Math.PI / 2)
  butt.translate(hand.x, hand.y, hand.z - 0.22)
  const tip = new CylinderGeometry(0.008, 0.008, 0.03, 8)
  tip.rotateX(Math.PI / 2)
  tip.translate(hand.x, hand.y, hand.z + 1.065)
  return onBone(mergeGeometries([paint(shaft.toNonIndexed(), HEX.wood), paint(butt.toNonIndexed(), HEX.ink), paint(tip.toNonIndexed(), 0x5b8fd6)]), 'handslot.r')
}

/** A payphone receiver in the right hand: a grip with a cup at each end. */
function handsetGeometry(): BufferGeometry {
  const hand = bindPos('handslot.r')
  const grip = new BoxGeometry(0.06, 0.05, 0.26)
  grip.translate(hand.x, hand.y, hand.z)
  const parts = [paint(grip.toNonIndexed(), HEX.ink)]
  for (const end of [-1, 1]) {
    const cup = new CylinderGeometry(0.055, 0.045, 0.06, 10)
    cup.rotateZ(Math.PI / 2)
    cup.translate(hand.x - 0.035, hand.y, hand.z + end * 0.12)
    parts.push(paint(cup.toNonIndexed(), HEX.ink))
  }
  return onBone(mergeGeometries(parts), 'handslot.r')
}

/**
 * Where the mouth goes on each head, in bind space: under the nose, on the
 * surface of the face (found from the head's own vertices, so a beard puts
 * it a little further forward).
 */
const mouthSpots = new Map<string, Vector3>()
function mouthSpot(head: string): Vector3 {
  let spot = mouthSpots.get(head)
  if (spot) return spot
  const y = headMidY - (headTop - headMidY) * 0.5
  const pos = PARTS.get(`head.${head}`)!.getAttribute('position')
  let z = -Infinity
  for (let i = 0; i < pos.count; i++) {
    if (Math.abs(pos.getX(i)) < headW * 0.12 && Math.abs(pos.getY(i) - y) < headW * 0.08) z = Math.max(z, pos.getZ(i))
  }
  spot = new Vector3(0, y, (Number.isFinite(z) ? z : headFront) - headW * 0.015)
  mouthSpots.set(head, spot)
  return spot
}
const MOUTH = (() => {
  const g = new SphereGeometry(headW * 0.062, 12, 8)
  g.scale(1.5, 1, 0.45)
  return paint(g.toNonIndexed(), 0x2a1614)
})()

const ACCESSORY = {
  shiv: shivGeometry(),
  spoon: spoonGeometry(),
  handset: handsetGeometry(),
  torch: torchGeometry(),
  cue: cueGeometry(),
  bat: batGeometry(),
  dumbbellR: dumbbellGeometry('r'),
  dumbbellL: dumbbellGeometry('l'),
  snowball: snowballGeometry(),
  splat: splatGeometry(),
  cap: capGeometry(),
  uniform: uniformGeometry(),
  clergy: clergyGeometry(),
  skirt: skirtGeometry(),
  tache: tacheGeometry(),
}

// ---- Looks: which parts make up a person ----

const merged = new Map<string, BufferGeometry>()
function lookGeometry(head: string, body: string): BufferGeometry {
  const key = `${head}|${body}`
  let g = merged.get(key)
  if (!g) {
    g = mergeGeometries([`head.${head}`, `body.${body}`, 'arm.l', 'arm.r', 'leg.l', 'leg.r'].map((k) => PARTS.get(k)!))
    g.computeBoundingSphere()
    // Animated limbs reach well outside the bind pose.
    g.boundingSphere!.radius *= 1.6
    merged.set(key, g)
  }
  return g
}

function shadeHex(hex: number, k: number): number {
  const c = new Color(hex).multiplyScalar(k)
  return c.getHex()
}

// ---- One person ----

const tmpQ = new Quaternion()
const qParent = new Quaternion()
const qDelta = new Quaternion()
const m4 = new Matrix4()
const tmpV = new Vector3()
const tmpS = new Vector3()
const tmpAim = new Vector3()
/** Seconds to get up off the floor. */
const RISE = 1.05
const AXIS_X = new Vector3(1, 0, 0)
const AXIS_Z = new Vector3(0, 0, 1)
const AXIS_Y = new Vector3(0, 1, 0)
/** Where the clips put the body relative to its spot, per pose: sitting
 *  clips sit behind the root, lying clips lie from feet to head along -z. */
const SIT_FORWARD = 0.41
const WALK_LEN = CLIPS.get('Walking_A')!.duration
const RUN_LEN = CLIPS.get('Running_A')!.duration
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
/** 0 below a, 1 above b, eased between. */
function smooth(a: number, b: number, v: number): number {
  const t = clamp((v - a) / (b - a), 0, 1)
  return t * t * (3 - 2 * t)
}
const IDLES = new Set(['Idle', 'Sit_Chair_Idle', 'Lie_Idle', 'Sit_Floor_Idle', 'Unarmed_Idle'])
const ease = (t: number) => t * t * (3 - 2 * t)
/** One round of a fight: each move played whole, at its own pace. */
const FIGHT = [
  { clip: 'Unarmed_Melee_Attack_Punch_A', rate: 1.35 },
  { clip: 'Unarmed_Idle', rate: 1 },
  { clip: 'Unarmed_Melee_Attack_Punch_B', rate: 1.4 },
  { clip: 'Unarmed_Idle', rate: 1 },
  { clip: 'Unarmed_Melee_Attack_Kick', rate: 1.2 },
  { clip: 'Unarmed_Idle', rate: 1 },
].map((m, i) => ({ ...m, len: m.clip === 'Unarmed_Idle' ? [0.45, 0.35, 0.6][i >> 1] : CLIPS.get(m.clip)!.duration / m.rate - 0.12 }))
const FIGHT_ROUND = FIGHT.reduce((t, m) => t + m.len, 0)
const LIE_BACK = 0.5
const LIE_UP = 0.09

/**
 * A blanket over a sleeper's legs: a unit block (1 x 1 x 1, centred) whose
 * top is pillowed and falls away at the sides and the foot, and whose
 * skirt spreads where it drapes onto the mattress. Placed and stretched
 * each frame between the hips and the feet (see Person.tuck).
 */
function blanketGeometry(): BufferGeometry {
  const g = new BoxGeometry(1, 1, 1, 10, 3, 10)
  const p = g.attributes.position
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i)
    const y = p.getY(i)
    const z = p.getZ(i)
    const fall = 1 - 0.55 * Math.abs(2 * x) ** 3 - 0.5 * Math.max(0, 2 * z) ** 4
    const low = 0.5 - y
    p.setXYZ(i, x * (1 + 0.18 * low), -0.5 + (y + 0.5) * fall, z * (1 + 0.06 * low))
  }
  g.computeVertexNormals()
  return paint(g.toNonIndexed(), HEX.blanket)
}
const BLANKET = blanketGeometry()

/** The soft bloom round a lit torch lens, shared by every torch; its
 *  opacity follows the dark (see People.setNight). */
const GLOW = new SpriteMaterial({ blending: AdditiveBlending, depthWrite: false, transparent: true, opacity: 0 })
if (typeof document !== 'undefined') {
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')!
  const r = g.createRadialGradient(32, 32, 0, 32, 32, 32)
  r.addColorStop(0, 'rgba(255,250,225,1)')
  r.addColorStop(0.18, 'rgba(255,236,170,0.75)')
  r.addColorStop(0.45, 'rgba(255,214,130,0.22)')
  r.addColorStop(1, 'rgba(255,200,110,0)')
  g.fillStyle = r
  g.fillRect(0, 0, 64, 64)
  GLOW.map = new CanvasTexture(c)
}

export class Person {
  readonly root = new Object3D()
  readonly bones: Bone[]
  readonly mesh: SkinnedMesh
  readonly mixer: AnimationMixer
  private readonly material = personMaterial()
  private readonly actions = new Map<string, AnimationAction>()
  private readonly extras: Record<keyof typeof ACCESSORY, Mesh>
  /** Bones posed by hand last frame, and what the mixer had them at. The
   *  mixer only writes a bone when its value changes, so hand-posed bones
   *  go back before it runs again. */
  private readonly posed = new Map<Bone, Quaternion>()
  private look = ''
  /** A little dark mouth on the face, open and shut while they talk. */
  private readonly mouth: Mesh
  private mouthTime = cosmetic() * 10
  /** In the camera's view as of the last cull; out of it, nothing is posed. */
  seen = true
  /** Someone worth looking at (the player, or for the player the nearest
   *  person ahead), set each frame by People; null for no one. */
  readonly target = new Vector3()
  hasTarget = false
  /** Following a ball: the head keeps up with it. */
  tracking = false
  /** The head's turn and nod now, eased, and how much it is looking. */
  private headYaw = 0
  private headPitch = 0
  /** Each person breathes and fidgets at their own pace. */
  private readonly tempo = 0.88 + cosmetic() * 0.24
  private readonly glance = cosmetic() * 100
  /** Animation time not yet given to the mixer. */

  constructor() {
    const rig = new Object3D()
    rig.position.fromArray(D.rig.t)
    rig.quaternion.fromArray(D.rig.r)
    rig.scale.fromArray(D.rig.s)
    this.root.add(rig)
    this.bones = D.bones.map((b) => {
      const bone = new Bone()
      bone.name = boneName(b.name)
      bone.position.fromArray(b.t)
      bone.quaternion.fromArray(b.r)
      bone.scale.fromArray(b.s)
      return bone
    })
    D.bones.forEach((b, i) => (b.parent >= 0 ? this.bones[b.parent] : rig).add(this.bones[i]))
    this.mesh = new SkinnedMesh(lookGeometry('short', 'tunic'), this.material)
    this.mesh.layers.enable(SOLID_LAYER)
    rig.add(this.mesh)
    this.mesh.bind(new Skeleton(this.bones, IBM), new Matrix4())
    this.mixer = new AnimationMixer(this.root)
    const extra = (g: BufferGeometry, bone: string) => {
      const m = new Mesh(g, toon(0xffffff, { tinted: true }))
      m.layers.enable(SOLID_LAYER)
      m.visible = false
      this.bones[BONE_INDEX.get(boneName(bone))!].add(m)
      return m
    }
    this.extras = {
      shiv: extra(ACCESSORY.shiv, 'handslot.r'),
      spoon: extra(ACCESSORY.spoon, 'handslot.r'),
      handset: extra(ACCESSORY.handset, 'handslot.r'),
      torch: extra(ACCESSORY.torch, 'handslot.r'),
      cue: extra(ACCESSORY.cue, 'handslot.r'),
      bat: extra(ACCESSORY.bat, 'handslot.r'),
      dumbbellR: extra(ACCESSORY.dumbbellR, 'handslot.r'),
      dumbbellL: extra(ACCESSORY.dumbbellL, 'handslot.l'),
      snowball: extra(ACCESSORY.snowball, 'handslot.r'),
      splat: extra(ACCESSORY.splat, 'chest'),
      cap: extra(ACCESSORY.cap, 'head'),
      uniform: extra(ACCESSORY.uniform, 'chest'),
      clergy: extra(ACCESSORY.clergy, 'chest'),
      skirt: extra(ACCESSORY.skirt, 'hips'),
      tache: extra(ACCESSORY.tache, 'head'),
    }
    // The mouth hangs off a pivot that undoes the head bone's bind pose, so
    // it can be placed and squashed in plain bind-space units.
    const pivot = new Object3D()
    pivot.matrixAutoUpdate = false
    pivot.matrix.copy(IBM[BONE_INDEX.get(boneName('head'))!])
    this.bones[BONE_INDEX.get(boneName('head'))!].add(pivot)
    this.mouth = new Mesh(MOUTH, toon(0xffffff, { tinted: true }))
    this.mouth.layers.enable(SOLID_LAYER)
    pivot.add(this.mouth)
    // Their own materials: these two change colour per person.
    const own = () => createToonMaterial({ albedo: new Color(1, 1, 1), shadeTint: color(HEX.shade), rimColour: color(HEX.paper), rimStrength: 0.18 })
    this.extras.skirt.material = own()
    this.extras.tache.material = own()
    // Two marks on the torch: the lens, and a point a metre down the beam,
    // so the light on the floor follows the hand as it sweeps; a bloom on
    // the lens itself.
    const hand = bindPos('handslot.r')
    const ibm = IBM[BONE_INDEX.get(boneName('handslot.r'))!]
    this.lens.position.set(hand.x, hand.y, hand.z + 0.225).applyMatrix4(ibm)
    this.aim.position.set(hand.x, hand.y, hand.z + 1.225).applyMatrix4(ibm)
    const glow = new Sprite(GLOW)
    glow.scale.setScalar(0.5)
    glow.renderOrder = 5
    this.lens.add(glow)
    this.extras.torch.add(this.lens, this.aim)
    this.blanket.layers.enable(SOLID_LAYER)
    this.blanket.visible = false
    this.root.add(this.blanket)
  }

  private readonly blanket = new Mesh(BLANKET, toon(0xffffff, { tinted: true }))

  /**
   * Asleep, the bunk's blanket is over them from the waist down: laid from
   * the hips to past the feet as they lie now, so it follows a knee drawn
   * up or a leg stretched out, and pulled up (or thrown off) over a moment
   * rather than appearing.
   */
  private tuck(b: Body, dt: number): void {
    const w = this.layer('blanket', b.pose === 'sleep', dt, 1.6)
    this.blanket.visible = w > 0.02
    if (!this.blanket.visible) return
    const hip = this.root.worldToLocal(this.boneWorld('hips'))
    const foot = this.root.worldToLocal(this.boneWorld('foot.l').add(this.boneWorld('foot.r')).multiplyScalar(0.5))
    const dx = foot.x - hip.x
    const dz = foot.z - hip.z
    const run = Math.hypot(dx, dz) || 1
    const back = 0.24
    const len = run + back + 0.32
    const mid = len / 2 - back
    const bottom = Math.min(hip.y, foot.y) - 0.2
    const tall = (Math.max(hip.y, foot.y) - bottom + 0.2) * ease(w)
    this.blanket.position.set(hip.x + (dx / run) * mid, bottom + tall / 2, hip.z + (dz / run) * mid)
    this.blanket.rotation.set(0, Math.atan2(dx, dz), 0)
    this.blanket.scale.set(0.86, Math.max(0.001, tall), len)
  }

  private readonly lens = new Object3D()
  private readonly aim = new Object3D()

  /**
   * Where this torch shines from and which way (world yaw), and how lit it
   * is (0..1, fading as it comes out or goes away). Off camera nothing is
   * posed, so the body's own heading stands in.
   */
  beam(b: Body, out: Vector3): { yaw: number; on: number } {
    if (!this.seen || !b.visible) {
      out.set(b.x + Math.sin(b.yaw) * 0.3, 1.4, b.z + Math.cos(b.yaw) * 0.3)
      return { yaw: b.yaw, on: b.torch ? 1 : 0 }
    }
    const on = this.layers.get('torch') ?? 0
    this.lens.updateWorldMatrix(true, false)
    this.lens.getWorldPosition(out)
    this.aim.updateWorldMatrix(false, false)
    this.aim.getWorldPosition(tmpAim)
    return { yaw: Math.atan2(tmpAim.x - out.x, tmpAim.z - out.z), on }
  }

  dress(b: Body, index: number): void {
    const head = b.longHair ? 'long' : b.beard ? 'beard' : b.tuft ? 'quiff' : 'short'
    const body = b.uniform || b.clergy || b.skirt != null || index % 3 !== 1 ? 'tunic' : 'vest'
    const look = `${head}|${body}`
    if (look !== this.look) {
      this.mesh.geometry = lookGeometry(head, body)
      this.look = look
      this.mouth.position.copy(mouthSpot(head))
    }
    const roles = this.material.uniforms.uRoles.value as Color[]
    const hair = b.hair ?? shadeHex(b.skin, 0.92)
    const top = b.uniform ? HEX.guardShirt : b.top
    roles[1].setHex(b.skin)
    roles[2].setHex(hair)
    roles[3].setHex(top)
    roles[4].setHex(b.uniform ? HEX.guardShirt : shadeHex(top, 0.82))
    roles[5].setHex(b.skirt != null ? b.skirt : b.trousers)
    roles[6].setHex(0x24272b)
    roles[7].setHex(b.uniform ? 0x14181c : 0x3a3330)
    this.extras.cap.visible = b.cap
    this.extras.uniform.visible = b.uniform
    this.extras.clergy.visible = b.clergy
    this.extras.skirt.visible = b.skirt != null
    if (b.skirt != null) (this.extras.skirt.material as ShaderMaterial).uniforms.uAlbedo.value.setHex(b.skirt)
    this.extras.tache.visible = b.tache && !b.beard
    ;(this.extras.tache.material as ShaderMaterial).uniforms.uAlbedo.value.setHex(hair)
  }

  // ---- Motion ----
  //
  // Nothing snaps. Every clip has a weight that eases towards where it is
  // wanted, and the weights always add up to one, so the skeleton never
  // falls back towards its bind pose mid-blend. Standing, walking and
  // running are one blend driven by a smoothed speed: walk and run share a
  // single gait phase (their footfalls line up, see tools/people.py), so the
  // feet never skip when a walk breaks into a run. Facing is a critically
  // damped spring, and the body leans into turns and against changes of
  // speed, pivoting about the feet.

  /** Weight each clip has now, and the clips the mixer is running. */
  private readonly weight = new Map<string, number>()
  private readonly running = new Set<string>()
  /** Where each clip is wanted, this frame. */
  private readonly want = new Map<string, number>()
  /** Seconds to blend in whatever is wanted now. */
  private fade = 0.2
  /** The shared walk/run cycle, 0..1. */
  private gait = cosmetic()
  /** The smoothed speed, facing (with its rate of turn) and lean. */
  private shownSpeed = 0
  private shownYaw = 0
  private yawRate = 0
  private lean = 0
  private pitch = 0
  private lastX = NaN
  private lastZ = NaN
  private lastPose = ''
  /** The player's body: their punches start when the button is pressed. */
  isPlayer = false
  private lastPoseTime = 0
  private combo = 0
  /** A flinch from a blow: how far the upper body is knocked (radians),
   *  its speed, and which way (model space). */
  private flinch = 0
  private flinchVel = 0
  private readonly flinchAxis = new Vector3(1, 0, 0)
  /** How far into a crouch they are (0 upright, 1 creeping), eased. */
  private crouch = 0
  /** How hard a foot landed since People last asked (0: none). */
  footfall = 0
  /** The fight's current move, and when it began. */
  private move = ''
  private readonly fightOffset = cosmetic() * 6

  private action(name: string): AnimationAction {
    let a = this.actions.get(name)
    if (!a) {
      a = this.mixer.clipAction(CLIPS.get(name)!)
      a.setEffectiveWeight(0)
      this.actions.set(name, a)
      this.weight.set(name, 0)
    }
    return a
  }

  /** Asks for a clip at a weight this frame; `restart` plays it from the top. */
  private ask(name: string, w = 1, opts: { once?: boolean; restart?: boolean; timeScale?: number } = {}): void {
    const a = this.action(name)
    if (opts.once) {
      a.setLoop(LoopOnce, 1)
      a.clampWhenFinished = true
    }
    if (opts.timeScale != null) a.timeScale = opts.timeScale
    if (opts.restart || !this.running.has(name)) {
      a.reset()
      if (opts.timeScale != null) a.timeScale = opts.timeScale
      // A crowd standing, sitting or lying about must not breathe in step:
      // each idle starts somewhere in its cycle, at the person's own tempo.
      if (IDLES.has(name)) {
        a.time = cosmetic() * a.getClip().duration
        a.timeScale = this.tempo
      }
      a.play()
      this.running.add(name)
    }
    this.want.set(name, (this.want.get(name) ?? 0) + w)
  }

  /** Stand, walk and run as one blend on the shared gait. */
  private locomotion(speed: number, walk = 'Walking_A', run: string | null = 'Running_A'): void {
    const moving = smooth(0.12, 0.9, speed)
    let running = run ? smooth(2.7, 4.3, speed) : 0
    const walking = moving * (1 - running)
    running *= moving
    this.ask('Idle', 1 - moving)
    // Both cycles are posed from the shared phase, not their own clocks.
    const walkRate = Math.min(1.65, Math.max(0.55, speed / 2.1))
    const runRate = Math.min(1.45, Math.max(0.78, speed / 5))
    const cycles = walking + running > 0 ? (walking * walkRate) / WALK_LEN + (running * runRate) / RUN_LEN : walkRate / WALK_LEN
    const was = this.gait
    this.gait = (this.gait + (cycles * this.owed) / (walking + running || 1)) % 1
    // A foot lands twice a cycle, as the hips reach their lowest; a run
    // lands a little later in its cycle than a walk.
    if (moving > 0.5) {
      const land = 0.06 + 0.12 * running
      for (const at of [land, land + 0.5]) {
        const crossed = was <= this.gait ? was < at && this.gait >= at : was < at || this.gait >= at
        if (crossed) this.footfall = Math.max(this.footfall, 0.35 + 0.65 * smooth(1, 6, speed))
      }
    }
    if (walking > 0.001 || this.running.has(walk)) {
      this.ask(walk, walking, { timeScale: 0 })
      this.action(walk).time = this.gait * WALK_LEN
    }
    if (run && (running > 0.001 || this.running.has(run))) {
      this.ask(run, running, { timeScale: 0 })
      this.action(run).time = this.gait * RUN_LEN
    }
  }

  /** A fight is a round of whole moves with a breath of guard between,
   *  not clips cut off half way through a punch. */
  private fight(b: Body): void {
    if (this.isPlayer) {
      // Your swing begins the moment you press the button (which resets
      // poseTime), cycling punch, other punch, kick; then you hold guard.
      if (b.poseTime < this.lastPoseTime - 0.02) this.combo = (this.combo + 1) % 3
      this.lastPoseTime = b.poseTime
      const attack = FIGHT[this.combo * 2]
      const clip = b.poseTime < attack.len ? attack.clip : 'Unarmed_Idle'
      const fresh = clip !== this.move
      if (fresh && clip !== 'Unarmed_Idle') this.swung = true
      this.move = clip
      // Squaring up from a run takes a moment longer than one swing to the next.
      this.fade = this.fightFor < 0.3 ? 0.14 : 0.08
      this.ask(clip, 1, { restart: fresh && clip !== 'Unarmed_Idle', timeScale: clip === 'Unarmed_Idle' ? 1 : attack.rate * 1.15 })
      return
    }
    let t = (b.poseTime + this.fightOffset) % FIGHT_ROUND
    let move = FIGHT[0]
    for (const m of FIGHT) {
      if (t < m.len) {
        move = m
        break
      }
      t -= m.len
    }
    const fresh = move.clip !== this.move
    if (fresh && move.clip !== 'Unarmed_Idle') this.swung = true
    this.move = move.clip
    this.fade = this.fightFor < 0.35 ? 0.3 : 0.12
    this.ask(move.clip, 1, { restart: fresh && move.clip !== 'Unarmed_Idle', timeScale: move.rate })
  }

  update(b: Body, delta: number, animate = true): void {
    this.root.visible = b.visible
    this.extras.shiv.visible = b.shiv
    this.extras.handset.visible = !b.shiv && b.pose === 'phone'
    this.extras.spoon.visible = !b.shiv && ((b.pose === 'sit' && !!b.eating) || (b.pose === 'search' && !!b.digging))
    if (!b.visible) return
    if (b.snowy) b.snowy = Math.max(0, b.snowy - delta)
    this.talk(b, delta)
    this.blink(b, delta)
    // Breathing out: every three seconds or so at rest, faster on the move.
    this.breathIn -= delta * (1 + this.shownSpeed * 0.4 + (b.talking || this.chatting ? 0.5 : 0))
    if (this.breathIn <= 0) {
      this.breathIn += 2.8 + cosmetic() * 0.8
      this.exhale = b.pose !== 'down' && b.pose !== 'crawl'
    }
    b.poseTime += delta
    // A blow: kick the flinch spring, bending away from whoever threw it.
    if (b.hit && (b.hitDelay ?? 0) > 0) b.hitDelay! -= delta
    else if (b.hit) {
      this.impact = b.hit
      const dx = b.x - (b.hitFromX ?? b.x)
      const dz = b.z - (b.hitFromZ ?? b.z - 1)
      const d = Math.hypot(dx, dz) || 1
      const c = Math.cos(this.shownYaw)
      const sn = Math.sin(this.shownYaw)
      // The push in the body's own frame; the axis that tips the top that way.
      const lx = (dx * c - dz * sn) / d
      const lz = (dx * sn + dz * c) / d
      this.flinchAxis.set(lz, 0, -lx).normalize()
      this.flinchVel += 9 * b.hit
      this.blinkT = 0
      b.hit = 0
    }
    if (this.flinch !== 0 || this.flinchVel !== 0) {
      const h = Math.min(delta, 1 / 30)
      this.flinchVel += (-220 * this.flinch - 13 * this.flinchVel) * h
      this.flinch += this.flinchVel * h
      if (Math.abs(this.flinch) < 1e-4 && Math.abs(this.flinchVel) < 1e-3) this.flinch = this.flinchVel = 0
    }
    b.stride += b.speed * delta * 3.2
    const s = (BODY_HEIGHT / MODEL_HEIGHT) * b.height
    this.root.scale.set(s * (0.85 + b.build * 0.15), s, s * (0.9 + b.build * 0.1))

    // Facing and speed, smoothed. A jump in place or a change to a pose that
    // is set down on a spot (a seat, a bunk) is a cut, and snaps.
    const jumped = !(Math.abs(b.x - this.lastX) + Math.abs(b.z - this.lastZ) < 1.5)
    const placed = b.pose !== this.lastPose && (b.pose === 'sit' || b.pose === 'sleep' || this.lastPose === 'sit' || this.lastPose === 'sleep')
    this.lastX = b.x
    this.lastZ = b.z
    // Knocked down, they turn to face the blow, so they fall away from it;
    // coming round, they get up the way they went down (the fall, played
    // backwards) before anything else.
    if (b.pose === 'down' && this.lastPose !== 'down') {
      this.fallYaw = b.hitFromX != null && b.hitFromZ != null && Math.hypot(b.hitFromX - b.x, b.hitFromZ - b.z) < 4 ? Math.atan2(b.hitFromX - b.x, b.hitFromZ - b.z) : b.yaw
      this.rising = 0
    } else if (b.pose !== 'down' && this.lastPose === 'down' && b.pose !== 'sleep' && b.pose !== 'sit') {
      this.rising = RISE
      this.risingFresh = true
    }
    this.rising = Math.max(0, this.rising - delta)
    this.lastPose = b.pose
    const aim = b.pose === 'down' || this.rising > 0 ? this.fallYaw : b.yaw
    if (jumped || placed || delta <= 0) {
      this.shownYaw = b.yaw
      this.yawRate = 0
      this.shownSpeed = jumped ? b.speed : this.shownSpeed
    } else {
      let d = aim - this.shownYaw
      d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2
      // Critically damped: no overshoot, no sudden start.
      const w = 16
      this.yawRate += (w * w * d - 2 * w * this.yawRate) * Math.min(delta, 1 / 30)
      this.shownYaw += this.yawRate * Math.min(delta, 1 / 30)
      const was = this.shownSpeed
      this.shownSpeed += (b.speed - this.shownSpeed) * (1 - Math.exp(-delta * 9))
      // Lean: into the turn when moving, forward as they speed up, back as
      // they pull up. Small, and eased so it never twitches.
      const upright = b.pose === 'walk' || b.pose === 'stand' || b.pose === 'cuffed' || b.pose === 'talk'
      const accel = (this.shownSpeed - was) / delta
      const wantLean = upright ? clamp(-this.yawRate * this.shownSpeed * 0.028, -0.2, 0.2) : 0
      const wantPitch = upright ? clamp(accel * 0.012 + smooth(3, 6, this.shownSpeed) * 0.05, -0.08, 0.1) : 0
      const k = 1 - Math.exp(-delta * 7)
      this.lean += (wantLean - this.lean) * k
      this.pitch += (wantPitch - this.pitch) * k
    }

    // A small step up or down (onto the treadmill, off a kerb) is taken
    // over a moment; a big change (into a top bunk) is a placement.
    if (Math.abs(b.y - this.shownY) > 0.35 || delta <= 0) this.shownY = b.y
    else this.shownY += (b.y - this.shownY) * Math.min(1, delta * 9)
    this.root.position.set(b.x, this.shownY, b.z)
    this.root.rotation.set(this.pitch, this.shownYaw, this.lean, 'YXZ')
    const k = s / (BODY_HEIGHT / MODEL_HEIGHT)
    if (b.pose === 'sit') this.root.translateZ(SIT_FORWARD * k)
    if (b.pose === 'sleep') {
      this.root.translateZ(-LIE_BACK * k)
      this.root.position.y += LIE_UP
    }
    // Banked, up to a second: clips loop or hold, so more makes no difference.
    this.owed = Math.min(1, this.owed + delta)
    if (!this.seen || (!animate && b.pose !== 'crawl')) return
    this.pose(b)
  }

  /** The height they are drawn at, eased towards the body's. */
  private shownY = 0

  /** Seconds of animation not yet played (a distant person animates in
   *  steps; their position still moves every frame). */
  private owed = 0

  /** Facing while down and getting up; seconds of getting up left. */
  /** Seconds they have been fighting, to ease into it. */
  private fightFor = 0
  private fallYaw = 0
  private rising = 0
  private risingFresh = false

  /** What the clips should be doing for this pose. */
  private choose(b: Body): void {
    this.want.clear()
    this.fade = 0.22
    if (b.pose !== 'fight') this.move = ''
    // Getting up: the fall in reverse, from where it ended, handing over to
    // standing for the last part.
    const upright = b.pose === 'stand' || b.pose === 'walk' || b.pose === 'talk' || b.pose === 'cuffed' || b.pose === 'fight'
    if (this.rising > 0 && upright) {
      const a = this.action('Death_A')
      if (this.risingFresh || !this.running.has('Death_A')) {
        a.reset()
        a.setLoop(LoopOnce, 1)
        a.clampWhenFinished = true
        a.time = a.getClip().duration
        a.timeScale = -a.getClip().duration / RISE
        a.play()
        this.running.add('Death_A')
        this.risingFresh = false
      }
      if (this.rising > RISE * 0.25) {
        this.fade = 0.1
        this.want.set('Death_A', 1)
        return
      }
      this.fade = 0.3
    } else if (this.rising > 0) this.rising = 0
    // Turning on the spot shuffles the feet round instead of swivelling on
    // them: a sharp enough turn blends in a few slow steps.
    const shuffle = clamp((Math.abs(this.yawRate) - 0.6) * 0.38, 0, 0.85)
    const speed = Math.max(this.shownSpeed, shuffle)
    switch (b.pose) {
      case 'stand':
      case 'walk':
      case 'talk':
        this.locomotion(speed)
        break
      case 'cuffed':
        // Hands behind, a shuffle: never breaks into a run.
        this.locomotion(Math.min(speed, 2.4), 'Walking_B', null)
        break
      case 'fight':
        this.fight(b)
        break
      case 'down':
        this.fade = 0.12
        // Forwards (getting up last time played it backwards).
        this.ask('Death_A', 1, { once: true, timeScale: 1 })
        break
      case 'sleep':
        this.fade = 0.35
        this.ask('Lie_Idle')
        break
      case 'sit':
        this.fade = 0.3
        this.ask('Sit_Chair_Idle')
        break
      case 'crawl':
        this.ask('Idle')
        break
      case 'phone':
        this.fade = 0.3
        this.ask('Idle')
        break
      case 'wave':
        this.fade = 0.25
        this.ask('Idle')
        break
      case 'search':
        this.fade = 0.3
        this.ask('Idle')
        break
    }
  }

  /** Eases every clip's weight towards what is wanted, keeping the total
   *  at one, and drops clips that have faded out from the mixer. */
  private blend(dt: number): void {
    const step = dt <= 0 ? 1 : Math.min(1, dt / this.fade)
    let total = 0
    for (const name of this.running) {
      const w = this.weight.get(name) ?? 0
      const target = this.want.get(name) ?? 0
      const next = w + clamp(target - w, -step, step)
      this.weight.set(name, next)
      total += next
    }
    // Weights ease in and out on an S-curve, so a blend starts and ends
    // without a jolt.
    total = 0
    for (const name of this.running) total += ease(this.weight.get(name) ?? 0)
    for (const name of [...this.running]) {
      const w = ease(this.weight.get(name) ?? 0) / (total || 1)
      const a = this.actions.get(name)!
      if (w < 0.002 && !(this.want.get(name)! > 0)) {
        a.stop()
        this.running.delete(name)
        this.weight.set(name, 0)
      } else a.setEffectiveWeight(w)
    }
  }

  /** Brings the skeleton up to date: the mixer, then any hand posing. */
  private pose(b: Body): void {
    for (const [bone, q] of this.posed) bone.quaternion.copy(q)
    this.posed.clear()
    this.choose(b)
    const dt = this.owed
    this.fightFor = b.pose === 'fight' ? this.fightFor + dt : 0
    this.blend(dt)
    this.mixer.update(dt)
    this.owed = 0
    if (b.pose === 'crawl') this.crawl(b)
    else if (b.pose === 'sleep') this.sleep(b, dt)
    else this.gaze(b, dt)
    this.gesture(b, dt)
    this.rest(b, dt)
    this.life += dt
    let w = 0
    w = this.layer('eat', b.pose === 'sit' && !!b.eating, dt, 2.5)
    if (w > 0) this.scaled(w, () => this.eat())
    else this.chewing = false
    this.seated(b, dt)
    // Each of these comes in and goes out on its own eased weight, so
    // nothing snaps when the pose changes under it.
    w = this.layer('rummage', b.pose === 'search' && !b.digging, dt, 3)
    if (w > 0) this.rummage(w)
    w = this.layer('torch', this.carrying(b), dt, 3)
    this.extras.torch.visible = w > 0.4
    if (w > 0) this.scaled(w, () => this.shine())
    w = this.layer('cuffed', b.pose === 'cuffed', dt, 3)
    if (w > 0) this.scaled(w, () => this.cuffed())
    w = this.layer('wave', b.pose === 'wave' && !b.climbing, dt, 3)
    if (w > 0) this.waving(w)
    w = this.layer('climb', b.pose === 'wave' && !!b.climbing, dt, 4)
    if (w > 0) this.scaled(w, () => this.climb())
    if (b.drill) this.drill = b.drill
    // Squats and curls standing; curls sat on a bench too.
    const working = (b.pose === 'stand' && !!b.drill && this.shownSpeed < 0.3) || (b.pose === 'sit' && b.drill === 2)
    w = this.layer('drill', working, dt, 2)
    if (w > 0) this.exercise(w, b.drillTime)
    const bells = this.drill === 2 && w > 0.4
    this.extras.dumbbellR.visible = bells
    this.extras.dumbbellL.visible = bells
    w = this.layer('pool', b.pose === 'stand' && !!b.cue && this.shownSpeed < 0.3, dt, 2)
    this.extras.cue.visible = !!b.cue && (b.pose === 'stand' || b.pose === 'walk') && !b.shiv
    if (w > 0) this.pool(w, b.cueTime)
    w = this.layer('bat', b.pose === 'stand' && !!b.bat && this.shownSpeed < 0.3, dt, 2.5)
    this.extras.bat.visible = !!b.bat && (b.pose === 'stand' || b.pose === 'walk') && !b.shiv
    if (w > 0) this.tableTennis(w, b.rally)
    w = this.layer('throw', b.throwT != null && (b.pose === 'stand' || b.pose === 'talk'), dt, 8)
    if (w > 0) this.throwing(w, b.throwT ?? 1.45)
    // Scooped up, packed and held until it is let go.
    this.extras.snowball.visible = b.throwT != null && b.throwT > 0.32 && b.throwT < 0.95 && !b.shiv
    // A snowball's mark, crumbling away over a few seconds.
    if (b.snowy != null && b.snowy > 0) {
      const k = Math.min(1, b.snowy / 2)
      this.extras.splat.visible = k > 0.05
      this.extras.splat.scale.setScalar(0.55 + 0.45 * k)
    } else this.extras.splat.visible = false
    w = this.layer('radio', !!b.radio && b.pose !== 'down' && b.pose !== 'sleep' && b.pose !== 'crawl', dt, 6)
    if (w > 0) this.keyRadio(w)
    w = this.layer('phone', b.pose === 'phone', dt, 2.5)
    if (w > 0) this.call(w)
    // Kneeling to dig eases in and out like any other blend.
    const kneel = b.pose === 'search' && !!b.digging
    this.kneel += ((kneel ? 1 : 0) - this.kneel) * (dt <= 0 ? 1 : 1 - Math.exp(-dt * 4))
    if (this.kneel > 0.003) this.dig(b, this.kneel)
    const creeping = !!b.sneak && (b.pose === 'walk' || b.pose === 'stand')
    this.crouch += ((creeping ? 1 : 0) - this.crouch) * (dt <= 0 ? 1 : 1 - Math.exp(-dt * 7))
    if (this.crouch > 0.003) this.creep(this.crouch)
    if (this.flinch !== 0 && b.pose !== 'down' && b.pose !== 'sleep') {
      this.turn('hips', this.flinchAxis, this.flinch * 0.25)
      this.turn('chest', this.flinchAxis, this.flinch * 0.6)
      this.turn('head', this.flinchAxis, this.flinch * 0.55)
    }
    this.tuck(b, dt)
  }

  /**
   * Shows or hides them for this frame's camera. Hidden, they are taken out
   * of the scene, so neither the renderer nor the scene's matrix update
   * walks their skeleton (some forty bones). Coming back into view, they
   * catch up the animation they missed.
   */
  setSeen(b: Body, seen: boolean, group: Object3D): void {
    const show = b.visible && seen
    if (show && this.root.parent !== group) group.add(this.root)
    else if (!show && this.root.parent) this.root.removeFromParent()
    const was = this.seen
    this.seen = seen
    if (seen && !was && b.visible) this.pose(b)
  }

  /** A blow just landed on them, this hard (cleared once reported). */
  impact = 0
  /** They have just started a punch or a kick (cleared once reported). */
  swung = false

  /** Their chest, in the world. */
  chestAt(out: Vector3): Vector3 {
    const bone = this.bones[BONE_INDEX.get(boneName('chest'))!]
    bone.updateWorldMatrix(true, false)
    return bone.getWorldPosition(out)
  }

  private breathIn = cosmetic() * 3
  /** They have just breathed out (cleared once seen). */
  exhale = false

  /** Where their mouth is in the world. */
  mouthAt(out: Vector3): Vector3 {
    return this.mouth.getWorldPosition(out)
  }

  /** Which way the face points (world yaw), head turn included. */
  get faceYaw(): number {
    return this.shownYaw + this.headYaw
  }

  /** Seconds until the next blink, and how far into one they are (-1: not). */
  private blinkIn = 0.5 + cosmetic() * 4
  private blinkT = -1
  private lastGaze = 0

  /**
   * Eyes: shut asleep or out cold; awake, a blink every two to six seconds
   * (now and then a double), fast down and slower up, as real lids go. A
   * sharp turn of the head brings one on early, as it does in life.
   */
  private blink(b: Body, delta: number): void {
    const u = this.material.uniforms.uBlink
    if (b.pose === 'sleep' || b.pose === 'down') {
      u.value += (1 - u.value) * Math.min(1, delta * 10)
      this.blinkT = -1
      return
    }
    if (delta > 0 && Math.abs(this.headYaw - this.lastGaze) > 2.5 * delta && this.blinkT < 0 && this.blinkIn > 0.3) this.blinkIn = 0.04
    this.lastGaze = this.headYaw
    if (this.blinkT < 0) {
      this.blinkIn -= delta
      if (this.blinkIn <= 0) {
        this.blinkT = 0
        this.blinkIn = cosmetic() < 0.12 ? 0.22 : 2 + cosmetic() * 4
      }
    }
    let shut = 0
    if (this.blinkT >= 0) {
      this.blinkT += delta
      const t = this.blinkT
      // 60ms down, 30ms held, 110ms up.
      shut = t < 0.06 ? t / 0.06 : t < 0.09 ? 1 : 1 - (t - 0.09) / 0.11
      if (t >= 0.2) {
        this.blinkT = -1
        shut = 0
      }
      shut = ease(clamp(shut, 0, 1))
    }
    // Waking up or coming round, the lids lift slowly.
    u.value = u.value > 0.5 && shut === 0 ? u.value - Math.min(u.value, delta * 3) : shut
  }

  /** Shut, a thin line; talking, it opens and closes in uneven bursts with
   *  little pauses between words. */
  private talk(b: Body, delta: number): void {
    let open = 0.18
    if ((b.talking || this.chatting) && b.pose !== 'sleep' && b.pose !== 'down') {
      this.mouthTime += delta
      const t = this.mouthTime
      const words = Math.sin(t * 2.3) + Math.sin(t * 3.7 + 1.3) * 0.6 > -0.7
      if (words) open = 0.3 + 0.7 * Math.abs(Math.sin(t * 11)) * (0.6 + 0.4 * Math.sin(t * 5.3))
    }
    if (this.chewing && b.pose === 'sit' && b.eating && !b.talking) {
      this.mouthTime += delta
      open = 0.18 + 0.22 * Math.max(0, Math.sin(this.mouthTime * 9))
    }
    this.mouth.scale.set(1 - open * 0.25, open, 1)
  }

  /** Turns a bone about one of the character's own axes (model space:
   *  +y up, +z forward), whatever its parents are doing. */
  private turn(name: string, axis: Vector3, angle: number): void {
    angle *= this.k
    const bone = this.bones[BONE_INDEX.get(boneName(name))!]
    if (!this.posed.has(bone)) this.posed.set(bone, bone.quaternion.clone())
    // The parent's rotation relative to the character, from the local
    // rotations alone: no world matrices to bring up to date (the rig's
    // scale is uniform, so it has no say in which way an axis points).
    qParent.identity()
    for (let o: Object3D | null = bone.parent; o && o !== this.root; o = o.parent) qParent.premultiply(o.quaternion)
    qDelta.setFromAxisAngle(axis, angle)
    // local' = parent^-1 * delta * parent * local
    tmpQ.copy(qParent).invert().multiply(qDelta).multiply(qParent)
    bone.quaternion.premultiply(tmpQ)
  }

  private boneWorld(name: string): Vector3 {
    const bone = this.bones[BONE_INDEX.get(boneName(name))!]
    bone.updateWorldMatrix(true, false)
    return bone.getWorldPosition(new Vector3())
  }

  /**
   * Where they look. Someone near and in front of them draws the head round
   * (and the chest a little with it), up to a natural limit; past it they
   * would have to turn, so they stop looking. With no one to look at, a
   * standing person glances about now and then. Eased, so the head never
   * snaps, and skipped for anyone the clips have busy.
   */
  private gaze(b: Body, dt: number): void {
    const free = b.pose === 'stand' || b.pose === 'walk' || b.pose === 'talk' || b.pose === 'sit' || b.pose === 'cuffed' || b.pose === 'phone'
    let yaw = 0
    let pitch = 0
    if (free && this.hasTarget) {
      const dx = this.target.x - b.x
      const dz = this.target.z - b.z
      let d = Math.atan2(dx, dz) - this.shownYaw
      d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2
      if (Math.abs(d) < 1.75) {
        yaw = clamp(d, -1.15, 1.15)
        const dist = Math.max(0.6, Math.hypot(dx, dz))
        const eye = b.y + (b.pose === 'sit' ? 1.05 : 1.5) * b.height
        pitch = clamp(-(this.target.y - eye) / dist, -0.35, this.tracking ? 0.55 : 0.35)
      }
    } else if (free && this.shownSpeed < 0.3) {
      // Idle glances: long looks one way, then another.
      const g = b.poseTime * 0.23 * this.tempo + this.glance
      yaw = (Math.sin(g) + Math.sin(g * 2.31 + 1.7) * 0.5) * 0.32
      pitch = Math.sin(g * 0.7 + 3) * 0.06
    }
    // Running, the head stays with the body.
    const hold = 1 - smooth(2.5, 5, this.shownSpeed) * 0.8
    const k = dt <= 0 ? 1 : 1 - Math.exp(-dt * (this.tracking ? 11 : 5))
    this.headYaw += (yaw * hold - this.headYaw) * k
    this.headPitch += (pitch * hold - this.headPitch) * k
    if (Math.abs(this.headYaw) + Math.abs(this.headPitch) < 0.004) return
    this.turn('chest', AXIS_Y, this.headYaw * 0.3)
    this.turn('head', AXIS_Y, this.headYaw * 0.7)
    this.turn('head', AXIS_X, this.headPitch)
  }

  /** How much each hand is talking (right, left), eased in and out. */
  private handR = 0
  private handL = 0

  /**
   * Talking with the hands. While someone speaks standing still, the
   * forearms come up and beat time with their words: a flick down on the
   * stressed syllables, a small nod with it. Each phrase picks a hand (the
   * right more often) or both, and the hands drift between phrases rather
   * than switching. Laid over the idle, so they still breathe and shift.
   */
  private gesture(b: Body, dt: number): void {
    const free = (b.pose === 'stand' || b.pose === 'talk') && this.shownSpeed < 0.6
    const talking = free && (b.talking || this.chatting)
    const t = this.mouthTime
    let wantR = 0
    let wantL = 0
    if (talking) {
      const phrase = Math.floor(t / 2.6 + this.glance)
      const pick = Math.abs(Math.sin(phrase * 12.9898 + this.glance) * 43758.5453) % 1
      wantR = pick < 0.75 ? 1 : 0
      wantL = pick > 0.5 ? 1 : 0
      // A pause between phrases: the hands settle a little.
      if ((t / 2.6 + this.glance) % 1 > 0.85) {
        wantR *= 0.45
        wantL *= 0.45
      }
    }
    const k = dt <= 0 ? 1 : 1 - Math.exp(-dt * 4)
    this.handR += (wantR - this.handR) * k
    this.handL += (wantL - this.handL) * k
    if (this.handR + this.handL < 0.01) return
    // Stresses fall on the words, as the mouth has them.
    const words = smooth(-0.9, -0.5, Math.sin(t * 2.3) + Math.sin(t * 3.7 + 1.3) * 0.6)
    const beat = Math.max(0, Math.sin(t * 4.1 + Math.sin(t * 1.3))) ** 3 * words
    const lift = 0.85 + 0.2 * Math.sin(t * 1.7 + this.glance)
    const arm = (side: 'l' | 'r', w: number, phase: number) => {
      if (w < 0.005) return
      const out = side === 'l' ? 1 : -1
      const sway = Math.sin(t * 0.9 + phase)
      this.turn(`upperarm_${side}`, AXIS_X, -(0.28 + 0.08 * sway) * w)
      this.turn(`upperarm_${side}`, AXIS_Z, out * (0.14 + 0.06 * sway) * w)
      this.turn(`lowerarm_${side}`, AXIS_X, -(lift - beat * 0.45) * w)
      // Palm turned a little up and in, as in an open, explaining hand.
      this.turn(`hand_${side}`, AXIS_Z, -out * (0.35 + 0.15 * sway) * w)
    }
    arm('r', this.handR, 0)
    arm('l', this.handL, 2.1)
    this.turn('head', AXIS_X, beat * 0.09 * Math.max(this.handR, this.handL))
    this.turn('chest', AXIS_Y, (this.handR - this.handL) * 0.06)
  }

  /**
   * A meal at the canteen table: scoop, lift the spoon to the mouth (the
   * head dipping to meet it), a moment, back down; chewing between
   * mouthfuls. Each at their own pace, with the other forearm on the table.
   */
  private eat(): void {
    const len = 4.2 / this.tempo
    const ph = ((this.life + this.glance) % len) / len
    // 0..1: how far up the spoon is.
    const up = ph < 0.18 ? 0 : ph < 0.36 ? ease((ph - 0.18) / 0.18) : ph < 0.48 ? 1 : ph < 0.68 ? 1 - ease((ph - 0.48) / 0.2) : 0
    const scoop = ph < 0.18 ? Math.sin((ph / 0.18) * Math.PI) : 0
    // The shoulder is about level with the chin: the mouth is reached with
    // the upper arm raised forward and in, the forearm only a little bent.
    this.turn('upperarm_r', AXIS_X, -0.15 - 1.1 * up)
    this.turn('upperarm_r', AXIS_Z, -0.05 + 0.45 * up)
    this.turn('lowerarm_r', AXIS_X, -0.35 - 0.45 * up + 0.25 * scoop)
    this.turn('hand_r', AXIS_X, 0.3 * scoop - 0.25 * up)
    // The other forearm rests on the table.
    this.turn('upperarm_l', AXIS_X, -0.15)
    this.turn('lowerarm_l', AXIS_X, -0.4)
    this.turn('head', AXIS_X, 0.14 * up + 0.06)
    this.turn('chest', AXIS_X, 0.06 + 0.04 * up)
    this.chewing = ph > 0.42 && ph < 0.95
  }

  /** The resting stance shown, and how far into it they are. */
  private stance = 0
  private stanceIn = 0

  /**
   * How someone stands about with nothing to do. After a few seconds still,
   * the arms find a resting place: folded across the chest, clasped behind
   * the back (an officer's habit) or hands on the hips, now and then changing
   * to another, back to hanging loose to move or talk. Eased in and out, and
   * laid over the idle so the breathing still shows.
   */
  private rest(b: Body, dt: number): void {
    const still = (b.pose === 'stand' || b.pose === 'talk') && this.shownSpeed < 0.15 && !b.sneak && !b.drill && this.handR + this.handL < 0.05
    let want = 0
    if (b.stance !== undefined) want = b.stance
    else if (still && b.poseTime > 2.5 && !this.isPlayer) {
      // A new choice every quarter minute or so; some of the time, none.
      const slot = Math.floor(b.poseTime / (13 / this.tempo) + this.glance)
      const r = Math.abs(Math.sin(slot * 78.233 + this.glance * 3.1) * 43758.5453) % 1
      if (b.uniform) want = r < 0.6 ? 2 : r < 0.8 ? 1 : r < 0.9 ? 3 : 0
      else want = r < 0.35 ? 1 : r < 0.5 ? 3 : r < 0.62 ? 2 : 0
    }
    if (!still && b.stance === undefined) want = 0
    // Out of one before into the next.
    const k = dt <= 0 ? 1 : Math.min(1, dt * 2.2)
    if (want !== this.stance) {
      this.stanceIn = Math.max(0, this.stanceIn - k)
      if (this.stanceIn === 0) this.stance = want
    } else this.stanceIn = Math.min(1, this.stanceIn + k)
    if (this.stance === 0 || this.stanceIn <= 0) return
    const w = ease(this.stanceIn)
    const s = Math.sin(this.mouthTime * 0.8 + this.glance) * 0.04
    if (this.stance === 1) {
      // Folded: upper arms forward and in, forearms across, one over the other.
      for (const [side, out, over] of [['r', -1, 0.06], ['l', 1, -0.06]] as const) {
        this.turn(`upperarm_${side}`, AXIS_X, (-0.12 + s + over) * w)
        this.turn(`upperarm_${side}`, AXIS_Z, out * 0.12 * w)
        this.turn(`lowerarm_${side}`, AXIS_X, -0.95 * w)
        this.turn(`lowerarm_${side}`, AXIS_Y, out * -1.25 * w)
        this.turn(`hand_${side}`, AXIS_Y, out * -0.3 * w)
      }
      this.turn('chest', AXIS_X, -0.04 * w)
      this.turn('head', AXIS_X, 0.03 * w)
    } else if (this.stance === 2) {
      // Hands behind: arms back, forearms in to meet at the small of the back.
      for (const [side, out] of [['r', -1], ['l', 1]] as const) {
        this.turn(`upperarm_${side}`, AXIS_X, (0.32 + s) * w)
        this.turn(`upperarm_${side}`, AXIS_Z, out * 0.1 * w)
        this.turn(`lowerarm_${side}`, AXIS_Y, out * 1.5 * w)
        this.turn(`lowerarm_${side}`, AXIS_X, -0.5 * w)
      }
      this.turn('chest', AXIS_X, -0.06 * w)
      this.turn('head', AXIS_X, -0.03 * w)
    } else if (this.stance === 3) {
      // Hands on hips: elbows out, wrists back to the waist.
      for (const [side, out] of [['r', -1], ['l', 1]] as const) {
        this.turn(`upperarm_${side}`, AXIS_Z, out * (0.85 + s) * w)
        this.turn(`upperarm_${side}`, AXIS_X, 0.15 * w)
        this.turn(`lowerarm_${side}`, AXIS_Z, out * -1.4 * w)
        this.turn(`lowerarm_${side}`, AXIS_Y, out * 0.6 * w)
        this.turn(`hand_${side}`, AXIS_Z, out * -0.4 * w)
      }
      this.turn('chest', AXIS_X, -0.05 * w)
      this.turn('hips', AXIS_X, 0.03 * w)
    }
  }

  private kneel = 0


  /**
   * A wave: the right arm up, elbow out, the forearm upright and swinging
   * from the elbow, the hand loose; the head tilts a little with it and
   * the other arm hangs easy. It starts with the hand coming up, not there.
   */
  private waving(w: number): void {
    const t = this.life * this.tempo + this.glance
    const swing = Math.sin(t * 7.5)
    this.turn('upperarm_r', AXIS_Z, -1.4 * w)
    this.turn('upperarm_r', AXIS_X, -0.25 * w)
    this.turn('lowerarm_r', AXIS_Z, (-1.25 + 0.4 * swing) * w)
    this.turn('hand_r', AXIS_Z, 0.25 * swing * w)
    this.turn('head', AXIS_Z, -0.06 * w)
    this.turn('chest', AXIS_Z, (0.05 + 0.02 * swing) * w)
  }

  /**
   * Up the rope: hand over hand, each hand reaching high and pulling down
   * to the chest while the other goes up; the knees come up in turn to
   * walk the feet up the wall; the head tipped back to see the top.
   */
  private climb(): void {
    const t = this.life * 2.4
    for (const [side, ph] of [['r', 0], ['l', Math.PI]] as const) {
      const reach = 0.5 + 0.5 * Math.sin(t + ph)
      this.turn(`upperarm_${side}`, AXIS_X, -(1.7 + 1.0 * reach))
      this.turn(`lowerarm_${side}`, AXIS_X, -(0.9 - 0.8 * reach))
      const step = Math.max(0, Math.sin(t + ph + Math.PI / 2))
      this.turn(`upperleg_${side}`, AXIS_X, -(0.3 + 0.8 * step))
      this.turn(`lowerleg_${side}`, AXIS_X, 0.3 + 1.0 * step)
    }
    this.turn('spine', AXIS_X, -0.1)
    this.turn('head', AXIS_X, -0.35)
  }

  /**
   * The gym. Squats: arms out straight ahead for balance, down until the
   * thighs are near level, a breath at the bottom, drive back up. Curls:
   * fists up to the shoulders one arm at a time, elbows tucked, the body
   * rocking a touch with the effort. Each at their own pace.
   */
  private exercise(w: number, at?: number): void {
    const t = at ?? this.life * this.tempo + this.glance
    if (this.drill === 1) {
      const ph = (t / 2.2) % 1
      // Down slowly, a pause, up faster.
      const d = ph < 0.5 ? ease(ph / 0.5) : ph < 0.6 ? 1 : ph < 0.85 ? 1 - ease((ph - 0.6) / 0.25) : 0
      const k = d * w
      const footY = () => Math.min(this.boneWorld('foot_l').y, this.boneWorld('foot_r').y)
      const before = footY()
      this.turn('upperleg_l', AXIS_X, -1.25 * k)
      this.turn('upperleg_r', AXIS_X, -1.25 * k)
      this.turn('lowerleg_l', AXIS_X, 1.6 * k)
      this.turn('lowerleg_r', AXIS_X, 1.6 * k)
      this.turn('foot_l', AXIS_X, -0.35 * k)
      this.turn('foot_r', AXIS_X, -0.35 * k)
      this.turn('spine', AXIS_X, 0.35 * k)
      this.turn('head', AXIS_X, -0.3 * k)
      for (const side of ['l', 'r'] as const) {
        this.turn(`upperarm_${side}`, AXIS_X, -(0.4 + 1.0 * d) * w)
        this.turn(`lowerarm_${side}`, AXIS_X, -0.15 * w)
      }
      this.root.position.y -= footY() - before
    } else {
      const ph = (t / 2.6) % 1
      // Late in a long set the arms tire: each rep is heaved up with a sway
      // of the back and a tip of the head, and lowered slower.
      const strain = at != null ? Math.min(1, Math.max(0, (at - 12) / 8)) : 0
      const rep = (p: number) => {
        if (p >= 0.5) return 0
        const up = 0.18 + 0.1 * strain
        return p < up ? ease(p / up) : 1 - ease((p - up) / (0.5 - up))
      }
      const r = rep(ph)
      const l = rep((ph + 0.5) % 1)
      const heave = (r * (ph < 0.25 ? 1 : 0) + l * (ph >= 0.5 && ph < 0.75 ? 1 : 0)) * strain
      this.turn('spine', AXIS_X, -0.14 * heave * w)
      this.turn('head', AXIS_X, -0.18 * heave * w)
      for (const [side, k, out] of [['r', r, -1], ['l', l, 1]] as const) {
        this.turn(`upperarm_${side}`, AXIS_X, (-0.08 - 0.12 * k) * w)
        this.turn(`upperarm_${side}`, AXIS_Z, -out * 0.2 * w)
        this.turn(`lowerarm_${side}`, AXIS_X, -(0.35 + 1.9 * k) * w)
        this.turn(`lowerarm_${side}`, AXIS_Z, out * 0.8 * k * w)
      }
      this.turn('spine', AXIS_X, -0.05 * (r + l) * w)
      this.turn('head', AXIS_X, -0.06 * (r + l) * w)
    }
  }

  /**
   * A snowball: stoop and scoop a handful, straighten and pack it between
   * both hands, wind the throwing arm back with the other pointing at the
   * mark and the shoulders turned away, then whip it through (released at
   * 0.95 s, see Snowballs) and follow through, weight going forward.
   */
  private throwing(w: number, t: number): void {
    const k = (a: number, b: number) => ease(clamp((t - a) / (b - a), 0, 1))
    const stoop = k(0, 0.3) * (1 - k(0.38, 0.62))
    const pack = k(0.38, 0.55) * (1 - k(0.7, 0.8))
    const wind = k(0.66, 0.92) * (1 - k(0.94, 1.04))
    const whip = k(0.94, 1.04) * (1 - k(1.12, 1.45))
    // Down for the snow: bent at the hips and knees, the right hand to the ground.
    const footY = () => Math.min(this.boneWorld('foot_l').y, this.boneWorld('foot_r').y)
    const before = stoop > 0.01 ? footY() : 0
    this.turn('spine', AXIS_X, (1.0 * stoop + 0.28 * whip - 0.06 * wind) * w)
    this.turn('head', AXIS_X, (-0.45 * stoop - 0.15 * whip) * w)
    this.turn('upperleg_l', AXIS_X, -0.75 * stoop * w)
    this.turn('upperleg_r', AXIS_X, -0.75 * stoop * w)
    this.turn('lowerleg_l', AXIS_X, 1.1 * stoop * w)
    this.turn('lowerleg_r', AXIS_X, 1.1 * stoop * w)
    this.turn('foot_l', AXIS_X, -0.3 * stoop * w)
    this.turn('foot_r', AXIS_X, -0.3 * stoop * w)
    this.turn('upperarm_r', AXIS_X, -0.95 * stoop * w)
    this.turn('upperarm_l', AXIS_X, -0.4 * stoop * w)
    // Knees bent: down onto the feet, not through the floor.
    if (stoop > 0.01) this.root.position.y -= footY() - before
    // Packing it: both hands together before the chest.
    for (const [side, out] of [['r', -1], ['l', 1]] as const) {
      this.turn(`upperarm_${side}`, AXIS_X, -0.4 * pack * w)
      this.turn(`upperarm_${side}`, AXIS_Z, out * 0.12 * pack * w)
      this.turn(`lowerarm_${side}`, AXIS_X, -0.85 * pack * w)
      this.turn(`lowerarm_${side}`, AXIS_Y, out * -1.05 * pack * w)
    }
    // Wound up: elbow high beside the head, the hand back behind it; the
    // left arm out at the target; shoulders turned away.
    this.turn('chest', AXIS_Y, (0.5 * wind - 0.45 * whip) * w)
    this.turn('upperarm_r', AXIS_X, (-2.3 * wind - 1.15 * whip) * w)
    this.turn('upperarm_r', AXIS_Z, 0.35 * wind * w)
    this.turn('lowerarm_r', AXIS_X, (-1.7 * wind - 0.2 * whip) * w)
    this.turn('upperarm_l', AXIS_X, (-1.35 * wind - 0.4 * whip) * w)
    this.turn('upperarm_l', AXIS_Z, 0.2 * whip * w)
  }

  /**
   * Pool: every few seconds they bend in over the table, the left hand
   * flat on the cloth for a bridge and the cue drawn back along the right
   * forearm; two slow practice strokes, a pause, the shot, and they stay
   * down a moment watching it roll before straightening to chalk up and
   * wait their turn.
   */
  /** Where they were in the last shot's cycle, to catch the moment of the shot. */
  private cueT = 0
  /** They have just played a shot (cleared once reported). */
  shot = false

  private pool(w: number, at?: number): void {
    const t = at != null ? Math.min(at, 6.99) : (this.life * this.tempo + this.glance * 3) % 7
    if (this.cueT < 3.68 && t >= 3.68 && w > 0.5) this.shot = true
    this.cueT = t
    // 0..1 how far down over the table, eased in and out.
    const down = t < 0.7 ? ease(t / 0.7) : t < 4.6 ? 1 : t < 5.4 ? 1 - ease((t - 4.6) / 0.8) : 0
    // The stroke: two practice strokes, a stillness, then the shot.
    let stroke = 0
    if (t > 0.9 && t < 2.9) stroke = Math.sin(((t - 0.9) / 1.0) * Math.PI * 2) * 0.5
    else if (t > 3.3 && t < 3.6) stroke = -ease((t - 3.3) / 0.3) * 0.6
    else if (t >= 3.6 && t < 3.75) stroke = -0.6 + ease((t - 3.6) / 0.15) * 1.4
    else if (t >= 3.75 && t < 4.6) stroke = 0.8
    const k = down * w
    // The table comes up to their chest, so it is a lean, not a fold.
    this.turn('spine', AXIS_X, 0.5 * k)
    this.turn('chest', AXIS_X, 0.15 * k)
    this.turn('head', AXIS_X, -0.5 * k)
    this.turn('hips', AXIS_Y, -0.25 * k)
    // The bridge hand reaches out and down to the cloth.
    this.turn('upperarm_l', AXIS_X, -1.25 * k)
    this.turn('upperarm_l', AXIS_Z, 0.15 * k)
    this.turn('lowerarm_l', AXIS_X, -0.2 * k)
    // The cue arm: upper arm back and steady, the forearm the pendulum.
    this.turn('upperarm_r', AXIS_X, (0.35 * k - 0.15 * (1 - down)) * w)
    this.turn('upperarm_r', AXIS_Z, -0.12 * w)
    this.turn('lowerarm_r', AXIS_X, (-1.1 * k + stroke * 0.6 * k - 0.6 * (1 - down)) * w)
    // The wrist cocked so the cue rises from the hip to the cloth, and turned
    // back against each stroke so the cue slides along its line rather
    // than see-sawing.
    this.turn('hand_r', AXIS_X, (-0.45 - stroke * 0.6) * k)
  }

  /**
   * Table tennis: on the toes, bent a little at the waist, bat held out in
   * front. In a rally each stroke is timed to the ball: the bat goes back
   * as it comes, meets it square in front at the moment it arrives, and
   * carries through across the body, the shoulders turning with it. With
   * no rally, a little bounce on the spot, waiting.
   */
  private tableTennis(w: number, rally: number | undefined): void {
    const bounce = Math.sin(this.life * 7 + this.glance) * 0.5 + 0.5
    let back = 0
    let through = 0
    if (rally != null) {
      if (rally < 0.35) back = Math.sin(Math.PI * (1 - rally / 0.35))
      const since = 1.7 - rally
      if (since >= 0 && since < 0.35) through = Math.sin((Math.PI * since) / 0.35)
    }
    const swing = (-0.9 * back + 0.75 * through) * w
    this.turn('spine', AXIS_X, (0.22 + bounce * 0.03) * w)
    this.turn('head', AXIS_X, -0.2 * w)
    this.turn('chest', AXIS_Y, swing * 0.45)
    this.turn('upperarm_r', AXIS_X, -0.55 * w)
    this.turn('upperarm_r', AXIS_Z, -0.2 * w)
    this.turn('upperarm_r', AXIS_Y, swing)
    this.turn('lowerarm_r', AXIS_X, (-0.8 + 0.25 * through) * w)
    this.turn('upperarm_l', AXIS_X, -0.3 * w)
    this.turn('upperarm_l', AXIS_Z, 0.25 * w)
    this.turn('lowerarm_l', AXIS_X, -1.0 * w)
    this.root.position.y += bounce * 0.015 * w
  }

  /**
   * Cuffed: wrists together behind the back, so the arms no longer swing;
   * the shoulders hunched forward and the head down, with only a glance up
   * now and then.
   */
  private cuffed(): void {
    const up = Math.max(0, Math.sin(this.life * 0.5 + this.glance)) ** 6
    for (const [side, out] of [['r', -1], ['l', 1]] as const) {
      this.turn(`upperarm_${side}`, AXIS_X, 0.5)
      this.turn(`upperarm_${side}`, AXIS_Z, -out * 0.05)
      this.turn(`lowerarm_${side}`, AXIS_Y, out * 2.3)
      this.turn(`lowerarm_${side}`, AXIS_X, -0.3)
    }
    this.turn('chest', AXIS_X, 0.12)
    this.turn('head', AXIS_X, 0.28 - 0.3 * up)
  }

  /** A clock that never resets, for the laid-over poses' rhythms: they
   *  keep their place while fading out after the pose has changed. */
  private life = cosmetic() * 50
  /** How far in each laid-over pose is (0..1, before easing). */
  private readonly layers = new Map<string, number>()
  /** The workout last asked for, kept while it fades out. */
  private drill = 0
  /** Scales every turn while a layer fades (see `scaled`). */
  private k = 1

  /** Moves a layer's weight towards on or off at `rate` per second; eased. */
  private layer(key: string, on: boolean, dt: number, rate: number): number {
    let v = this.layers.get(key) ?? 0
    v = dt <= 0 ? (on ? 1 : 0) : clamp(v + (on ? dt : -dt) * rate, 0, 1)
    this.layers.set(key, v)
    return v < 0.002 ? 0 : ease(v)
  }

  /** Runs a pose written at full strength at a fraction of it. */
  private scaled(w: number, pose: () => void): void {
    this.k = w
    pose()
    this.k = 1
  }

  /** Holding a torch now: walking or standing about, not fighting or searching. */
  private carrying(b: Body): boolean {
    return !!b.torch && !b.shiv && (b.pose === 'walk' || b.pose === 'stand' || b.pose === 'talk')
  }

  /**
   * The torch held out ahead and a little down, elbow bent, the forearm
   * steady while the upper arm still swings a touch with the stride; it
   * sweeps slowly side to side as they look about.
   */
  private shine(): void {
    const sweep = Math.sin(this.life * 0.6 + this.glance) * 0.18
    this.turn('upperarm_r', AXIS_X, -0.25)
    this.turn('upperarm_r', AXIS_Z, 0.1)
    this.turn('lowerarm_r', AXIS_X, -0.2)
    this.turn('lowerarm_r', AXIS_Y, 0.1 + sweep)
    this.turn('hand_r', AXIS_X, 1.0)
  }
  /** The sitting stance shown and how far into it they are. */
  private seat = 0
  private seatIn = 0

  /**
   * Sat with nothing to do, nobody sits still for long: they lean forward
   * on their elbows, or sit back with the arms folded, changing every so often, each change eased out and in.
   */
  private seated(b: Body, dt: number): void {
    const free = b.pose === 'sit' && !b.eating && !b.drill
    let want = 0
    if (free && b.poseTime > 1.5) {
      const slot = Math.floor(b.poseTime / (11 / this.tempo) + this.glance * 0.7)
      const r = Math.abs(Math.sin(slot * 39.17 + this.glance * 1.3) * 43758.5453) % 1
      want = b.stance ?? (r < 0.35 ? 1 : r < 0.7 ? 2 : 0)
    }
    const k = dt <= 0 ? 1 : Math.min(1, dt * 1.8)
    if (want !== this.seat) {
      this.seatIn = Math.max(0, this.seatIn - k)
      if (this.seatIn === 0) this.seat = want
    } else this.seatIn = Math.min(1, this.seatIn + k)
    if (!free || this.seat === 0 || this.seatIn <= 0) return
    const w = ease(this.seatIn)
    const br = Math.sin(this.mouthTime * 0.9 + this.glance) * 0.03
    if (this.seat === 1) {
      // Forward, forearms down on the table or the knees.
      this.turn('spine', AXIS_X, (0.32 + br) * w)
      this.turn('chest', AXIS_X, 0.1 * w)
      this.turn('head', AXIS_X, -0.2 * w)
      for (const [side, out] of [['r', -1], ['l', 1]] as const) {
        this.turn(`upperarm_${side}`, AXIS_X, -0.95 * w)
        this.turn(`upperarm_${side}`, AXIS_Z, -out * 0.15 * w)
        this.turn(`lowerarm_${side}`, AXIS_X, -0.55 * w)
        this.turn(`lowerarm_${side}`, AXIS_Y, out * -0.6 * w)
      }
    } else {
      // Back in the seat, arms folded, chin up.
      this.turn('spine', AXIS_X, (-0.16 + br) * w)
      this.turn('head', AXIS_X, 0.08 * w)
      for (const [side, out, over] of [['r', -1, 0.06], ['l', 1, -0.06]] as const) {
        this.turn(`upperarm_${side}`, AXIS_X, (-0.12 + over) * w)
        this.turn(`upperarm_${side}`, AXIS_Z, out * 0.12 * w)
        this.turn(`lowerarm_${side}`, AXIS_X, -0.95 * w)
        this.turn(`lowerarm_${side}`, AXIS_Y, out * -1.25 * w)
      }
    }
  }


  /**
   * Hands-on work in front of them at waist height: going through a bag or
   * a bunk, patting someone down, trying a door. Bent a little over it, the
   * hands take turns reaching in, feeling about and drawing back, the head
   * following whichever is busy; every few seconds they straighten, look at
   * what they found and go back in.
   */
  private rummage(w: number): void {
    const t = this.life * this.tempo + this.glance
    // A look every five seconds or so: up, the right hand lifted to see.
    const cyc = (t / 5.2) % 1
    const look = cyc > 0.78 ? Math.sin(((cyc - 0.78) / 0.22) * Math.PI) : 0
    const busy = 1 - look
    // Hands alternate, each reach eased: in, feel, out.
    const reach = (ph: number) => {
      const c = ((t * 0.95 + ph) % 1 + 1) % 1
      return c < 0.5 ? Math.sin(c * Math.PI * 2) ** 2 : 0
    }
    const r = reach(0) * busy
    const l = reach(0.5) * busy
    const feel = Math.sin(t * 9) * 0.06 * busy
    this.turn('spine', AXIS_X, (0.22 + 0.06 * (r + l) - 0.18 * look) * w)
    this.turn('chest', AXIS_X, (0.12 - 0.08 * look) * w)
    this.turn('head', AXIS_X, (0.25 - 0.3 * look) * w)
    this.turn('head', AXIS_Y, ((r - l) * 0.18 + look * 0.1) * w)
    this.turn('chest', AXIS_Y, (r - l) * 0.08 * w)
    for (const [side, out, k] of [['r', -1, r], ['l', 1, l]] as const) {
      const lift = side === 'r' ? look : 0
      this.turn(`upperarm_${side}`, AXIS_X, (-0.45 - 0.35 * k - 0.35 * lift + feel) * w)
      this.turn(`upperarm_${side}`, AXIS_Z, -out * (0.25 + 0.08 * k) * w)
      this.turn(`lowerarm_${side}`, AXIS_X, (-0.75 + 0.35 * k - 0.6 * lift) * w)
      this.turn(`hand_${side}`, AXIS_X, (0.3 * k - feel * 2) * w)
    }
  }

  /**
   * On the payphone: the receiver up at the ear, elbow out, the head tilted
   * into it, the weight on one hip; the free hand rests on the hip and now
   * and then comes up to make a point, and every so often they glance round
   * to see who is listening.
   */
  /**
   * On the radio: the left hand comes across to the set clipped on the right
   * of the chest and holds the button, the chin tucks down and round to talk
   * into it, and the words come in little nods. Over a walk or a run, so the
   * legs carry on.
   */
  private keyRadio(w: number): void {
    const t = this.life * 9
    const nod = Math.max(0, Math.sin(t)) * 0.06
    this.turn('upperarm_l', AXIS_X, -0.8 * w)
    this.turn('upperarm_l', AXIS_Z, -1.6 * w)
    this.turn('lowerarm_l', AXIS_X, -1.0 * w)
    this.turn('lowerarm_l', AXIS_Y, -0.4 * w)
    this.turn('head', AXIS_X, (0.28 + nod) * w)
    this.turn('head', AXIS_Y, -0.3 * w)
    this.turn('head', AXIS_Z, -0.1 * w)
  }

  private call(w: number): void {
    const t = this.life * this.tempo + this.glance
    const point = Math.max(0, Math.sin(t * 0.7)) ** 4
    const beat = Math.max(0, Math.sin(t * 4.3)) ** 2 * point
    this.turn('upperarm_r', AXIS_X, -0.35 * w)
    this.turn('upperarm_r', AXIS_Z, -0.8 * w)
    this.turn('lowerarm_r', AXIS_Z, -2.3 * w)
    this.turn('lowerarm_r', AXIS_X, -0.3 * w)
    this.turn('hand_r', AXIS_X, 0.3 * w)
    this.turn('head', AXIS_Z, -0.16 * w)
    this.turn('hips', AXIS_Z, 0.05 * w)
    this.turn('spine', AXIS_Z, -0.05 * w)
    // The free hand: on the hip, or up and talking.
    const rest = 1 - point
    this.turn('upperarm_l', AXIS_Z, (0.6 * rest + 0.2 * point) * w)
    this.turn('upperarm_l', AXIS_X, (0.1 * rest - 0.35 * point) * w)
    this.turn('lowerarm_l', AXIS_Z, -1.2 * rest * w)
    this.turn('lowerarm_l', AXIS_X, (-0.3 * rest - (1.0 - beat * 0.4) * point) * w)
    this.turn('head', AXIS_X, beat * 0.08 * w)
  }

  /**
   * Digging the tunnel: down on both knees over the hole, bent low, both
   * hands round the tool. Each stroke is a wind-up, a hard stab down into
   * the floor, a twist and drag back to lever the rubble out; now and then
   * a pause to sit back and look over a shoulder for the screws.
   */
  private dig(b: Body, k: number): void {
    const len = 1.05 / this.tempo
    const t = b.poseTime + this.glance
    const ph = (t % len) / len
    // The stroke: lift (0..0.35), stab (0.35..0.45), drag (0.45..0.85), rest.
    const lift = ph < 0.35 ? ease(ph / 0.35) : ph < 0.45 ? 1 - ease((ph - 0.35) / 0.1) : 0
    const drag = ph < 0.45 ? 0 : ph < 0.85 ? ease((ph - 0.45) / 0.4) : 1 - ease((ph - 0.85) / 0.15)
    // Every eighth stroke or so, a look round.
    const look = ((t / len) % 8) / 8
    const wary = look > 0.86 ? Math.sin(((look - 0.86) / 0.14) * Math.PI) : 0
    const work = k * (1 - wary * 0.85)
    const footY = () => Math.min(this.boneWorld('foot_l').y, this.boneWorld('foot_r').y, this.boneWorld('lowerleg_l').y, this.boneWorld('lowerleg_r').y)
    const before = footY()
    // Knees down: thighs a little forward, shins folded back along the floor.
    this.turn('upperleg_l', AXIS_X, -0.35 * k)
    this.turn('upperleg_r', AXIS_X, -0.45 * k)
    this.turn('lowerleg_l', AXIS_X, 1.75 * k)
    this.turn('lowerleg_r', AXIS_X, 1.75 * k)
    this.turn('foot_l', AXIS_X, 0.6 * k)
    this.turn('foot_r', AXIS_X, 0.6 * k)
    // Bent over the hole, rocking into each stab.
    this.turn('hips', AXIS_X, (0.35 + 0.06 * lift - 0.05 * drag) * k * (1 - wary * 0.6))
    this.turn('spine', AXIS_X, (0.3 - 0.1 * lift + 0.08 * (1 - lift) * (1 - drag)) * k * (1 - wary * 0.5))
    this.turn('chest', AXIS_X, (0.2 - 0.08 * lift) * k)
    // Head up a little to see the work; on a look round, up and over the shoulder.
    this.turn('head', AXIS_X, (-0.25 - 0.25 * wary) * k)
    this.turn('head', AXIS_Y, wary * 0.9 * (Math.sin(this.glance) > 0 ? 1 : -1) * k)
    // Both hands to the floor in front, raised and driven down together.
    for (const [side, out] of [['r', -1], ['l', 1]] as const) {
      this.turn(`upperarm_${side}`, AXIS_X, (-0.45 - 1.25 * lift + 0.25 * drag) * work - 0.25 * k * wary)
      this.turn(`upperarm_${side}`, AXIS_Z, -out * 0.2 * k)
      this.turn(`lowerarm_${side}`, AXIS_X, (-0.2 - 1.2 * lift - 0.35 * drag) * work)
    }
    this.turn('hand_r', AXIS_X, (0.5 - 0.6 * lift + 0.3 * drag) * work)
    this.turn('hand_r', AXIS_Z, 0.4 * drag * work)
    this.turn('hand_l', AXIS_X, 0.3 * work)
    this.root.position.y -= footY() - before + 0.02 * k
    const bit = ph >= 0.42 && wary < 0.05
    if (bit && this.lastPh < 0.42) this.stab = true
    this.lastPh = ph
  }

  private lastPh = 0

  /** The tool just bit into the floor this frame (for a spray of dirt). */
  stab = false

  /** Passing the time with whoever stands next to them: their turn to talk. */
  chatting = false

  /** Between mouthfuls the jaw works. */
  private chewing = false

  /**
   * Creeping: the knees bend and the hips drop, the back hunches forward,
   * the head comes up to keep looking ahead, and the arms come in and
   * forward, ready. Laid over the walk, so the legs still step; the body is
   * then lowered until the lower foot is back on the floor.
   */
  private creep(k: number): void {
    const footY = () => Math.min(this.boneWorld('foot_l').y, this.boneWorld('foot_r').y)
    const before = footY()
    this.turn('upperleg_l', AXIS_X, -0.75 * k)
    this.turn('upperleg_r', AXIS_X, -0.75 * k)
    this.turn('lowerleg_l', AXIS_X, 1.05 * k)
    this.turn('lowerleg_r', AXIS_X, 1.05 * k)
    this.turn('foot_l', AXIS_X, -0.3 * k)
    this.turn('foot_r', AXIS_X, -0.3 * k)
    this.turn('spine', AXIS_X, 0.28 * k)
    this.turn('chest', AXIS_X, 0.18 * k)
    this.turn('head', AXIS_X, -0.36 * k)
    this.turn('upperarm_l', AXIS_X, -0.35 * k)
    this.turn('upperarm_r', AXIS_X, -0.35 * k)
    this.turn('lowerarm_l', AXIS_X, -0.5 * k)
    this.turn('lowerarm_r', AXIS_X, -0.5 * k)
    this.root.position.y -= footY() - before
  }

  /**
   * Asleep: slow, deep breaths (about one every four seconds, each a little
   * different), the chest rising and the head rolling with them, and now
   * and then a stir, a shrug of the shoulders and a turn of the head.
   */
  /** The sleeping posture shown and how far into it (see `sleep`). */
  private nap = 0
  private napIn = 0

  private sleep(b: Body, dt: number): void {
    const t = b.poseTime * this.tempo * 0.95 + this.glance
    const breath = Math.sin(t * 1.55) * (0.8 + 0.2 * Math.sin(t * 0.31))
    // A stir: a short, eased bump every half minute or so.
    const cycle = (t * 0.035) % 1
    const stir = cycle < 0.06 ? Math.sin((cycle / 0.06) * Math.PI) : 0
    // Nobody sleeps in one position all night: at each stir they may settle
    // differently: an arm across, sprawled out, a hand up by the face.
    const turnNo = Math.floor(t * 0.035 + 0.97)
    const r = Math.abs(Math.sin(turnNo * 51.31 + this.glance * 2.1) * 43758.5453) % 1
    const want = b.stance ?? (r < 0.25 ? 0 : r < 0.5 ? 1 : r < 0.75 ? 2 : 3)
    const k = dt <= 0 ? 1 : Math.min(1, dt * 0.9)
    if (want !== this.nap) {
      this.napIn = Math.max(0, this.napIn - k)
      if (this.napIn === 0) this.nap = want
    } else this.napIn = Math.min(1, this.napIn + k)
    this.turn('chest', AXIS_X, -breath * 0.035 - stir * 0.08)
    this.turn('head', AXIS_X, breath * 0.03)
    this.turn('head', AXIS_Z, stir * 0.25 * Math.sign(Math.sin(this.glance)))
    this.turn('upperarm_l', AXIS_X, breath * 0.03)
    this.turn('upperarm_r', AXIS_X, breath * 0.03)
    const w = ease(this.napIn)
    if (this.nap === 0 || w <= 0) return
    // Curled on one side by default, the top arm and leg are what show.
    if (this.nap === 1) {
      // The top arm brought across in front, elbow out.
      this.turn('upperarm_r', AXIS_Y, -1.0 * w)
      this.turn('lowerarm_r', AXIS_Y, -0.4 * w)
    } else if (this.nap === 2) {
      // Sprawled: the top arm laid back along the side, the top leg
      // stretched out behind.
      this.turn('upperarm_r', AXIS_X, -1.0 * w)
      this.turn('lowerarm_r', AXIS_X, -0.4 * w)
      this.turn('upperleg_r', AXIS_Y, -0.7 * w)
      this.turn('lowerleg_r', AXIS_Y, 0.3 * w)
    } else {
      // The top hand tucked up under the cheek, knees drawn in.
      this.turn('upperarm_r', AXIS_Y, 1.0 * w)
      this.turn('upperleg_r', AXIS_Y, 0.35 * w)
      this.turn('upperleg_l', AXIS_Y, 0.25 * w)
      this.turn('head', AXIS_X, 0.12 * w)
    }
  }

  /** Hands and knees: there is no crawl in the pack, so it is posed onto
   *  the bones after the idle clip, with a diagonal gait. */
  private crawl(b: Body): void {
    // A diagonal gait: left knee with right hand, then right knee with left
    // hand. A limb lifts only as it swings forward and is planted as it
    // pushes back; the spine twists against the shoulders with each step,
    // the body rises a little twice a cycle, and the head stays steady.
    const amt = smooth(0.05, 0.8, this.shownSpeed)
    const ph = b.stride * 0.8
    const c = Math.sin(ph) * amt
    const fwdA = Math.max(0, Math.cos(ph)) * amt // left arm, right knee swinging
    const fwdB = Math.max(0, -Math.cos(ph)) * amt // right arm, left knee
    const a = 1.25
    // Drop the hips to kneeling height: one thigh plus a knee.
    const hipsY = this.boneWorld('hips').y - this.root.position.y
    const thigh = this.boneWorld('upperleg_l').distanceTo(this.boneWorld('lowerleg_l'))
    this.root.position.y -= Math.max(0, hipsY - thigh * 1.15)
    this.root.position.y += (0.5 - 0.5 * Math.cos(ph * 2)) * 0.035 * amt
    this.turn('hips', AXIS_X, a)
    this.turn('hips', AXIS_Z, c * 0.07)
    this.turn('hips', AXIS_Y, c * 0.1)
    this.turn('chest', AXIS_Y, -c * 0.16)
    this.turn('upperleg_l', AXIS_X, -a + 0.1 + c * 0.32 - fwdB * 0.18)
    this.turn('upperleg_r', AXIS_X, -a + 0.1 - c * 0.32 - fwdA * 0.18)
    this.turn('lowerleg_l', AXIS_X, 1.45 - Math.max(0, c) * 0.3 + fwdB * 0.22)
    this.turn('lowerleg_r', AXIS_X, 1.45 - Math.max(0, -c) * 0.3 + fwdA * 0.22)
    this.turn('upperarm_l', AXIS_X, -a + 0.1 - c * 0.38 - fwdA * 0.12)
    this.turn('upperarm_r', AXIS_X, -a + 0.1 + c * 0.38 - fwdB * 0.12)
    this.turn('upperarm_l', AXIS_Z, -0.5)
    this.turn('upperarm_r', AXIS_Z, 0.5)
    this.turn('lowerarm_l', AXIS_X, -fwdA * 0.45)
    this.turn('lowerarm_r', AXIS_X, -fwdB * 0.45)
    this.turn('head', AXIS_X, -a * 0.8 - (0.5 - 0.5 * Math.cos(ph * 2)) * 0.05 * amt)
    this.turn('head', AXIS_Y, c * 0.08)
  }

}

/**
 * A soft contact shadow under each person, so they stand on the floor
 * rather than hover over it: a dark, cool ellipse fading out at the edge,
 * nudged away from the sun, stretched along the body when lying down or
 * crawling, and longer in a stride. All of them are
 * one instanced draw, kept out of the ink-line pass.
 */
function shadowMesh(count: number): InstancedMesh {
  const g = new PlaneGeometry(1, 1).rotateX(-Math.PI / 2)
  const m = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { uColour: { value: color(HEX.shade).multiplyScalar(0.35) } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv * 2.0 - 1.0;
        gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColour;
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        float a = (1.0 - smoothstep(0.25, 1.0, r)) * 0.58;
        if (a < 0.003) discard;
        gl_FragColor = vec4(uColour, a);
      }`,
  })
  const mesh = new InstancedMesh(g, m, count)
  mesh.instanceMatrix.setUsage(DynamicDrawUsage)
  mesh.frustumCulled = false
  mesh.renderOrder = -1
  return mesh
}

/** Same shape as Crowd, so the game can swap one for the other. */
export class People {
  readonly group = new Object3D()
  private readonly people: Person[] = []
  private readonly shadows: InstancedMesh

  constructor(readonly capacity: number) {
    for (let i = 0; i < capacity; i++) {
      const p = new Person()
      this.people.push(p)
      this.group.add(p.root)
    }
    this.shadows = shadowMesh(capacity)
    this.group.add(this.shadows)
  }

  /** Lays each shadow under its person for this frame. */
  private placeShadows(bodies: Body[], count: number): void {
    const s = this.shadows
    for (let i = 0; i < this.capacity; i++) {
      const b = bodies[i]
      const p = this.people[i]
      if (i >= count || !b.visible || !p.seen) {
        m4.makeScale(0, 0, 0)
        s.setMatrixAt(i, m4)
        continue
      }
      const lying = b.pose === 'sleep' || b.pose === 'down'
      const stride = Math.min(1, b.speed / 5)
      let w = (0.62 + stride * 0.12) * b.height * (0.9 + b.build * 0.1)
      let l = (0.62 + stride * 0.3) * b.height
      if (lying) l = 1.7 * b.height
      if (b.pose === 'crawl') l = 1.2 * b.height
      const along = lying ? (b.pose === 'sleep' ? -1.0 : 0.35) * b.height : 0
      tmpQ.setFromAxisAngle(AXIS_Y, b.yaw)
      m4.compose(
        tmpV.set(b.x + Math.sin(b.yaw) * along + 0.06, b.y + 0.025, b.z + Math.cos(b.yaw) * along + 0.08),
        tmpQ,
        tmpS.set(w, 1, l),
      )
      s.setMatrixAt(i, m4)
    }
    s.instanceMatrix.needsUpdate = true
  }

  /** How dark it is (0 day .. 1 night): how bright the torch lenses glow. */
  setNight(dark: number): void {
    GLOW.opacity = dark
  }

  /** The torch beam of person `index` (see Person.beam). */
  beam(index: number, body: Body, out: Vector3): { yaw: number; on: number } {
    return this.people[index].beam(body, out)
  }

  paint(index: number, body: Body): void {
    this.people[index]?.dress(body, index)
  }

  private frame = 0
  private clock = 0
  /** Who each person is passing the time with (-1: nobody); refreshed
   *  every half second or so, a few people each frame. */
  private partners: number[] = []

  private partnerOf(bodies: Body[], count: number, i: number): number {
    const idle = (b: Body) => b.visible && (b.pose === 'stand' || b.pose === 'talk') && b.speed < 0.2
    if ((this.frame + i) % 30 === 0 || this.partners[i] === undefined) {
      let best = -1
      let bestD = 1.9
      const b = bodies[i]
      if (idle(b))
        for (let j = 1; j < count; j++) {
          if (j === i || !idle(bodies[j])) continue
          const dd = Math.abs(bodies[j].x - b.x) + Math.abs(bodies[j].z - b.z)
          if (dd < bestD) {
            bestD = dd
            best = j
          }
        }
      this.partners[i] = best
    }
    const j = this.partners[i]
    // Still both standing about, still together?
    if (j < 0 || j >= count) return -1
    const b = bodies[i]
    const o = bodies[j]
    return idle(b) && idle(o) && Math.abs(o.x - b.x) + Math.abs(o.z - b.z) < 2.2 ? j : -1
  }
  /** A foot landed: who, and how hard (0..1, a stroll to a sprint). */
  onStep: ((index: number, body: Body, strength: number) => void) | null = null
  /** A blow landed on them: how hard (0..1) and where their chest is. */
  onImpact: ((index: number, body: Body, strength: number, chest: Vector3) => void) | null = null
  /** They breathed out: where their mouth is, and which way they face. */
  onDig: ((index: number, body: Body) => void) | null = null
  /** They played a pool shot. */
  onShot: ((index: number, body: Body) => void) | null = null
  /** They began a punch or a kick. */
  onSwing: ((index: number, body: Body) => void) | null = null
  onBreath: ((index: number, body: Body, mouth: Vector3, yaw: number) => void) | null = null

  /** Bodies[0] is the player. Anyone far from them animates less often,
   *  catching up the time they skipped, which nobody can see from the
   *  camera but saves a phone most of the work. */
  update(bodies: Body[], delta: number): void {
    const count = Math.min(bodies.length, this.capacity)
    const focus = bodies[0]
    this.frame++
    this.clock += delta
    for (let i = 0; i < count; i++) {
      const b = bodies[i]
      const d = focus ? Math.abs(b.x - focus.x) + Math.abs(b.z - focus.z) : 0
      const every = d > 80 ? 6 : d > 40 ? 3 : 1
      const p = this.people[i]
      p.isPlayer = i === 0
      // Who they look at: near people watch the player go by; the player
      // looks at whoever is nearest ahead of them.
      p.hasTarget = false
      p.chatting = false
      // Standing about with someone close by, and the player not near:
      // they turn to each other and pass the time, taking turns to talk.
      const partner = d >= 4 && i > 0 && !b.watch ? this.partnerOf(bodies, count, i) : -1
      p.tracking = !!b.watch
      if (b.watch) {
        // A ball in play: the eyes follow it, quicker than a person.
        p.target.set(b.watch.x, b.watch.y, b.watch.z)
        p.hasTarget = true
      } else if (partner >= 0) {
        const o = bodies[partner]
        p.target.set(o.x, o.y + 1.5 * o.height, o.z)
        p.hasTarget = true
        const a = Math.min(i, partner)
        const c = Math.max(i, partner)
        const beat = (this.clock + ((a * 7.31 + c * 3.17) % 5)) / (2.4 + ((a + c) % 3) * 0.7)
        // Turns, with a pause now and then when neither speaks.
        const turn = Math.floor(beat)
        const quiet = (turn * 13 + a) % 5 === 0
        p.chatting = !quiet && (turn % 2 === 0) === (i === a) && !b.talking
      } else if (focus && d < 7 && b.visible) {
        if (i > 0) {
          if (focus.visible && d > 0.2) {
            p.target.set(focus.x, focus.y + 1.5 * focus.height, focus.z)
            p.hasTarget = true
          }
        } else {
          let best = 3.5
          for (let j = 1; j < count; j++) {
            const o = bodies[j]
            if (!o.visible) continue
            const dd = Math.hypot(o.x - b.x, o.z - b.z)
            const ahead = Math.cos(Math.atan2(o.x - b.x, o.z - b.z) - b.yaw)
            if (dd < best && ahead > 0.2) {
              best = dd
              p.target.set(o.x, o.y + 1.5 * o.height, o.z)
              p.hasTarget = true
            }
          }
        }
      }
      p.update(b, delta, every === 1 || (this.frame + i) % every === 0)
      if (p.footfall > 0) {
        if (p.seen && this.onStep) this.onStep(i, b, p.footfall)
        p.footfall = 0
      }
      if (p.impact > 0) {
        if (p.seen && b.visible && this.onImpact) this.onImpact(i, b, p.impact, p.chestAt(tmpV))
        p.impact = 0
      }
      if (p.shot) {
        if (b.visible && this.onShot) this.onShot(i, b)
        p.shot = false
      }
      if (p.swung) {
        if (b.visible && this.onSwing) this.onSwing(i, b)
        p.swung = false
      }
      if (p.stab) {
        if (p.seen && b.visible && this.onDig) this.onDig(i, b)
        p.stab = false
      }
      if (p.exhale) {
        if (p.seen && b.visible && this.onBreath) this.onBreath(i, b, p.mouthAt(tmpV), p.faceYaw)
        p.exhale = false
      }
    }
    for (let i = count; i < this.capacity; i++) this.people[i].root.visible = false
  }

  private readonly frustum = new Frustum()
  private readonly sphere = new Sphere()

  /**
   * After the camera is placed for the frame: hides everyone it cannot see.
   * On a phone in portrait that is most of the prison, and it is the
   * biggest saving there is (see scripts/perf/phone.cjs).
   */
  cull(bodies: Body[], camera: Camera): void {
    camera.updateMatrixWorld()
    this.frustum.setFromProjectionMatrix(m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
    const count = Math.min(bodies.length, this.capacity)
    for (let i = 0; i < count; i++) {
      const b = bodies[i]
      // Round the whole person, lying down or arms out, with a little to spare.
      this.sphere.center.set(b.x, b.y + 0.9, b.z)
      this.sphere.radius = 1.8 * b.height
      this.people[i].setSeen(b, this.frustum.intersectsSphere(this.sphere), this.group)
    }
    this.placeShadows(bodies, count)
  }
}
