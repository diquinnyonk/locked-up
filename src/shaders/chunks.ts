/**
 * Shared GLSL. These are concatenated into shader sources as template strings -
 * no loader plugin, so `npm install && npm run dev` has nothing to configure.
 */

/** Cheap hash/value noise. Used for floor grime and yard grass, never for surface detail. */
export const NOISE = /* glsl */ `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += valueNoise(p) * amp;
    p *= 2.03;
    p += 17.1;
    amp *= 0.5;
  }
  return sum;
}
`

/** Quantised diffuse via the shared ramp lookup. */
export const BANDING = /* glsl */ `
uniform sampler2D uRamp;

float bandedDiffuse(vec3 normal, vec3 sunDir) {
  float ndl = dot(normalize(normal), sunDir) * 0.5 + 0.5;
  return texture2D(uRamp, vec2(clamp(ndl, 0.0, 1.0), 0.5)).r;
}

/** Hard-edged step with a single pixel of anti-aliasing, so bands stay crisp
    without shimmering into moire at grazing angles. */
float crispStep(float edge, float x) {
  float w = fwidth(x) * 0.8;
  return smoothstep(edge - w, edge + w, x);
}
`

/** Fresnel rim, used to separate silhouettes from the water at any angle. */
export const FRESNEL = /* glsl */ `
float fresnel(vec3 normal, vec3 viewDir, float power) {
  return pow(1.0 - clamp(dot(normalize(normal), normalize(viewDir)), 0.0, 1.0), power);
}
`

/**
 * Officers' torches after dark: up to eight beams, each (x, z, yaw, on) on
 * the floor plan (on: 0..1, fading with the arm), lighting what is in front of them, brightest near the
 * bulb and in the middle of the beam. Added after the night tint, so a
 * beam reads warm in the dark. uNight scales them all (0 by day).
 */
export const TORCH = /* glsl */ `
uniform vec4 uTorch[8];
uniform float uNight;
vec3 torchLight(vec3 worldPos, vec3 normal) {
  if (uNight < 0.01) return vec3(0.0);
  float sum = 0.0;
  for (int i = 0; i < 8; i++) {
    vec4 t = uTorch[i];
    if (t.w < 0.01) continue;
    vec2 d = worldPos.xz - t.xy;
    // Out of reach: skip the rest (most of the screen, for most beams).
    if (dot(d, d) > 100.0) continue;
    float dist = length(d) + 0.0001;
    vec2 dir = vec2(sin(t.z), cos(t.z));
    float along = dot(d / dist, dir);
    float cone = smoothstep(0.8, 0.94, along) * (0.65 + 0.35 * smoothstep(0.94, 0.99, along));
    float fall = (1.0 - smoothstep(1.5, 10.0, dist)) * smoothstep(0.3, 1.2, dist);
    // Floors take it full; walls facing the bulb too; nothing above head height.
    vec3 toBulb = normalize(vec3(t.x - worldPos.x, 1.4 - worldPos.y, t.y - worldPos.z));
    float facing = max(dot(normal, toBulb), 0.0);
    sum += t.w * cone * fall * (0.35 + 0.65 * facing) * (1.0 - smoothstep(2.0, 3.2, worldPos.y));
  }
  return vec3(1.0, 0.88, 0.62) * min(sum, 1.4) * uNight;
}
`
