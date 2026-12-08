import { Color, DataTexture, LinearFilter, RedFormat, ShaderMaterial, Vector2, Vector3, Vector4 } from 'three'
import { HEX, color } from './palette'
import { diffuseRamp } from './ramp'
import { TOON_FRAGMENT, TOON_VERTEX } from '../shaders/toon'

export interface ToonOptions {
  albedo: Color
  shadeTint?: Color
  rimColour?: Color
  rimStrength?: number
  rimPower?: number
  specStrength?: number
  /** Enables the per-vertex `tint` attribute. Only for geometry that has it. */
  vertexTint?: boolean
  /** Multiplies albedo by the InstancedMesh's per-instance colour. */
  instanceTint?: boolean
  /** 0..1, how much of the albedo shows through the night tint untouched. */
  emissive?: number
}

/** Every toon material shares the sun and the world tint, so the light can
 *  never disagree between two surfaces. */
const sharedSunDirection = new Vector3(0, 1, 0)
const sharedWorldTint = new Color(1, 1, 1)

export function setToonSunDirection(direction: Vector3): void {
  sharedSunDirection.copy(direction)
}

/** Snow lying (x) and wet ground (y) on open ground, shared by every surface. */
const sharedWeather = new Vector2(0, 0)
const openMask = { value: new DataTexture(new Uint8Array([255]), 1, 1, RedFormat) }
openMask.value.needsUpdate = true
const mapSize = new Vector2(1, 1)

/** Up to eight officers' torches (x, z, yaw, on) and how dark it is. */
export const torches = Array.from({ length: 8 }, () => new Vector4())
export const night = { value: 0 }

/** Points the torches: `list` is up to eight beams; the rest go off. */
export function setTorches(list: { x: number; z: number; yaw: number; on?: number }[], darkness: number): void {
  for (let i = 0; i < 8; i++) {
    const t = list[i]
    if (t) torches[i].set(t.x, t.z, t.yaw, t.on ?? 1)
    else torches[i].w = 0
  }
  night.value = darkness
}

/** How much snow is lying and how wet the ground is, each 0..1. */
export function setGroundWeather(snow: number, wet: number): void {
  sharedWeather.set(snow, wet)
}

/** Which tiles are under the open sky (one byte each, 255 open), and the
 *  map's size in world units, so weather lands only there. */
export function setOpenGround(open: Uint8Array, w: number, h: number, worldW: number, worldH: number): void {
  const t = new DataTexture(open, w, h, RedFormat)
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.needsUpdate = true
  openMask.value.dispose()
  openMask.value = t
  mapSize.set(worldW, worldH)
}

/** Day, night and the vents all write through this one colour. */
export function setWorldTint(tint: Color): void {
  sharedWorldTint.copy(tint)
}

export function createToonMaterial(options: ToonOptions): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: TOON_VERTEX,
    fragmentShader: TOON_FRAGMENT,
    defines: {
      ...(options.vertexTint ? { USE_VERTEX_TINT: '' } : {}),
      ...(options.instanceTint ? { USE_INSTANCE_TINT: '' } : {}),
    },
    uniforms: {
      uAlbedo: { value: options.albedo },
      uShadeTint: { value: options.shadeTint ?? color(HEX.shade) },
      uRimColour: { value: options.rimColour ?? new Color(1, 1, 1) },
      uSunDirection: { value: sharedSunDirection },
      uWorldTint: { value: sharedWorldTint },
      uRimStrength: { value: options.rimStrength ?? 0.25 },
      uRimPower: { value: options.rimPower ?? 3.0 },
      uSpecStrength: { value: options.specStrength ?? 0.1 },
      uEmissive: { value: options.emissive ?? 0 },
      uRamp: { value: diffuseRamp },
      uWeather: { value: sharedWeather },
      uTorch: { value: torches },
      uNight: night,
      uOpen: openMask,
      uMapSize: { value: mapSize },
    },
  })
}

/** A plain toon surface in one palette colour. Cached per colour and role. */
const simpleCache = new Map<string, ShaderMaterial>()

export function toon(hex: number, opts: { shade?: number; tinted?: boolean; instanced?: boolean; emissive?: number } = {}): ShaderMaterial {
  const key = `${hex}:${opts.shade ?? ''}:${opts.tinted ? 1 : 0}:${opts.instanced ? 1 : 0}:${opts.emissive ?? 0}`
  let material = simpleCache.get(key)
  if (!material) {
    material = createToonMaterial({
      albedo: color(hex),
      shadeTint: color(opts.shade ?? HEX.shade),
      rimColour: color(HEX.paper),
      rimStrength: 0.18,
      vertexTint: opts.tinted,
      instanceTint: opts.instanced,
      emissive: opts.emissive,
    })
    simpleCache.set(key, material)
  }
  return material
}
