import React, { useEffect, useRef } from 'react'
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion'

type Grain = {
  x: number
  y: number
  z: number
  w: number
}

export type NovaWorkingOrbPhase = 'orb' | 'N' | 'O' | 'V' | 'A' | 'star'

const NOVA_WORKING_ORB_PARTICLE_COUNT = 360

const ORB_HOLD_SEC = 6.5
const MORPH_ORB_TO_N_SEC = 0.64
const LETTER_HOLD_SEC = 0.68
const MORPH_LETTER_SEC = 0.40
const MORPH_A_TO_STAR_SEC = 0.50
const STAR_SPIN_SEC = 1.65
const MORPH_STAR_TO_ORB_SEC = 0.72

const NOVA_SEQUENCE_SEC = MORPH_ORB_TO_N_SEC + LETTER_HOLD_SEC * 4 + MORPH_LETTER_SEC * 3
const STAR_SEQUENCE_SEC = MORPH_A_TO_STAR_SEC + STAR_SPIN_SEC + MORPH_STAR_TO_ORB_SEC

export const NOVA_WORKING_ORB_CYCLE_SEC = ORB_HOLD_SEC + NOVA_SEQUENCE_SEC + STAR_SEQUENCE_SEC

const ROLL_OMEGA = Math.PI * 0.48
const CAM_Z = 3.35

type Pose = {
  rx: number
  ry: number
  rz: number
}

type FrameBuffer = {
  xs: Float32Array
  ys: Float32Array
  zs: Float32Array
  ws: Float32Array
  rx: number
  ry: number
  rz: number
  ty: number
  scaleMul: number
  starSparkle: number
  isFlatLetter: boolean
}

type ProjectedGrain = {
  sx: number
  sy: number
  z: number
  r: number
  a: number
}

type GeometryCache = {
  sphere: Grain[]
  letters: Record<'N' | 'O' | 'V' | 'A', Grain[]>
  star: Grain[]
  maps: {
    endToN: Int32Array
    nToO: Int32Array
    oToV: Int32Array
    vToA: Int32Array
    aToStar: Int32Array
    starToStart: Int32Array
  }
}

let cachedGeometry: GeometryCache | null = null

function easeInOutCubic(x: number): number {
  const t = Math.max(0, Math.min(1, x))
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function easeOutCubic(x: number): number {
  const t = Math.max(0, Math.min(1, x))
  return 1 - Math.pow(1 - t, 3)
}

function easeInOutSine(x: number): number {
  const t = Math.max(0, Math.min(1, x))
  return 0.5 - 0.5 * Math.cos(Math.PI * t)
}

function easeOutBack(x: number): number {
  const t = Math.max(0, Math.min(1, x))
  const c1 = 1.70158
  const c3 = c1 + 1
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2)
}

function rotate3D(x: number, y: number, z: number, rx: number, ry: number, rz: number): [number, number, number] {
  const cy = Math.cos(ry)
  const sy = Math.sin(ry)
  const x1 = x * cy + z * sy
  const z1 = -x * sy + z * cy
  const cx = Math.cos(rx)
  const sx = Math.sin(rx)
  const y2 = y * cx - z1 * sx
  const z2 = y * sx + z1 * cx
  if (rz !== 0) {
    const cz = Math.cos(rz)
    const sz = Math.sin(rz)
    return [x1 * cz - y2 * sz, x1 * sz + y2 * cz, z2]
  }
  return [x1, y2, z2]
}

function spherePoseAt(sec: number): Pose {
  return {
    ry: sec * ROLL_OMEGA,
    rx: 0.28 + 0.14 * Math.sin(sec * 0.92),
    rz: 0.08 * Math.cos(sec * 0.92)
  }
}

function samplePolyline3D(
  points: ReadonlyArray<readonly [number, number, number]>,
  count: number,
  closed = false
): Array<[number, number, number]> {
  const path = closed ? [...points, points[0]!] : points
  const segments: Array<{ a: readonly [number, number, number]; b: readonly [number, number, number]; len: number }> = []
  let total = 0

  for (let i = 0; i < path.length - 1; i += 1) {
    const a = path[i]!
    const b = path[i + 1]!
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
    segments.push({ a, b, len })
    total += len
  }

  const divisor = closed ? count : Math.max(1, count - 1)
  const result: Array<[number, number, number]> = []

  for (let i = 0; i < count; i += 1) {
    const target = (i / divisor) * total
    let traversed = 0

    for (let s = 0; s < segments.length; s += 1) {
      const seg = segments[s]!
      if (target <= traversed + seg.len || s === segments.length - 1) {
        const u = seg.len < 1e-6 ? 0 : Math.min(1, Math.max(0, (target - traversed) / seg.len))
        result.push([
          seg.a[0] + (seg.b[0] - seg.a[0]) * u,
          seg.a[1] + (seg.b[1] - seg.a[1]) * u,
          seg.a[2] + (seg.b[2] - seg.a[2]) * u
        ])
        break
      }
      traversed += seg.len
    }
  }

  return result
}

function normalizeCloud(raw: ReadonlyArray<readonly [number, number, number, number]>): Grain[] {
  const out: Grain[] = new Array(NOVA_WORKING_ORB_PARTICLE_COUNT)
  for (let i = 0; i < NOVA_WORKING_ORB_PARTICLE_COUNT; i += 1) {
    const src = raw[Math.floor((i / NOVA_WORKING_ORB_PARTICLE_COUNT) * raw.length) % raw.length]!
    out[i] = { x: src[0], y: src[1], z: src[2], w: src[3] }
  }
  return out
}

function buildLatticeSphere(): Grain[] {
  const radius = 0.96
  const bands = [
    { lat: -78, n: 6 },
    { lat: -65, n: 14 },
    { lat: -52, n: 22 },
    { lat: -39, n: 28 },
    { lat: -26, n: 34 },
    { lat: -13, n: 38 },
    { lat: 0, n: 40 },
    { lat: 13, n: 38 },
    { lat: 26, n: 34 },
    { lat: 39, n: 28 },
    { lat: 52, n: 22 },
    { lat: 65, n: 14 },
    { lat: 78, n: 6 }
  ]

  const pts: Array<[number, number, number, number]> = [
    [0, -radius, 0, 1],
    [0, radius, 0, 1]
  ]

  for (const band of bands) {
    const phi = (band.lat * Math.PI) / 180
    const y = Math.sin(phi) * radius
    const ringRadius = Math.cos(phi) * radius
    for (let k = 0; k < band.n; k += 1) {
      const theta = (k / band.n) * Math.PI * 2
      pts.push([Math.cos(theta) * ringRadius, y, Math.sin(theta) * ringRadius, 1.0])
    }
  }

  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < 34; i += 1) {
    const y = 1 - (i / 33) * 2
    const rad = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = golden * i
    pts.push([Math.cos(theta) * rad * 0.62, y * 0.62, Math.sin(theta) * rad * 0.62, 0.52])
  }

  return normalizeCloud(pts)
}

function buildPlayfulStar(): Grain[] {
  const outerR = 0.96
  const innerR = 0.45
  const apexZ = 0.34
  const tips: Array<[number, number, number]> = []
  const rim: Array<[number, number, number]> = []

  for (let k = 0; k < 5; k += 1) {
    const a1 = -Math.PI / 2 + (k * Math.PI * 2) / 5
    const a2 = a1 + Math.PI / 5
    const tip: [number, number, number] = [Math.cos(a1) * outerR, Math.sin(a1) * outerR, 0]
    const valley: [number, number, number] = [Math.cos(a2) * innerR, Math.sin(a2) * innerR, 0]
    tips.push(tip)
    rim.push(tip, valley)
  }

  const pts: Array<[number, number, number, number]> = []
  for (const p of samplePolyline3D(rim, 100, true)) {
    pts.push([p[0], p[1], p[2], 1.0])
  }

  const shells = [
    { scale: 0.78, z: apexZ * 0.28, count: 60, w: 0.96 },
    { scale: 0.54, z: apexZ * 0.56, count: 44, w: 0.94 },
    { scale: 0.28, z: apexZ * 0.84, count: 24, w: 0.92 },
    { scale: 0.78, z: -apexZ * 0.28, count: 56, w: 0.84 },
    { scale: 0.54, z: -apexZ * 0.56, count: 40, w: 0.82 },
    { scale: 0.28, z: -apexZ * 0.84, count: 22, w: 0.80 }
  ]

  for (const shell of shells) {
    const ring = rim.map(([x, y]): [number, number, number] => [x * shell.scale, y * shell.scale, shell.z])
    for (const p of samplePolyline3D(ring, shell.count, true)) {
      pts.push([p[0], p[1], p[2], shell.w])
    }
  }

  pts.push([0, 0, apexZ, 1.0], [0, 0, -apexZ, 0.88])
  for (let k = 0; k < 5; k += 1) {
    const tip = tips[k]!
    pts.push([tip[0] * 0.62, tip[1] * 0.62, apexZ * 0.40, 0.98])
    pts.push([tip[0] * 0.36, tip[1] * 0.36, apexZ * 0.68, 0.98])
  }

  return normalizeCloud(pts)
}

function buildFallbackLetterCloud(letter: 'N' | 'O' | 'V' | 'A'): Grain[] {
  const strokes: Array<Array<[number, number, number]>> = (() => {
    switch (letter) {
      case 'N':
        return [[[-0.58, 0.72, 0], [-0.58, -0.72, 0], [0.58, 0.72, 0], [0.58, -0.72, 0]]]
      case 'O': {
        const ring: Array<[number, number, number]> = []
        for (let i = 0; i <= 32; i += 1) {
          const angle = -Math.PI / 2 + (i / 32) * Math.PI * 2
          ring.push([Math.cos(angle) * 0.6, Math.sin(angle) * 0.72, 0])
        }
        return [ring]
      }
      case 'V':
        return [[[-0.64, -0.7, 0], [0, 0.74, 0], [0.64, -0.7, 0]]]
      case 'A':
        return [
          [[-0.64, 0.72, 0], [0, -0.74, 0], [0.64, 0.72, 0]],
          [[-0.36, 0.16, 0], [0.36, 0.16, 0]]
        ]
    }
  })()

  const pts: Array<[number, number, number, number]> = []
  const perStroke = Math.floor(NOVA_WORKING_ORB_PARTICLE_COUNT / strokes.length)
  for (const stroke of strokes) {
    for (const p of samplePolyline3D(stroke, perStroke, false)) {
      pts.push([p[0], p[1], p[2], 1.0])
    }
  }
  return normalizeCloud(pts)
}

function getUsable2DContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  try {
    const ctx = canvas.getContext('2d')
    if (
      !ctx
      || typeof ctx.clearRect !== 'function'
      || typeof ctx.beginPath !== 'function'
      || typeof ctx.arc !== 'function'
      || typeof ctx.fill !== 'function'
    ) {
      return null
    }
    return ctx
  } catch {
    return null
  }
}

/**
 * 在离屏画布栅格化粗体几何无衬线字形，并用六角密排晶格采出均匀细颗粒；
 * 在无真实 2D Canvas 的测试环境自动回退到几何笔画采样。
 */
function sampleLetterTypography(letter: 'N' | 'O' | 'V' | 'A'): Grain[] {
  if (typeof document === 'undefined') return buildFallbackLetterCloud(letter)

  const width = 200
  const height = 200
  const offscreen = document.createElement('canvas')
  offscreen.width = width
  offscreen.height = height

  const ctx = getUsable2DContext(offscreen)
  if (!ctx || typeof ctx.fillText !== 'function' || typeof ctx.getImageData !== 'function') {
    return buildFallbackLetterCloud(letter)
  }

  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = '#ffffff'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = '700 156px "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
  ctx.fillText(letter, width * 0.5, height * 0.53)

  let data: Uint8ClampedArray
  try {
    data = ctx.getImageData(0, 0, width, height).data
  } catch {
    return buildFallbackLetterCloud(letter)
  }

  let minX = width
  let maxX = 0
  let minY = height
  let maxY = 0

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if ((data[(y * width + x) * 4 + 3] ?? 0) > 120) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  if (maxX <= minX || maxY <= minY) return buildFallbackLetterCloud(letter)

  const alphaAt = (x: number, y: number): number => {
    const ix = Math.round(x)
    const iy = Math.round(y)
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return 0
    return data[(iy * width + ix) * 4 + 3] ?? 0
  }

  let lo = 2.0
  let hi = 18.0
  let sampled: Array<[number, number, number]> = []

  for (let iter = 0; iter < 14; iter += 1) {
    const step = (lo + hi) * 0.5
    const dy = step * 0.866
    const candidates: Array<[number, number, number]> = []
    let row = 0

    for (let y = minY; y <= maxY; y += dy) {
      const xOffset = (row % 2) * (step * 0.5)
      row += 1
      for (let x = minX + xOffset; x <= maxX; x += step) {
        if (alphaAt(x, y) > 128) {
          const isEdge =
            alphaAt(x - step, y) < 110 ||
            alphaAt(x + step, y) < 110 ||
            alphaAt(x, y - step) < 110 ||
            alphaAt(x, y + step) < 110
          candidates.push([x, y, isEdge ? 1.0 : 0.88])
        }
      }
    }

    sampled = candidates
    if (candidates.length > NOVA_WORKING_ORB_PARTICLE_COUNT) {
      lo = step
    } else {
      hi = step
    }
  }

  if (sampled.length === 0) return buildFallbackLetterCloud(letter)

  const bw = maxX - minX
  const bh = maxY - minY
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const normHalfW = letter === 'N' ? 0.74 : 0.76
  const normHalfH = 0.78
  const scale = Math.min((normHalfW * 2) / bw, (normHalfH * 2) / bh)

  const mapped: Array<[number, number, number, number]> = sampled.map(([x, y, w], index) => [
    (x - cx) * scale,
    (y - cy) * scale,
    ((index % 3) - 1) * 0.015,
    w
  ])

  return normalizeCloud(mapped)
}

function pairClouds(source: readonly Grain[], target: readonly Grain[]): Int32Array {
  const count = source.length
  const used = new Uint8Array(count)
  const mapping = new Int32Array(count)
  const order = Array.from({ length: count }, (_, index) => index).sort((a, b) => {
    const pa = source[a]!
    const pb = source[b]!
    return pa.x - pb.x || pa.y - pb.y
  })

  for (const i of order) {
    const p = source[i]!
    let bestJ = 0
    let bestDistance = Number.POSITIVE_INFINITY

    for (let j = 0; j < count; j += 1) {
      if (used[j]) continue
      const q = target[j]!
      const dx = p.x - q.x
      const dy = p.y - q.y
      const dz = p.z - q.z
      const dist = dx * dx + dy * dy + dz * dz * 0.55
      if (dist < bestDistance) {
        bestDistance = dist
        bestJ = j
      }
    }

    used[bestJ] = 1
    mapping[i] = bestJ
  }

  return mapping
}

function transformCloudAt(cloud: readonly Grain[], sec: number): Grain[] {
  const pose = spherePoseAt(sec)
  return cloud.map(point => {
    const [x, y, z] = rotate3D(point.x, point.y, point.z, pose.rx, pose.ry, pose.rz)
    return { x, y, z, w: point.w }
  })
}

function getGeometry(): GeometryCache {
  if (cachedGeometry) return cachedGeometry

  const sphere = buildLatticeSphere()
  const letters: Record<'N' | 'O' | 'V' | 'A', Grain[]> = {
    N: sampleLetterTypography('N'),
    O: sampleLetterTypography('O'),
    V: sampleLetterTypography('V'),
    A: sampleLetterTypography('A')
  }
  const star = buildPlayfulStar()

  const sphereEnd = transformCloudAt(sphere, ORB_HOLD_SEC)
  const sphereStart = transformCloudAt(sphere, 0)

  cachedGeometry = {
    sphere,
    letters,
    star,
    maps: {
      endToN: pairClouds(sphereEnd, letters.N),
      nToO: pairClouds(letters.N, letters.O),
      oToV: pairClouds(letters.O, letters.V),
      vToA: pairClouds(letters.V, letters.A),
      aToStar: pairClouds(letters.A, star),
      starToStart: pairClouds(star, sphereStart)
    }
  }
  return cachedGeometry
}

function createFrameBuffer(): FrameBuffer {
  return {
    xs: new Float32Array(NOVA_WORKING_ORB_PARTICLE_COUNT),
    ys: new Float32Array(NOVA_WORKING_ORB_PARTICLE_COUNT),
    zs: new Float32Array(NOVA_WORKING_ORB_PARTICLE_COUNT),
    ws: new Float32Array(NOVA_WORKING_ORB_PARTICLE_COUNT),
    rx: 0,
    ry: 0,
    rz: 0,
    ty: 0,
    scaleMul: 1,
    starSparkle: 0,
    isFlatLetter: false
  }
}

function writeStatic(buf: FrameBuffer, cloud: readonly Grain[], pose: Pose, scaleMul = 1, ty = 0): void {
  for (let i = 0; i < NOVA_WORKING_ORB_PARTICLE_COUNT; i += 1) {
    const p = cloud[i]!
    buf.xs[i] = p.x
    buf.ys[i] = p.y
    buf.zs[i] = p.z
    buf.ws[i] = p.w
  }
  buf.rx = pose.rx
  buf.ry = pose.ry
  buf.rz = pose.rz
  buf.scaleMul = scaleMul
  buf.ty = ty
}

function writeMorphStatic(
  buf: FrameBuffer,
  src: readonly Grain[],
  dst: readonly Grain[],
  mapping: Int32Array,
  u: number,
  subtleArc: number
): void {
  for (let i = 0; i < NOVA_WORKING_ORB_PARTICLE_COUNT; i += 1) {
    const p = src[i]!
    const q = dst[mapping[i]!]!
    const stagger = ((p.x + 1.8) / 3.6) * 0.1
    const localU = Math.max(0, Math.min(1, (u - stagger) / 0.9))
    const t = easeInOutCubic(localU)
    const mid = Math.sin(t * Math.PI)
    buf.xs[i] = p.x + (q.x - p.x) * t
    buf.ys[i] = p.y + (q.y - p.y) * t - mid * subtleArc * 0.3
    buf.zs[i] = p.z + (q.z - p.z) * t + mid * subtleArc * Math.cos(i * 0.5)
    buf.ws[i] = p.w + (q.w - p.w) * t
  }
  buf.rx = 0
  buf.ry = 0
  buf.rz = 0
  buf.ty = 0
  buf.scaleMul = 1
}

function writeMorphFromRollingSphere(
  buf: FrameBuffer,
  sphere: readonly Grain[],
  dst: readonly Grain[],
  mapping: Int32Array,
  u: number
): void {
  const pose = spherePoseAt(ORB_HOLD_SEC + easeOutCubic(u) * 0.34)
  for (let i = 0; i < NOVA_WORKING_ORB_PARTICLE_COUNT; i += 1) {
    const sp = sphere[i]!
    const [sx, sy, sz] = rotate3D(sp.x, sp.y, sp.z, pose.rx, pose.ry, pose.rz)
    const q = dst[mapping[i]!]!
    const stagger = ((sx + 1.2) / 2.4) * 0.11
    const localU = Math.max(0, Math.min(1, (u - stagger) / 0.89))
    const t = easeInOutCubic(localU)
    buf.xs[i] = sx + (q.x - sx) * t
    buf.ys[i] = sy + (q.y - sy) * t
    buf.zs[i] = sz + (q.z - sz) * t
    buf.ws[i] = sp.w + (q.w - sp.w) * t
  }
  buf.rx = 0
  buf.ry = 0
  buf.rz = 0
  buf.ty = 0
  buf.scaleMul = 1
}

/**
 * 回归圆球期间让目标球面已按 ROLL_OMEGA 同步向前旋转，
 * u=1 处与下一周期 t=0 的位置和切向角速度连续，避免回归落位时停顿一帧。
 */
function writeMorphIntoRollingSphere(
  buf: FrameBuffer,
  star: readonly Grain[],
  sphere: readonly Grain[],
  mapping: Int32Array,
  u: number
): void {
  const pose = spherePoseAt((u - 1) * MORPH_STAR_TO_ORB_SEC)
  for (let i = 0; i < NOVA_WORKING_ORB_PARTICLE_COUNT; i += 1) {
    const p = star[i]!
    const sp = sphere[mapping[i]!]!
    const [tx, ty, tz] = rotate3D(sp.x, sp.y, sp.z, pose.rx, pose.ry, pose.rz)
    const stagger = (Math.hypot(p.x, p.y) / 1.1) * 0.08
    const localU = Math.max(0, Math.min(1, (u - stagger) / (0.94 - stagger)))
    const t = easeInOutSine(localU)
    const mid = Math.sin(t * Math.PI)
    buf.xs[i] = p.x + (tx - p.x) * t
    buf.ys[i] = p.y + (ty - p.y) * t
    buf.zs[i] = p.z + (tz - p.z) * t + mid * 0.06 * Math.sin(i)
    buf.ws[i] = p.w + (sp.w - p.w) * t
  }
  buf.rx = 0
  buf.ry = 0
  buf.rz = 0
  buf.ty = 0
  buf.scaleMul = 1
}

function applyPlayfulStarSpin(buf: FrameBuffer, star: readonly Grain[], u: number): void {
  let rz = 0
  let ry = 0
  let rx = 0
  let scale = 1
  let ty = 0

  if (u < 0.11) {
    const p = easeInOutCubic(u / 0.11)
    rz = -0.24 * p
    scale = 1 - 0.07 * p
    ty = 0.035 * p
  } else if (u < 0.82) {
    const p = (u - 0.11) / 0.71
    rz = -0.24 + easeInOutCubic(p) * (Math.PI * 4 + 0.4)
    const hop = Math.abs(Math.sin(p * Math.PI * 2))
    ty = -0.085 * hop
    scale = 0.97 + 0.11 * Math.sin(p * Math.PI) + 0.035 * hop
    ry = Math.sin(p * Math.PI * 2) * 0.3
    rx = Math.sin(p * Math.PI) * 0.14
  } else {
    const p = (u - 0.82) / 0.18
    rz = 0.16 * (1 - easeOutBack(p))
    scale = 1 + 0.04 * (1 - p) * Math.sin(p * Math.PI)
  }

  writeStatic(buf, star, { rx, ry, rz }, scale, ty)
  buf.starSparkle = u > 0.11 && u < 0.88 ? Math.sin(((u - 0.11) / 0.77) * Math.PI) : 0
}

type TimelineStep =
  | { phase: 'orb'; kind: 'orb'; ct: number }
  | { phase: 'N'; kind: 'orbToN'; u: number }
  | { phase: 'N' | 'O' | 'V' | 'A'; kind: 'letter'; letter: 'N' | 'O' | 'V' | 'A' }
  | { phase: 'O' | 'V' | 'A'; kind: 'letterMorph'; from: 'N' | 'O' | 'V'; to: 'O' | 'V' | 'A'; u: number }
  | { phase: 'star'; kind: 'aToStar'; u: number }
  | { phase: 'star'; kind: 'starSpin'; u: number }
  | { phase: 'orb'; kind: 'starToOrb'; u: number }

function resolveTimelineStep(elapsedSec: number): TimelineStep {
  const ct = ((elapsedSec % NOVA_WORKING_ORB_CYCLE_SEC) + NOVA_WORKING_ORB_CYCLE_SEC) % NOVA_WORKING_ORB_CYCLE_SEC
  if (ct < ORB_HOLD_SEC) return { phase: 'orb', kind: 'orb', ct }

  if (ct < ORB_HOLD_SEC + NOVA_SEQUENCE_SEC) {
    let off = ct - ORB_HOLD_SEC
    if (off < MORPH_ORB_TO_N_SEC) {
      return { phase: 'N', kind: 'orbToN', u: off / MORPH_ORB_TO_N_SEC }
    }
    off -= MORPH_ORB_TO_N_SEC

    const steps: ReadonlyArray<{ letter: 'N' | 'O' | 'V' | 'A'; next?: 'O' | 'V' | 'A' }> = [
      { letter: 'N', next: 'O' },
      { letter: 'O', next: 'V' },
      { letter: 'V', next: 'A' },
      { letter: 'A' }
    ]
    for (const item of steps) {
      if (off < LETTER_HOLD_SEC) return { phase: item.letter, kind: 'letter', letter: item.letter }
      off -= LETTER_HOLD_SEC
      if (item.next) {
        if (off < MORPH_LETTER_SEC) {
          return {
            phase: item.next,
            kind: 'letterMorph',
            from: item.letter as 'N' | 'O' | 'V',
            to: item.next,
            u: off / MORPH_LETTER_SEC
          }
        }
        off -= MORPH_LETTER_SEC
      }
    }
    return { phase: 'A', kind: 'letter', letter: 'A' }
  }

  const off = ct - ORB_HOLD_SEC - NOVA_SEQUENCE_SEC
  if (off < MORPH_A_TO_STAR_SEC) {
    return { phase: 'star', kind: 'aToStar', u: off / MORPH_A_TO_STAR_SEC }
  }
  if (off < MORPH_A_TO_STAR_SEC + STAR_SPIN_SEC) {
    return { phase: 'star', kind: 'starSpin', u: (off - MORPH_A_TO_STAR_SEC) / STAR_SPIN_SEC }
  }
  const u = Math.min(1, (off - MORPH_A_TO_STAR_SEC - STAR_SPIN_SEC) / MORPH_STAR_TO_ORB_SEC)
  return { phase: 'orb', kind: 'starToOrb', u }
}

export function resolveNovaOrbPhase(elapsedSec: number): NovaWorkingOrbPhase {
  return resolveTimelineStep(elapsedSec).phase
}

function evaluateFrame(buf: FrameBuffer, geom: GeometryCache, elapsedSec: number): NovaWorkingOrbPhase {
  const step = resolveTimelineStep(elapsedSec)
  buf.starSparkle = 0
  buf.isFlatLetter = false

  switch (step.kind) {
    case 'orb': {
      const pose = spherePoseAt(step.ct)
      const breathe = 1 + 0.025 * Math.sin((step.ct / ORB_HOLD_SEC) * Math.PI * 2)
      writeStatic(buf, geom.sphere, pose, breathe, 0)
      break
    }
    case 'orbToN':
      writeMorphFromRollingSphere(buf, geom.sphere, geom.letters.N, geom.maps.endToN, step.u)
      buf.isFlatLetter = step.u > 0.6
      break
    case 'letter':
      writeStatic(buf, geom.letters[step.letter], { rx: 0, ry: 0, rz: 0 }, 1, 0)
      buf.isFlatLetter = true
      break
    case 'letterMorph': {
      const mapping = step.from === 'N' ? geom.maps.nToO : step.from === 'O' ? geom.maps.oToV : geom.maps.vToA
      writeMorphStatic(buf, geom.letters[step.from], geom.letters[step.to], mapping, step.u, 0.03)
      buf.isFlatLetter = true
      break
    }
    case 'aToStar':
      writeMorphStatic(buf, geom.letters.A, geom.star, geom.maps.aToStar, step.u, 0.05)
      break
    case 'starSpin':
      applyPlayfulStarSpin(buf, geom.star, step.u)
      break
    case 'starToOrb':
      writeMorphIntoRollingSphere(buf, geom.star, geom.sphere, geom.maps.starToStart, step.u)
      break
  }

  return step.phase
}

function parseComputedRgb(color: string): [number, number, number] {
  const match = color.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i)
  if (!match) return [216, 204, 255]
  return [
    Math.round(Number(match[1])),
    Math.round(Number(match[2])),
    Math.round(Number(match[3]))
  ]
}

function drawFrame(
  ctx: CanvasRenderingContext2D,
  size: number,
  buf: FrameBuffer,
  rgb: readonly [number, number, number],
  pool: ProjectedGrain[]
): void {
  ctx.clearRect(0, 0, size, size)
  const cx = size * 0.5
  const scale = size * 0.41 * buf.scaleMul
  const cy = size * 0.5 + buf.ty * scale

  const isCompact = size <= 32
  const stride = isCompact ? 3 : size <= 56 ? 2 : 1
  const baseDotR = isCompact
    ? Math.max(0.58, size * 0.0235)
    : size <= 56
      ? Math.max(0.65, size * 0.0135)
      : Math.max(0.76, size * 0.0076)

  let count = 0
  for (let i = 0; i < NOVA_WORKING_ORB_PARTICLE_COUNT; i += stride) {
    const [rxp, ryp, rzp] = rotate3D(buf.xs[i]!, buf.ys[i]!, buf.zs[i]!, buf.rx, buf.ry, buf.rz)
    const persp = CAM_Z / (CAM_Z - rzp)
    const depth = Math.max(0, Math.min(1, (rzp + 1.02) / 2.04))
    const depthCurve = buf.isFlatLetter ? 0.86 + 0.14 * depth : 0.14 + 0.86 * Math.pow(depth, 1.45)
    const alpha = depthCurve * buf.ws[i]!
    const dotR = baseDotR * (buf.isFlatLetter ? 0.92 : 0.52 + 0.62 * depth) * persp

    const slot = pool[count]!
    slot.sx = cx + rxp * scale * persp
    slot.sy = cy + ryp * scale * persp
    slot.z = rzp
    slot.r = dotR
    slot.a = alpha
    count += 1
  }

  // 原地插入排序前 count 个粒子：相邻帧深度顺序几乎不变，避免每帧 slice 分配数组
  for (let i = 1; i < count; i += 1) {
    const current = pool[i]!
    const z = current.z
    let j = i - 1
    while (j >= 0 && pool[j]!.z > z) {
      pool[j + 1] = pool[j]!
      j -= 1
    }
    pool[j + 1] = current
  }

  const spk = buf.starSparkle
  // 调皮星星旋转瞬间轻提一点星光亮度，深浅色下均保持克制优雅
  const cr = spk > 0 ? Math.min(255, Math.round(rgb[0] + (255 - rgb[0]) * spk * 0.22)) : rgb[0]
  const cg = spk > 0 ? Math.min(255, Math.round(rgb[1] + (255 - rgb[1]) * spk * 0.22)) : rgb[1]
  const cb = spk > 0 ? Math.min(255, Math.round(rgb[2] + (255 - rgb[2]) * spk * 0.18)) : rgb[2]

  // 单帧共用一个 fillStyle，通过 globalAlpha 控制透明度，消除每粒子模板字符串分配
  ctx.fillStyle = `rgb(${cr},${cg},${cb})`
  for (let i = 0; i < count; i += 1) {
    const p = pool[i]!
    ctx.globalAlpha = Math.max(0.06, Math.min(1, p.a + spk * 0.08))
    ctx.beginPath()
    ctx.arc(p.sx, p.sy, p.r, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

export interface NovaWorkingOrbProps {
  size?: number
}

/**
 * Nova 的工作中 3D 细颗粒思考球：
 * 淡紫色经纬圆球平滑滚动 → 稳态细颗粒 N·O·V·A → 调皮五角星连转 → 无缝续转回球。
 * 动画全程由 Canvas 单循环驱动，不触发高频 React 重渲染。
 */
export const NovaWorkingOrb = React.memo(function NovaWorkingOrb({
  size = 28
}: NovaWorkingOrbProps) {
  const containerRef = useRef<HTMLSpanElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const reducedMotion = usePrefersReducedMotion()

  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return undefined

    const ctx = getUsable2DContext(canvas)

    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 3)
    const pixelSize = Math.round(size * dpr)
    canvas.width = pixelSize
    canvas.height = pixelSize
    if (ctx && typeof ctx.setTransform === 'function') {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    const geom = getGeometry()
    const frameBuf = createFrameBuffer()
    const projPool: ProjectedGrain[] = Array.from({ length: NOVA_WORKING_ORB_PARTICLE_COUNT }, () => ({
      sx: 0,
      sy: 0,
      z: 0,
      r: 1,
      a: 1
    }))

    let rgb: [number, number, number] = parseComputedRgb(window.getComputedStyle(container).color)
    const syncColor = () => {
      rgb = parseComputedRgb(window.getComputedStyle(container).color)
    }

    let elapsedSec = 0
    let lastPhase: NovaWorkingOrbPhase = 'orb'
    container.dataset.phase = lastPhase

    const renderAt = (sec: number) => {
      const phase = evaluateFrame(frameBuf, geom, sec)
      if (phase !== lastPhase) {
        lastPhase = phase
        container.dataset.phase = phase
      }
      if (ctx) {
        drawFrame(ctx, size, frameBuf, rgb, projPool)
      }
    }

    renderAt(0)

    // 监听主题切换（html[data-theme] 或系统色板变化），立即刷新淡紫配色
    const themeObserver = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          syncColor()
          if (reducedMotion) renderAt(elapsedSec)
        })
      : null
    themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    const colorSchemeMq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
    const handleColorSchemeChange = () => {
      syncColor()
      if (reducedMotion) renderAt(elapsedSec)
    }
    colorSchemeMq?.addEventListener('change', handleColorSchemeChange)

    if (reducedMotion) {
      return () => {
        themeObserver?.disconnect()
        colorSchemeMq?.removeEventListener('change', handleColorSchemeChange)
      }
    }

    let rafId = 0
    let timerId = 0
    let lastTs = performance.now()
    const TARGET_FRAME_DELAY_MS = 12
    let pausedByVisibility = document.visibilityState === 'hidden'
    let pausedByViewport = false

    const isPaused = () => pausedByVisibility || pausedByViewport

    const stopLoop = () => {
      if (timerId !== 0) {
        window.clearTimeout(timerId)
        timerId = 0
      }
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const startLoop = () => {
      if (rafId !== 0 || timerId !== 0 || isPaused()) return
      lastTs = performance.now()
      rafId = window.requestAnimationFrame(tick)
    }

    const tick = (now: number) => {
      rafId = 0
      if (isPaused()) return
      const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000))
      lastTs = now
      elapsedSec += dt
      renderAt(elapsedSec)
      // 高刷屏按 60fps 节拍唤醒下一帧 rAF，避免 360Hz 空转触发逐帧 BeginMainFrame
      timerId = window.setTimeout(() => {
        timerId = 0
        if (!isPaused()) rafId = window.requestAnimationFrame(tick)
      }, TARGET_FRAME_DELAY_MS)
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        pausedByVisibility = true
        stopLoop()
      } else if (pausedByVisibility) {
        pausedByVisibility = false
        startLoop()
      }
    }

    const intersectionObserver = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1]
          if (!entry) return
          pausedByViewport = !entry.isIntersecting
          if (pausedByViewport) stopLoop()
          else startLoop()
        }, { rootMargin: '64px' })
      : null
    intersectionObserver?.observe(container)

    document.addEventListener('visibilitychange', handleVisibilityChange)
    startLoop()

    return () => {
      stopLoop()
      intersectionObserver?.disconnect()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      themeObserver?.disconnect()
      colorSchemeMq?.removeEventListener('change', handleColorSchemeChange)
    }
  }, [size, reducedMotion])

  return (
    <span
      ref={containerRef}
      className="nova-working-orb"
      style={{ width: size, height: size }}
      data-phase="orb"
      aria-hidden="true"
    >
      <span className="nova-working-orb__halo" />
      <canvas
        ref={canvasRef}
        className="nova-working-orb__canvas"
        style={{ width: size, height: size }}
      />
    </span>
  )
})
