'use client'

import { useMemo, useRef } from 'react'
import { useFrame, useLoader, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { env, TERRAIN } from './env'
import { getCloudFieldTexture } from './noiseTexture'
import { RANGES } from './Terrain'
import { getHeights, taper } from './terrainData'
import { cloudOccluders } from './sites'

// A sea of clouds filling the valleys below the summits, with real depth.
//
// The cloud top is a field of billows (heights from a noise texture made for
// it, drifting downwind and slowly changing shape) between BASE and CEIL. One big
// plane is drawn at the ceiling; for every pixel on it the view ray is walked
// down through that slab until it meets the cloud top, the way relief mapping
// works. So billows stand in front of one another, hide the feet of the
// mountains behind them with a rounded edge rather than a ruled line, and move
// against each other as the camera does. Where the ray meets rock first (the
// mountain's heights are in two textures: the mountain itself, and a coarser
// map of the whole range) there is no cloud; where the cloud is thin over
// rock it is see-through; and a ray that only skims a billow's top picks up a
// little of it, which is what makes the edges soft.
//
// The surface is then lit as cloud, not as a solid: the sun wraps round it,
// billows throw long soft shadows across their neighbours (a few steps toward
// the sun over the same field), the troughs sit in the sky's shade, and the
// thin edges glow when you look toward the sun.

export const CLOUD = { BASE: 142, CEIL: 200 }

const { N, SIZE, MIN_H, MAX_H, V_SCALE, CURVE } = TERRAIN
const WIDE = { size: 768, span: 10240, top: 640 } // the whole range, coarsely: texels, metres across, the height 255 stands for

const vertexShader = /* glsl */ `
  varying vec3 vWPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`

const fragmentShader = /* glsl */ `
  uniform sampler2D uField;
  uniform sampler2D uHeight;
  uniform sampler2D uWide;
  uniform float uPeak;
  uniform float uWideSpan;
  uniform float uWideTop;
  uniform float uTime;
  uniform float uOpacity;
  uniform vec3 uSunDir;
  uniform vec3 uLight;
  uniform vec3 uShade;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  varying vec3 vWPos;

  // sampled inside loops, where the GPU cannot choose a mip level by itself
  #if CLOUD_LOD == 1
    #define TEX(s, uv, lod) textureLod(s, uv, lod)
  #else
    #define TEX(s, uv, lod) texture2D(s, uv)
  #endif

  const float BASE = ${CLOUD.BASE.toFixed(1)};
  const float CEIL = ${CLOUD.CEIL.toFixed(1)};
  const mat2 R1 = mat2(0.8, -0.6, 0.6, 0.8);
  const mat2 R2 = mat2(0.28, -0.96, 0.96, 0.28);

  // the height of the rock under a point: the mountain itself, finely; the ranges around it, coarsely
  float rock(vec2 xz) {
    vec2 uv = xz / 1000.0 + 0.5;
    if (uv.x > 0.004 && uv.x < 0.996 && uv.y > 0.004 && uv.y < 0.996) return TEX(uHeight, uv, 0.0).r * uPeak;
    return TEX(uWide, xz / uWideSpan + 0.5, 0.0).r * uWideTop;
  }

  // a mip level for noise of frequency f seen from t away: far off, the fine billows average out
  float lodAt(float f, float t) {
    return clamp(log2(max(t * f * 0.84, 1.0)), 0.0, 8.0);
  }

  // The cloud top, 0..1, over a point: broad swells, billows on them (rounded
  // tops, creased valleys), smaller billows on those. They drift downwind, the
  // small ones faster, so the sea slowly changes shape as it goes.
  // soft: how many mip levels to blur the billows by (the walk down uses the
  // smooth shape; the lighting, all of it).
  float billows(vec2 xz, float t, float soft) {
    vec2 w = vec2(0.0, uTime * 2.4);
    vec2 q = xz + w;
    float big = TEX(uField, q * 0.00017 + 0.13, 0.0).g;
    float b1 = TEX(uField, (R1 * q) * 0.00095 + 0.31, lodAt(0.00095, t) + soft).r;
    float b2 = TEX(uField, (R2 * (xz + w * 1.7)) * 0.0026 + 0.57, lodAt(0.0026, t) + soft).r;
    // (the mix rarely leaves 0.17..0.76: stretched here to 0..1)
    return clamp((big * 0.26 + b1 * 0.44 + b2 * 0.3 - 0.17) / 0.59, 0.0, 1.0);
  }

  // its height in the world. The rock pushes it down a little where it comes
  // up through the cloud (th: the rock's height there); far away it eases up
  // to the ceiling, so the walk down to it stays short where no one can tell.
  float cloudTop(vec2 xz, float t, float th, float soft) {
    // domes with creases between them: as the noise has them, rounded off a little more
    float m = billows(xz, t, soft);
    float y = BASE + (CEIL - BASE) * mix(m, m * m * (3.0 - 2.0 * m), 0.5);
    y -= 15.0 * smoothstep(y - 60.0, y + 4.0, th);
    return mix(y, CEIL - 5.0, smoothstep(2600.0, 6500.0, t));
  }

  void main() {
    #if CLOUD_DEBUG == 9
      discard;
    #endif
    vec3 ro = cameraPosition;
    vec3 rd = normalize(vWPos - ro);
    float t = distance(vWPos, ro);
    float sy = max(-rd.y, 0.0);
    float sxz = length(rd.xz);

    // ---- walk down to the cloud top
    float halo = 0.0;   // how nearly the ray brushed a billow on the way
    float hit = 0.0;    // went into the cloud
    float ground = 0.0; // reached rock first
    float tAbove = t;   // the last look from above the cloud
    float dyPrev = 1e4;
    float th = 0.0;
    vec3 p = vWPos;
    for (int i = 0; i < CLOUD_STEPS; i++) {
      p = ro + rd * t;
      th = rock(p.xz);
      if (p.y < th - 0.5) { ground = 1.0; break; }
      float dy = p.y - cloudTop(p.xz, t, th, 2.5);
      if (dy < 0.0) { hit = 1.0; break; }
      // a billow the ray came close to and then left behind (the clearance is
      // growing again) leaves a wisp on it. Not the one it is about to enter:
      // how near the last look fell to that is chance, and would show as stripes.
      if (dy > dyPrev) halo = max(halo, 1.0 - dyPrev / (2.5 + t * 0.01));
      dyPrev = dy;
      tAbove = t;
      // as far as the ray can go without passing through a billow, or a ridge
      // (and always a little: right at the surface that step would be nothing)
      float toCloud = dy / (sy + 0.85 * sxz);
      float toRock = max(p.y - th, 3.0) / (sy + 2.4 * sxz);
      t += max(min(toCloud, toRock) * (1.0 + float(i) * 0.04), 0.35 + t * 0.0025);
    }
    if (hit > 0.5) {
      // Home in on the surface, between the last look above it and the first
      // below. (Taking the walk's last step as the answer draws contour lines
      // across the cloud: one for each count of steps.)
      float tBelow = t;
      for (int i = 0; i < CLOUD_REFINE; i++) {
        t = 0.5 * (tAbove + tBelow);
        p = ro + rd * t;
        if (p.y < cloudTop(p.xz, t, th, 2.5)) tBelow = t;
        else tAbove = t;
      }
      t = 0.5 * (tAbove + tBelow);
      p = ro + rd * t;
      th = rock(p.xz);
    } else if (ground < 0.5) {
      // out of steps, still above the cloud: the cloud under here is as near as the walk got
      p = ro + rd * t;
      th = rock(p.xz);
      hit = step(th, p.y);
    }

    // ---- the surface, in full detail, and its slope
    float e = 10.0 + t * 0.006;
    float ripple = 0.00620;
    float fine = lodAt(ripple, t);
    vec2 wq = p.xz + vec2(0.0, uTime * 4.6);
    // a last, small octave of puffs, only in the shading (they fade with distance)
    // (All of it a little blurred: cloud has no hard creases; with them it reads as snow.)
    float puff = 4.5 / (1.0 + t * 0.0012);
    float d0 = TEX(uField, wq * ripple, fine + 0.5).r;
    float h0 = cloudTop(p.xz, t, th, 0.8) + (d0 - 0.4) * puff;
    float hx = cloudTop(p.xz + vec2(e, 0.0), t, th, 0.8) + (TEX(uField, (wq + vec2(e, 0.0)) * ripple, fine + 0.5).r - 0.4) * puff;
    float hz = cloudTop(p.xz + vec2(0.0, e), t, th, 0.8) + (TEX(uField, (wq + vec2(0.0, e)) * ripple, fine + 0.5).r - 0.4) * puff;
    vec3 n = normalize(vec3(-(hx - h0), e, -(hz - h0)));
    float hn = clamp((h0 - BASE) / (CEIL - BASE), 0.0, 1.0);

    // ---- light
    vec3 L = normalize(uSunDir);
    // The shadows other billows throw: a few looks toward the sun over the
    // same field. What stands above the sun's ray adds up (no hard test: a few
    // samples with hard edges draw contour lines), so the shadows are soft.
    float occ = 0.0;
    vec2 Lh = L.xz / max(length(L.xz), 1e-3);
    float rise = L.y / max(length(L.xz), 1e-3);
    float d = 14.0;
    for (int i = 0; i < CLOUD_SHADOW_STEPS; i++) {
      vec2 q = p.xz + Lh * d;
      float above = cloudTop(q, t, th, 2.0) - (h0 + 1.0 + rise * d);
      occ += max(above, 0.0) / (6.0 + d * 0.3);
      d *= 2.2;
    }
    float shadow = exp(-occ * 1.8);
    float ndl = dot(n, L);
    // light gets round a cloud: it wraps well past the terminator
    float wrap = clamp((ndl + 0.7) / 1.7, 0.0, 1.0);
    // How deep in the sea a place is says how much sun and sky reach it: the
    // tops stand in the open, the creases between billows are walled in.
    // (hollow: below the smoothed surface around it, so in a crease.)
    float hollow = clamp((cloudTop(p.xz, t, th, 3.5) - h0) / 14.0, -1.0, 1.0);
    float open = clamp(smoothstep(0.08, 0.92, hn) - hollow * 0.5, 0.0, 1.0);
    float direct = wrap * mix(0.2, 1.0, shadow) * mix(0.3, 1.0, open);
    vec3 col = mix(uShade * mix(0.6, 0.97, open), uLight * 1.04, direct);
    // tops in full sun bloom a little
    col += uLight * 0.08 * smoothstep(0.7, 1.0, hn) * shadow * wrap;
    // looking toward the sun, thin edges and rims light up from behind
    float toSun = max(dot(rd, L), 0.0);
    float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.5);
    col += uLight * rim * (0.1 + 0.9 * pow(toSun, 3.0)) * 0.42 * mix(0.35, 1.0, shadow);

    // thin over rock, it is see-through
    float body = 1.0 - exp(-max(h0 - th, 0.0) / 4.0);
    float aSurf = hit * body;

    // the wisps a grazing ray passed through on the way
    float aHalo = smoothstep(0.0, 1.0, halo) * 0.55;
    vec3 haloCol = mix(uShade, uLight, 0.72) * (1.0 + 0.5 * pow(toSun, 4.0));
    float alpha = aHalo + (1.0 - aHalo) * aSurf;
    col = (haloCol * aHalo + col * aSurf * (1.0 - aHalo)) / max(alpha, 1e-4);

    float fogF = 1.0 - exp(-uFogDensity * uFogDensity * t * t);
    col = mix(col, uFogColor, clamp(fogF * 0.85, 0.0, 1.0));

    // right at the lens it thins out (the camera can come down into it)
    alpha *= uOpacity * smoothstep(3.0, 26.0, t);
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(col, alpha);
    #if CLOUD_DEBUG == 1
      gl_FragColor = vec4(vec3(alpha), 1.0);
    #elif CLOUD_DEBUG == 2
      gl_FragColor = vec4(vec3(hn), 1.0);
    #elif CLOUD_DEBUG == 3
      gl_FragColor = vec4(shadow, direct, open, 1.0);
    #elif CLOUD_DEBUG == 4
      gl_FragColor = vec4(n * 0.5 + 0.5, 1.0);
    #elif CLOUD_DEBUG == 5
      gl_FragColor = vec4(hit, ground, halo, 1.0);
    #endif
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

function debugView() {
  if (typeof window === 'undefined') return 0
  const q = new URLSearchParams(window.location.search)
  return q.has('debug') ? Number(q.get('cloud')) || 0 : 0
}

// the mountain's heights in metres, once
function worldHeights(heights) {
  const out = new Float32Array(N * N)
  const K = (MAX_H - MIN_H) * V_SCALE
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) out[j * N + i] = Math.pow(heights[j * N + i] / 65535, CURVE) * K * taper(i, j)
  return out
}

function byteTexture(data, size) {
  const tex = new THREE.DataTexture(data, size, size, THREE.RedFormat, THREE.UnsignedByteType)
  tex.unpackAlignment = 1
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearFilter
  tex.needsUpdate = true
  return tex
}

// The mountain, normalised to its summit (8 bits: linear filtering of float
// textures is not universal on phones).
function bakeNear(H) {
  const data = new Uint8Array(N * N)
  for (let k = 0; k < data.length; k++) data[k] = Math.round((H[k] / TERRAIN.PEAK_Y) * 255)
  return data
}

// Everything that stands in the cloud besides rock (a monastery's walls): the
// cloud must not be drawn through it. Each is a box on the ground, raised to
// its roof in the mountain's own height map.
function stamp(base, solids) {
  const data = base.slice()
  const cell = SIZE / (N - 1)
  for (const s of solids) {
    const c = Math.cos(s.ry)
    const sn = Math.sin(s.ry)
    const r = Math.hypot(s.w, s.d) / 2 + cell
    const i0 = Math.max(0, Math.floor((s.x - r + SIZE / 2) / cell))
    const i1 = Math.min(N - 1, Math.ceil((s.x + r + SIZE / 2) / cell))
    const j0 = Math.max(0, Math.floor((s.z - r + SIZE / 2) / cell))
    const j1 = Math.min(N - 1, Math.ceil((s.z + r + SIZE / 2) / cell))
    const v = Math.min(255, Math.round((s.top / TERRAIN.PEAK_Y) * 255))
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const dx = i * cell - SIZE / 2 - s.x
        const dz = j * cell - SIZE / 2 - s.z
        // into the box's own frame (it is turned by ry about the vertical)
        const lx = dx * c - dz * sn
        const lz = dx * sn + dz * c
        if (Math.abs(lx) <= s.w / 2 + cell * 0.5 && Math.abs(lz) <= s.d / 2 + cell * 0.5 && data[j * N + i] < v) data[j * N + i] = v
      }
    }
  }
  return data
}

// The ranges all round (each a turned, scaled copy of the mountain), drawn
// into one coarse map so the cloud parts around them too.
function bakeWide(H) {
  const { size, span, top } = WIDE
  const data = new Uint8Array(size * size)
  const cell = span / size
  const tile = SIZE / (N - 1)
  const sample = (x, z) => {
    const fi = Math.min(N - 1.001, Math.max(0, (x + SIZE / 2) / tile))
    const fj = Math.min(N - 1.001, Math.max(0, (z + SIZE / 2) / tile))
    const i = Math.floor(fi)
    const j = Math.floor(fj)
    const a = fi - i
    const b = fj - j
    const k = j * N + i
    return (H[k] * (1 - a) + H[k + 1] * a) * (1 - b) + (H[k + N] * (1 - a) + H[k + N + 1] * a) * b
  }
  for (const r of [{ p: [0, 0, 0], s: [1, 1, 1], r: 0 }, ...RANGES]) {
    const [px, py, pz] = r.p
    const [sx, sy, sz] = r.s
    const c = Math.cos((r.r * Math.PI) / 2)
    const sn = Math.sin((r.r * Math.PI) / 2)
    const half = (SIZE / 2) * Math.max(sx, sz)
    const i0 = Math.max(0, Math.floor((px - half + span / 2) / cell))
    const i1 = Math.min(size - 1, Math.ceil((px + half + span / 2) / cell))
    const j0 = Math.max(0, Math.floor((pz - half + span / 2) / cell))
    const j1 = Math.min(size - 1, Math.ceil((pz + half + span / 2) / cell))
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const dx = (i + 0.5) * cell - span / 2 - px
        const dz = (j + 0.5) * cell - span / 2 - pz
        const lx = (dx * c - dz * sn) / sx
        const lz = (dx * sn + dz * c) / sz
        if (Math.abs(lx) > SIZE / 2 || Math.abs(lz) > SIZE / 2) continue
        const v = Math.min(255, Math.max(0, Math.round(((py + sample(lx, lz) * sy) / top) * 255)))
        if (v > data[j * size + i]) data[j * size + i] = v
      }
    }
  }
  return data
}

export default function CloudSea() {
  const buffer = useLoader(THREE.FileLoader, '/terrain/height.bin', (l) => l.setResponseType('arraybuffer'))
  const { gl } = useThree()
  const mesh = useRef()
  const stamped = useRef(-1)

  const { material, near, nearTex } = useMemo(() => {
    const H = worldHeights(getHeights(buffer))
    const near = bakeNear(H)
    const nearTex = byteTexture(near.slice(), N)
    // phones walk the ray in fewer, longer steps
    const small = typeof window !== 'undefined' && window.matchMedia('(max-width: 767px), (pointer: coarse)').matches
    const material = new THREE.ShaderMaterial({
      defines: {
        CLOUD_STEPS: small ? 16 : 26,
        CLOUD_REFINE: small ? 3 : 5,
        CLOUD_SHADOW_STEPS: small ? 3 : 4,
        CLOUD_LOD: gl.capabilities.isWebGL2 ? 1 : 0,
        // (?debug&cloud=N draws one of the shader's working values instead: see the end of the shader)
        CLOUD_DEBUG: debugView(),
      },
      uniforms: {
        uField: { value: getCloudFieldTexture(gl.capabilities.isWebGL2) },
        uHeight: { value: nearTex },
        uWide: { value: byteTexture(bakeWide(H), WIDE.size) },
        uPeak: { value: TERRAIN.PEAK_Y },
        uWideSpan: { value: WIDE.span },
        uWideTop: { value: WIDE.top },
        uTime: { value: 0 },
        uOpacity: { value: 1 },
        uSunDir: { value: new THREE.Vector3() },
        uLight: { value: new THREE.Color() },
        uShade: { value: new THREE.Color() },
        uFogColor: { value: new THREE.Color() },
        uFogDensity: { value: 0.0005 },
      },
      vertexShader,
      fragmentShader,
      transparent: true,
      depthWrite: false,
    })
    return { material, near, nearTex }
  }, [buffer, gl])

  const plane = useMemo(() => new THREE.PlaneGeometry(14000, 14000, 1, 1).rotateX(-Math.PI / 2), [])

  useFrame(({ camera }) => {
    const m = mesh.current
    if (!m) return
    m.visible = env.act === 'mountain'
    // walls that have gone up since (the monasteries build after the cloud)
    if (stamped.current !== cloudOccluders.version) {
      stamped.current = cloudOccluders.version
      nearTex.image.data.set(stamp(near, cloudOccluders.list))
      nearTex.needsUpdate = true
    }
    // The plane is the slab's lid; a camera that comes down into the slab
    // brings the lid down with it, and sees the cloud below itself.
    m.position.y = Math.min(CLOUD.CEIL, camera.position.y - 2.5)
    const u = material.uniforms
    u.uTime.value = env.time
    u.uSunDir.value.copy(env.sunDir)
    u.uLight.value.copy(env.cloudLight)
    u.uShade.value.copy(env.cloudShade)
    u.uFogColor.value.copy(env.fogColor)
    u.uFogDensity.value = env.fogDensity
    u.uOpacity.value = env.cloudOpacity
  })

  return <mesh ref={mesh} geometry={plane} material={material} position={[0, CLOUD.CEIL, 0]} renderOrder={3} userData={{ act: 'mountain' }} />
}
