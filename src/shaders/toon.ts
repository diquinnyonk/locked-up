import { BANDING, FRESNEL, NOISE, TORCH } from './chunks'

/**
 * The Windward toon shader, carried over nearly verbatim, with one addition:
 * a shared world tint. The prison runs a day and a night, and in the vents
 * everything outside the duct is pushed down into the dark. Both are one
 * uniform multiplied in at the end, so every lit surface changes together
 * and the palette never drifts per object.
 */
export const TOON_VERTEX = /* glsl */ `
varying vec3 vWorldNormal;
varying vec3 vWorldPos;

#ifdef USE_VERTEX_TINT
attribute vec3 tint;
varying vec3 vTint;
#endif

#ifdef USE_INSTANCE_TINT
varying vec3 vInstanceTint;
#endif

void main() {
  #ifdef USE_INSTANCE_TINT
  #ifdef USE_INSTANCING_COLOR
  vInstanceTint = instanceColor;
  #else
  vInstanceTint = vec3(1.0);
  #endif
  #endif

  #ifdef USE_INSTANCING
  vec4 localPosition = instanceMatrix * vec4(position, 1.0);
  vec3 localNormal = mat3(instanceMatrix) * normal;
  #else
  vec4 localPosition = vec4(position, 1.0);
  vec3 localNormal = normal;
  #endif

  vec4 worldPosition = modelMatrix * localPosition;
  vWorldPos = worldPosition.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * localNormal);

  #ifdef USE_VERTEX_TINT
  vTint = tint;
  #endif

  gl_Position = projectionMatrix * viewMatrix * worldPosition;
}
`

export const TOON_FRAGMENT = /* glsl */ `
${BANDING}
${FRESNEL}
${NOISE}
${TORCH}

uniform vec3 uAlbedo;
uniform vec3 uShadeTint;
uniform vec3 uRimColour;
uniform vec3 uSunDirection;
uniform vec3 uWorldTint;
uniform float uRimStrength;
uniform float uRimPower;
uniform float uSpecStrength;
uniform float uEmissive;
// Weather on open ground: x is how much snow is lying (0..1), y how wet it
// is after rain. uOpen says, per map tile, whether it is under the sky.
uniform vec2 uWeather;
uniform sampler2D uOpen;
uniform vec2 uMapSize;

varying vec3 vWorldNormal;
varying vec3 vWorldPos;

#ifdef USE_VERTEX_TINT
varying vec3 vTint;
#endif

#ifdef USE_INSTANCE_TINT
varying vec3 vInstanceTint;
#endif

void main() {
  vec3 normal = normalize(vWorldNormal);
  vec3 viewDir = normalize(cameraPosition - vWorldPos);

  vec3 albedo = uAlbedo;
  #ifdef USE_VERTEX_TINT
  albedo *= vTint;
  #endif
  #ifdef USE_INSTANCE_TINT
  albedo *= vInstanceTint;
  #endif

  float wetSpec = 0.0;
  if (uWeather.x + uWeather.y > 0.001 && uEmissive < 0.5) {
    float open = smoothstep(0.55, 0.95, texture2D(uOpen, vWorldPos.xz / uMapSize).r);
    // Ground, kerbs and benches; not the tops of officers' caps.
    float up = smoothstep(0.55, 0.9, normal.y) * (1.0 - smoothstep(1.1, 1.3, vWorldPos.y));
    // Snow settles first in patches, then everywhere; thinner where it
    // drifts, so the cover is never one flat sheet.
    float drift = fbm(vWorldPos.xz * 0.35) * 0.75 + valueNoise(vWorldPos.xz * 2.7) * 0.25;
    float snow = open * up * smoothstep(drift - 0.05, drift + 0.05, uWeather.x * 1.05 - 0.12);
    // A little of the ground shows through where it lies thin.
    albedo = mix(albedo, vec3(0.82, 0.85, 0.9) * (0.93 + 0.1 * drift), snow * (0.86 + 0.14 * smoothstep(0.3, 0.7, drift)));
    // Rain darkens the ground and gives it a sheen; puddles where it dips.
    float wet = open * up * uWeather.y * (1.0 - snow);
    float puddle = smoothstep(0.58, 0.66, fbm(vWorldPos.xz * 0.22 + 7.0));
    albedo *= 1.0 - wet * (0.22 + 0.18 * puddle);
    wetSpec = wet * (0.25 + 0.55 * puddle);
  }

  float light = bandedDiffuse(normal, uSunDirection);

  // Shadow side tinted toward the cool shade colour rather than to black.
  vec3 colour = albedo * mix(uShadeTint, vec3(1.0), light);

  vec3 halfVector = normalize(uSunDirection + viewDir);
  float spec = pow(max(dot(normal, halfVector), 0.0), 32.0);
  colour += uRimColour * crispStep(0.55, spec) * uSpecStrength;
  // Wet ground catches the sky, brightest looking along it.
  colour += uRimColour * wetSpec * (0.12 + 0.6 * pow(1.0 - max(dot(normal, viewDir), 0.0), 3.0));

  float rim = fresnel(normal, viewDir, uRimPower);
  colour += uRimColour * rim * uRimStrength;

  // Lights out dims the world; emissive things (torches, windows, fire)
  // keep their own value through it.
  colour = mix(colour * uWorldTint, albedo, uEmissive);
  colour += albedo * torchLight(vWorldPos, normal) * (1.0 - uEmissive);

  gl_FragColor = vec4(colour, 1.0);
}
`
