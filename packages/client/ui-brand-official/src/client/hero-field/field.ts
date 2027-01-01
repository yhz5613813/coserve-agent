/** Home dot field that answers the pointer with circular water ripples, an eased lens under the cursor, and a slight parallax. */

/** Control of one attached field. */
export interface HeroFieldHandle {
  /** Stop frame work and observers. */
  dispose: () => void
}

const TAU = Math.PI * 2
const SPACING = 32
const DOT_RADIUS = 1
// The field is a water surface seen from straight above, lit from the top left. A ripple is a circular wave packet:
// a Gaussian envelope that travels at the group speed while the crests inside it travel slightly faster, so a new
// crest keeps rising at the back of the packet as the leading one dies at the front. The packet broadens with age,
// its amplitude falls as 1/sqrt(r) because the ring spreads its energy over a longer circumference, and damping
// removes the rest. Dots below the surface are displaced by refraction in proportion to the local slope; crests
// focus light and brighten them, troughs dim them.
const GROUP_SPEED = 126 // px per second, the packet
const PHASE_SPEED = 140 // px per second, the crests
const RIPPLE_WAVELENGTH = 44 // px between successive crests
const WAVE_NUMBER = TAU / RIPPLE_WAVELENGTH
const RIPPLE_BAND = 40 // px, envelope half width of a new packet
const RIPPLE_BROADEN = 7 // px of envelope half width gained per second
const RIPPLE_SPREAD = 110 // px; radius at which geometric spreading has halved the amplitude squared
const RIPPLE_DAMPING = 1.1 // exponent of the decay with age
const RIPPLE_GAIN = 1.5
const RIPPLE_PEAK = 1.2 // amplitude ceiling
const RIPPLE_RISE = 120 // ms a new ripple takes to reach its amplitude
const RIPPLE_FADE = 400 // ms a ripple takes to leave when newer ones displace it
const RIPPLE_LIFE = 4600 // ms; a ripple reaches about 580 px
const RIPPLE_MAX = 6 // ripples at full strength; older ones fade out
const REFRACTION = 8 // px of dot displacement at the steepest slope
// A ripple starts under the cursor when it rests, when it brakes sharply, and when a button is pressed.
const REST_DWELL = 90 // ms the cursor must rest
const REST_SLOP = 4 // px of hand jitter that still counts as resting
const REST_MOVE = 14 // px the cursor must be from the last ripple's spot
const REST_INTERVAL = 320 // ms at least after the previous ripple
// The composer seat (workspace row, input box, suggestions) and other controls are dry: no ripple starts over them.
const CONTROLS = 'button, a, input, textarea, select, label, [contenteditable], [role="button"], [role="dialog"], [role="menu"], [role="listbox"], [data-composer-card], [data-composer-seat]'
const CLICK_INTERVAL = 120
const CLICK_GAIN = 1.25
const CLICK_LIFE = 5000
const BRAKE_FAST = 1 // px per ms the cursor must have reached
const BRAKE_SLOW = 0.3 // px per ms it must have dropped below
const BRAKE_RATIO = 0.25 // and this fraction of the recent peak speed
const BRAKE_MEMORY = 110 // ms time constant of the peak speed
const BRAKE_INTERVAL = 260
const BRAKE_MOVE = 40
const BRAKE_GAIN = 0.5
const BRAKE_LIFE = 2600
const BRAKE_MERGE = 320 // ms within which a rest at the same spot strengthens the brake ripple instead of adding one
const BRAKE_NEAR = 28 // px
const LIGHT_X = -Math.SQRT1_2 // direction towards the light, at the top left
const LIGHT_Y = -Math.SQRT1_2
const LIGHT_ANGLE = Math.atan2(LIGHT_Y, LIGHT_X)
const BODY_WIDTH = 6 // px, soft halo on each crest
const RIM_WIDTH = 1.25 // px, lit and shaded edge on each crest
const RIM_OFFSET = 1 // px from the crest line to each edge
const LENS_RADIUS = 150
const LENS_REACH = LENS_RADIUS * 2
const GLOW_RADIUS = 270
const LENS_EASE = 130 // ms time constants
const FOLLOW_EASE = 70
const SHIFT_EASE = 160
const PARALLAX = 0.012
const MAX_RATIO = 2
const ALPHA_LEVELS = 16 // dots are batched into one path per color and opacity level
const BUCKETS = ALPHA_LEVELS * 3
const TINT_LIFT = 0.18 // light gain above which a dot takes the ripple color
const SPARK_LIFT = 0.85 // and above which it takes the highlight color

/** Per-scheme tuning: dark themes keep dots dimmer and ripples a deeper blue. Colors are RGB triplets. */
const SCHEMES = {
  light: { dotAlpha: 0.7, tint: '72, 146, 255', spark: '48, 122, 248', glint: '126, 184, 255', shade: '40, 96, 214', shadeAlpha: 0.6, rimAlpha: 0.62, bodyAlpha: 0.09, glowAlpha: 0.09 },
  dark: { dotAlpha: 0.28, tint: '70, 118, 238', spark: '112, 154, 252', glint: '104, 148, 250', shade: '0, 0, 0', shadeAlpha: 0.7, rimAlpha: 0.56, bodyAlpha: 0.12, glowAlpha: 0.14 },
} as const

type Scheme = (typeof SCHEMES)[keyof typeof SCHEMES]

interface Ripple {
  x: number
  y: number
  born: number
  life: number
  gain: number
  /** Started by a brake; a rest at the same spot may strengthen it. */
  small: boolean
  /** Time the ripple is removed. */
  end: number
  // Values of the current frame.
  center: number
  travel: number
  band: number
  amplitude: number
  first: number
  outer: number
  inner2: number
  outer2: number
}

/**
 * Bind the field to a noninteractive canvas that covers the home. A ripple starts under the cursor when it comes to
 * rest, brakes sharply, or a button is pressed inside the canvas rectangle, except over the composer seat and other
 * controls; the frame loop runs only while something
 * moves and stops when the field settles or the page is hidden. Reduced motion keeps the static dots. Missing Canvas
 * support returns a no-op handle.
 * @param canvas - presentation-owned output; its CSS `color` is the dot color.
 * @returns the teardown.
 */
export function attachHeroField(canvas: HTMLCanvasElement): HeroFieldHandle {
  const context = canvas.getContext('2d')
  if (context === null) return { dispose: () => {} }
  const ctx = context
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const ripples: Ripple[] = []
  // Dots of one frame as x, y, radius; each bucket (color, opacity level) is a chain through `next`.
  const heads = new Int32Array(BUCKETS)
  let dots = new Float32Array(0)
  let next = new Int32Array(0)
  let width = 0
  let height = 0
  let ratio = 1
  let left = 0
  let top = 0
  let frame = 0
  let previous = 0 // time of the last frame while the loop runs
  let disposed = false
  let scheme: Scheme = SCHEMES.light
  let dotColor = ''
  let ink = inks()
  let hasPointer = false
  let clientX = 0 // last pointer position in viewport coordinates
  let clientY = 0
  let movedAt = 0
  let peak = 0 // recent peak pointer speed, px per ms
  let dwell = 0 // pending rest timer
  let anchorX = 0 // where the pending rest began
  let anchorY = 0
  let spawnedAt = Number.NEGATIVE_INFINITY
  let spotX = Number.POSITIVE_INFINITY // where the last ripple started
  let spotY = Number.POSITIVE_INFINITY
  let lens = 0 // eased 0..1 presence of the pointer
  let lensX = 0 // eased pointer position
  let lensY = 0
  let shiftX = 0
  let shiftY = 0

  // Gradients are built around the origin and placed by the transform, so one set serves every ripple and frame.
  function inks() {
    return {
      tint: `rgb(${scheme.tint})`,
      spark: `rgb(${scheme.spark})`,
      lit: rim(LIGHT_ANGLE),
      unlit: rim(LIGHT_ANGLE + Math.PI),
      glow: glow(),
    }
  }

  // Edge of a crest around the ring: highlight where the face meets the light, shadow on the opposite side.
  function rim(start: number): CanvasGradient {
    const gradient = ctx.createConicGradient(start, 0, 0)
    gradient.addColorStop(0, `rgba(${scheme.glint}, 1)`)
    gradient.addColorStop(0.25, `rgba(${scheme.tint}, 0.4)`)
    gradient.addColorStop(0.5, `rgba(${scheme.shade}, ${scheme.shadeAlpha})`)
    gradient.addColorStop(0.75, `rgba(${scheme.tint}, 0.4)`)
    gradient.addColorStop(1, `rgba(${scheme.glint}, 1)`)
    return gradient
  }

  function glow(): CanvasGradient {
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, GLOW_RADIUS)
    gradient.addColorStop(0, `rgba(${scheme.tint}, ${scheme.glowAlpha})`)
    gradient.addColorStop(0.45, `rgba(${scheme.tint}, ${scheme.glowAlpha * 0.36})`)
    gradient.addColorStop(1, `rgba(${scheme.tint}, 0)`)
    return gradient
  }

  function readTheme(): void {
    scheme = SCHEMES[getComputedStyle(document.documentElement).colorScheme.includes('dark') ? 'dark' : 'light']
    dotColor = getComputedStyle(canvas).color
    ink = inks()
  }

  function resize(): void {
    ratio = Math.min(window.devicePixelRatio || 1, MAX_RATIO)
    width = canvas.clientWidth
    height = canvas.clientHeight
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    const capacity = (Math.ceil(width / SPACING) + 3) * (Math.ceil(height / SPACING) + 3)
    dots = new Float32Array(capacity * 3)
    next = new Int32Array(capacity)
    readTheme()
    schedule()
  }

  function onTheme(): void {
    readTheme()
    schedule()
  }

  function schedule(): void {
    if (frame === 0 && !disposed && !document.hidden) frame = requestAnimationFrame(paint)
  }

  // Stroke every visible crest of every ripple at `offset` px from its crest line, with the current stroke style.
  function strokeCrests(offset: number, alpha: number): void {
    for (const ripple of ripples) {
      ctx.setTransform(ratio, 0, 0, ratio, ripple.x * ratio, ripple.y * ratio)
      for (let crest = ripple.first; crest <= ripple.outer; crest += RIPPLE_WAVELENGTH) {
        const radius = crest + offset
        if (radius < 3) continue
        const fall = (crest - ripple.center) / ripple.band
        const strength = Math.exp(-fall * fall) * ripple.amplitude * alpha
        if (strength < 0.004) continue
        ctx.globalAlpha = Math.min(1, strength)
        ctx.beginPath()
        ctx.arc(0, 0, radius, 0, TAU)
        ctx.stroke()
      }
    }
  }

  function paint(now: number): void {
    frame = 0
    if (width === 0 || height === 0) return
    const rect = canvas.getBoundingClientRect()
    left = rect.left
    top = rect.top
    const step = previous === 0 ? 16 : Math.min(50, now - previous)
    const pointerX = clientX - left
    const pointerY = clientY - top
    const inside = !reduced.matches && hasPointer && pointerX >= 0 && pointerY >= 0 && pointerX <= width && pointerY <= height

    // Advance the ripples and drop the finished ones.
    let alive = 0
    for (const ripple of ripples) {
      if (now >= ripple.end) continue
      const age = Math.max(0, now - ripple.born)
      const seconds = age / 1000
      const center = GROUP_SPEED * seconds
      const band = RIPPLE_BAND + RIPPLE_BROADEN * seconds
      const envelope = Math.min(1, age / RIPPLE_RISE) * Math.min(1, (ripple.end - now) / RIPPLE_FADE)
      const energy = (1 - age / ripple.life) ** RIPPLE_DAMPING / Math.sqrt(1 + center / RIPPLE_SPREAD)
      const inner = center - band * 2 // beyond two half widths from the packet center the surface is flat
      ripple.center = center
      ripple.band = band
      ripple.travel = PHASE_SPEED * seconds
      ripple.amplitude = Math.min(RIPPLE_PEAK, ripple.gain * envelope * energy * RIPPLE_GAIN)
      ripple.outer = center + band * 2
      ripple.first = ripple.travel + Math.ceil((inner - ripple.travel) / RIPPLE_WAVELENGTH) * RIPPLE_WAVELENGTH
      ripple.inner2 = inner > 0 ? inner * inner : 0
      ripple.outer2 = ripple.outer * ripple.outer
      ripples[alive++] = ripple
    }
    ripples.length = alive

    const targetLens = inside ? 1 : 0
    if (inside && lens < 0.01) {
      lensX = pointerX
      lensY = pointerY
    } else if (inside) {
      const follow = 1 - Math.exp(-step / FOLLOW_EASE)
      lensX += (pointerX - lensX) * follow
      lensY += (pointerY - lensY) * follow
    }
    lens += (targetLens - lens) * (1 - Math.exp(-step / LENS_EASE))
    const cx = width / 2
    const cy = height / 2
    const targetX = inside ? (cx - pointerX) * PARALLAX : 0
    const targetY = inside ? (cy - pointerY) * PARALLAX : 0
    const drift = 1 - Math.exp(-step / SHIFT_EASE)
    shiftX += (targetX - shiftX) * drift
    shiftY += (targetY - shiftY) * drift

    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, width, height)
    const lensOn = lens > 0.01

    // Soft light under the pointer: the nearest layer of depth.
    if (lensOn) {
      ctx.setTransform(ratio, 0, 0, ratio, lensX * ratio, lensY * ratio)
      ctx.globalAlpha = lens
      ctx.fillStyle = ink.glow
      ctx.fillRect(-GLOW_RADIUS, -GLOW_RADIUS, GLOW_RADIUS * 2, GLOW_RADIUS * 2)
    }

    // Crests: a soft halo, then the outer edge lit towards the light and the inner edge lit away from it.
    if (alive > 0) {
      ctx.lineWidth = BODY_WIDTH
      ctx.strokeStyle = ink.tint
      strokeCrests(0, scheme.bodyAlpha)
      ctx.lineWidth = RIM_WIDTH
      ctx.strokeStyle = ink.lit
      strokeCrests(RIM_OFFSET, scheme.rimAlpha)
      ctx.strokeStyle = ink.unlit
      strokeCrests(-RIM_OFFSET, scheme.rimAlpha * 0.8)
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)

    // Dots: fade towards the middle; refracted by wave slopes, brightened on crests and on slopes facing the light.
    heads.fill(-1)
    let count = 0
    const startX = ((cx + shiftX) % SPACING) - SPACING
    const startY = ((cy + shiftY) % SPACING) - SPACING
    const radiusX = width * 0.6
    const radiusY = height * 0.46
    for (let y = startY; y < height + SPACING; y += SPACING) {
      const ey = (y - cy) / radiusY
      for (let x = startX; x < width + SPACING; x += SPACING) {
        const ex = (x - cx) / radiusX
        const visible = Math.min(1, (Math.sqrt(ex * ex + ey * ey) - 0.3) / 0.7)
        if (visible <= 0) continue
        let px = x
        let py = y
        let lift = 0 // light gain: crest focus plus slope shading
        for (const ripple of ripples) {
          const dx = x - ripple.x
          const dy = y - ripple.y
          const square = dx * dx + dy * dy
          if (square > ripple.outer2 || square < ripple.inner2) continue
          const distance = Math.sqrt(square) || 1
          const fall = (distance - ripple.center) / ripple.band
          const envelope = Math.exp(-fall * fall) * ripple.amplitude
          const phase = (distance - ripple.travel) * WAVE_NUMBER
          const slope = -Math.sin(phase) * envelope // radial slope, normalized
          const ux = dx / distance
          const uy = dy / distance
          px += ux * slope * REFRACTION
          py += uy * slope * REFRACTION
          lift += Math.cos(phase) * envelope * 0.9 - slope * (ux * LIGHT_X + uy * LIGHT_Y) * 0.6
        }
        if (lensOn) {
          const dx = x - lensX
          const dy = y - lensY
          if (dx < LENS_REACH && dx > -LENS_REACH && dy < LENS_REACH && dy > -LENS_REACH) {
            const distance = Math.sqrt(dx * dx + dy * dy) || 1
            const fall = distance / LENS_RADIUS
            const bulge = Math.exp(-fall * fall) * lens
            lift += bulge * 0.6
            px += dx / distance * bulge * 5
            py += dy / distance * bulge * 5
          }
        }
        if (lift > 1.6) lift = 1.6
        if (lift < -0.8) lift = -0.8
        const alpha = Math.min(1, scheme.dotAlpha * visible * (lift > 0 ? 1 + lift * 1.5 : 1 + lift * 0.7))
        const level = Math.min(ALPHA_LEVELS - 1, Math.floor(alpha * ALPHA_LEVELS))
        const bucket = (lift > SPARK_LIFT ? ALPHA_LEVELS * 2 : lift > TINT_LIFT ? ALPHA_LEVELS : 0) + level
        const at = count * 3
        dots[at] = px
        dots[at + 1] = py
        dots[at + 2] = DOT_RADIUS * (1 + (lift > 0 ? lift * 0.85 : lift * 0.3))
        next[count] = heads[bucket] ?? -1
        heads[bucket] = count
        count++
      }
    }
    for (let bucket = 0; bucket < BUCKETS; bucket++) {
      let dot = heads[bucket] ?? -1
      if (dot < 0) continue
      ctx.globalAlpha = ((bucket % ALPHA_LEVELS) + 0.5) / ALPHA_LEVELS
      ctx.fillStyle = bucket < ALPHA_LEVELS ? dotColor : bucket < ALPHA_LEVELS * 2 ? ink.tint : ink.spark
      ctx.beginPath()
      for (; dot >= 0; dot = next[dot] ?? -1) {
        const at = dot * 3
        const x = dots[at] ?? 0
        const y = dots[at + 1] ?? 0
        const radius = dots[at + 2] ?? 0
        ctx.moveTo(x + radius, y)
        ctx.arc(x, y, radius, 0, TAU)
      }
      ctx.fill()
    }
    ctx.globalAlpha = 1

    const settling = Math.abs(targetLens - lens) > 0.004 || Math.abs(targetX - shiftX) > 0.05 || Math.abs(targetY - shiftY) > 0.05
      || (inside && (Math.abs(pointerX - lensX) > 0.25 || Math.abs(pointerY - lensY) > 0.25))
    previous = alive > 0 || settling ? now : 0
    if (previous !== 0) schedule()
  }

  function spawn(x: number, y: number, now: number, gain: number, life: number, small: boolean): void {
    ripples.push({
      x, y, born: now, life, gain, small, end: now + life,
      center: 0, travel: 0, band: RIPPLE_BAND, amplitude: 0, first: 0, outer: 0, inner2: 0, outer2: 0,
    })
    // The oldest ripples beyond the limit fade out instead of vanishing.
    let excess = ripples.length - RIPPLE_MAX
    for (const ripple of ripples) {
      if (excess-- <= 0) break
      ripple.end = Math.min(ripple.end, now + RIPPLE_FADE)
    }
    spawnedAt = now
    spotX = x
    spotY = y
    schedule()
  }

  // The cursor has come to rest: start a ripple under it, not along the path that led there.
  function settle(): void {
    dwell = 0
    if (!hasPointer) return
    const x = clientX - left
    const y = clientY - top
    const now = performance.now()
    const latest = ripples.at(-1)
    if (latest !== undefined && latest.small && now - latest.born < BRAKE_MERGE && Math.hypot(x - latest.x, y - latest.y) < BRAKE_NEAR) {
      latest.small = false
      latest.gain = 1
      latest.life = RIPPLE_LIFE
      latest.end = latest.born + RIPPLE_LIFE
      return
    }
    if (Math.hypot(x - spotX, y - spotY) < REST_MOVE) return
    const wait = REST_INTERVAL - (now - spawnedAt)
    if (wait > 0) dwell = window.setTimeout(settle, wait)
    else spawn(x, y, now, 1, RIPPLE_LIFE, false)
  }

  function disarm(): void {
    clearTimeout(dwell)
    dwell = 0
    peak = 0
  }

  // Pointer events record positions, measure speed, and arm the rest timer; layout is read once per frame in paint.
  function onMove(event: PointerEvent): void {
    if (reduced.matches) return
    if (event.target instanceof Element && event.target.closest(CONTROLS) !== null) {
      onLeave()
      return
    }
    const elapsed = event.timeStamp - movedAt
    const travelled = Math.hypot(event.clientX - clientX, event.clientY - clientY)
    const tracked = hasPointer
    hasPointer = true
    clientX = event.clientX
    clientY = event.clientY
    movedAt = event.timeStamp
    const x = clientX - left
    const y = clientY - top
    schedule()
    if (x < 0 || y < 0 || x > width || y > height) {
      disarm()
      return
    }
    if (tracked && elapsed > 0 && elapsed < 100) {
      const speed = travelled / elapsed
      peak = Math.max(speed, peak * Math.exp(-elapsed / BRAKE_MEMORY))
      if (peak >= BRAKE_FAST && speed <= BRAKE_SLOW && speed <= peak * BRAKE_RATIO) {
        peak = 0
        const now = performance.now()
        if (now - spawnedAt >= BRAKE_INTERVAL && Math.hypot(x - spotX, y - spotY) >= BRAKE_MOVE) {
          spawn(x, y, now, BRAKE_GAIN, BRAKE_LIFE, true)
        }
      }
    } else {
      peak = 0
    }
    // Jitter within the slop leaves a pending rest running.
    if (dwell === 0 || Math.hypot(clientX - anchorX, clientY - anchorY) > REST_SLOP) {
      clearTimeout(dwell)
      anchorX = clientX
      anchorY = clientY
      dwell = window.setTimeout(settle, REST_DWELL)
    }
  }

  function onDown(event: PointerEvent): void {
    // Presses on controls (the composer, buttons, menus) belong to the control, not to the water.
    if (reduced.matches || (event.target instanceof Element && event.target.closest(CONTROLS) !== null)) return
    hasPointer = true
    clientX = event.clientX
    clientY = event.clientY
    const x = clientX - left
    const y = clientY - top
    const now = performance.now()
    if (x < 0 || y < 0 || x > width || y > height || now - spawnedAt < CLICK_INTERVAL) return
    spawn(x, y, now, CLICK_GAIN, CLICK_LIFE, false)
  }

  function onLeave(): void {
    hasPointer = false
    disarm()
    schedule()
  }

  function onReduced(): void {
    disarm()
    ripples.length = 0
    lens = 0
    shiftX = 0
    shiftY = 0
    schedule()
  }

  const observer = new ResizeObserver(resize)
  observer.observe(canvas)
  // Theme switches rewrite root attributes or head styles; repaint the settled field in the new scheme.
  const theme = new MutationObserver(onTheme)
  theme.observe(document.documentElement, { attributes: true })
  theme.observe(document.head, { childList: true, subtree: true, characterData: true })
  window.addEventListener('pointermove', onMove, { passive: true })
  window.addEventListener('pointerdown', onDown, { passive: true })
  document.documentElement.addEventListener('pointerleave', onLeave)
  document.addEventListener('visibilitychange', schedule)
  reduced.addEventListener('change', onReduced)
  const rect = canvas.getBoundingClientRect()
  left = rect.left
  top = rect.top
  resize()

  return {
    dispose: () => {
      disposed = true
      clearTimeout(dwell)
      cancelAnimationFrame(frame)
      observer.disconnect()
      theme.disconnect()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerdown', onDown)
      document.documentElement.removeEventListener('pointerleave', onLeave)
      document.removeEventListener('visibilitychange', schedule)
      reduced.removeEventListener('change', onReduced)
    },
  }
}
