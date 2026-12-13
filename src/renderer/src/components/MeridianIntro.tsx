import { useId, useLayoutEffect, useRef } from 'react'
import './MeridianIntro.css'

// The scene uses a normalized timeline. Actual playback follows the first usable map frame.
const duration = 3400
const horizon = 1560
const maxLoadingMs = 8000
const profiles = [
  [[0,375], [80,356], [158,395], [255,344], [315,390], [411,407], [474,453], [522,441], [630,498], [710,506], [809,431], [840,442], [944,373], [977,390], [1080,341], [1158,387], [1280,327]],
  [[0,312], [94,344], [238,431], [315,420], [355,448], [433,441], [575,493], [682,519], [738,487], [796,478], [914,433], [960,443], [1115,379], [1280,418]],
  [[0,438], [125,405], [250,481], [308,470], [428,521], [587,515], [690,538], [831,502], [890,461], [980,466], [1110,399], [1280,358]],
  [[0,391], [112,464], [186,484], [257,518], [415,530], [508,552], [660,566], [796,554], [923,504], [1034,480], [1192,429], [1280,435]],
  [[0,536], [107,491], [246,566], [331,571], [460,608], [628,613], [788,597], [900,557], [967,550], [1034,512], [1118,501], [1280,434]],
  [[0,505], [135,582], [262,608], [413,678], [568,694], [809,668], [983,627], [1100,588], [1280,581]],
  [[0,607], [114,637], [259,710], [343,723], [495,802], [560,850], [877,789], [1020,730], [1151,676], [1280,621]]]
const coast = 'cubic-bezier(.2,.8,.2,1)'
const accelerate = 'cubic-bezier(.52,.04,.36,1)'
const curves = [
  [660,520, 653,523, 650,526],
  [640,537, 700,535, 700,545],
  [700,560, 606,551, 594,566],
  [577,590, 726,578, 728,599],
  [731,631, 504,608, 490,641],
  [468,693, 773,672, 808,715],
  [853,770, 544,761, 544,829]
]
const course = 'M672 518 C' + curves.flat().join(' ')

function roadEdges() {
  const left: string[] = [], right: string[] = []
  let startX = 672, startY = 518
  for (const [a, b, c, d, endX, endY] of curves) {
    for (let i = 0; i <= 48; i++) {
      const t = i / 48, u = 1 - t
      const value = (p: number, q: number, r: number, s: number) =>
        u ** 3 * p + 3 * u * u * t * q + 3 * u * t * t * r + t ** 3 * s
      const tangent = (p: number, q: number, r: number, s: number) =>
        u * u * (q - p) + 2 * u * t * (r - q) + t * t * (s - r)
      const x = value(startX, a, c, endX), y = value(startY, b, d, endY)
      const dx = tangent(startX, a, c, endX), dy = tangent(startY, b, d, endY)
      const scale = (1.15 + (y - 518) * .021) / Math.hypot(dx, dy)
      const edge = (offset: number) => (x - dy * offset).toFixed(2) + ' ' + (y + dx * offset).toFixed(2)
      left.push(edge(scale))
      right.push(edge(-scale))
    }
    startX = endX
    startY = endY
  }
  return 'M' + left.concat(right.reverse()).join('L') + 'Z'
}

function landscape() {
  let seed = 9473
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296)
  const stars = Array.from({ length: 160 }, () => {
    const x = 1280 * random(), y = 470 * random()
    return Math.abs(x - 640) > 165 || y < 75
      ? `M${x.toFixed(1)} ${y.toFixed(1)}h${(1.6 * random()).toFixed(1)}` : ''
  }).join('')
  const ridges = profiles.map((shape, k) => {
    const line: number[][] = []
    function divide(a: number[], b: number[]) {
      const width = b[0] - a[0]
      if (width < 3) { line.push(a); return }
      const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + (random() - .5) * Math.pow(width, .74) * (k < 3 ? .85 : .34)]
      divide(a, middle)
      divide(middle, b)
    }
    shape.slice(1).forEach((point, index) => divide(shape[index], point))
    line.push(shape[shape.length - 1])
    let d = 'M0 900'
    for (const [x, y] of line) {
      d += `L${x} ${y.toFixed(1)}`
      if (k > 2 && Math.abs(x - 670) > 150 && random() > .2) {
        const size = (k - 2) * random() * 1.42
        d += `l${(.28 * size).toFixed(1)} -${size.toFixed(1)} ${(.28 * size).toFixed(1)} ${size.toFixed(1)}`
      }
    }
    d += 'V900Z'
    if (k >= 5) {
      for (let i = 0; i < 165; i++) {
        const [x, y] = line[Math.floor(random() * line.length)]
        if (Math.abs(x - 655) < (k === 5 ? 290 : 244)) continue
        const h = (k === 6 ? 8 : 2) + random() * (k === 6 ? 58 : 19)
        for (const [top, w] of [[.91, .104], [.72, .147], [.51, .196], [.32, .224]]) {
          const width = w * h, height = .43 * h
          d += `M${x} ${(y - h * top).toFixed(1)}l${width.toFixed(1)} ${height.toFixed(1)}h-${(width * 2).toFixed(1)}Z`
        }
      }
    }
    return d
  })
  return { stars, ridges, edges: roadEdges() }
}

let terrain: ReturnType<typeof landscape> | undefined

function animateScene(root: HTMLDivElement) {
  const animations: Animation[] = []
  const animate = (target: Element, frames: Keyframe[]) => {
    animations.push(target.animate(frames, { duration, fill: 'both' }))
  }
  const at = (ms: number, values: Keyframe, easing = 'linear') => ({ ...values, easing, offset: ms / duration })
  const find = (part: string) => root.querySelector('.mi-' + part)!
  for (const [index, part] of ['name', 'zh'].entries()) {
    const start = 80 + index * 100
    animate(find(part), [
      at(0, { opacity: 0, transform: 'translateY(12px) scale(.97)' }),
      at(start, { opacity: 0, transform: 'translateY(12px) scale(.97)' }, coast),
      at(start + 530, { opacity: 1, transform: 'none' }),
      at(1640 + index * 55, { opacity: 1, transform: 'none' }, 'ease-in-out'),
      at(2320 + index * 55, { opacity: 0, transform: 'translateY(-22px) scale(.98)' }),
      at(duration, { opacity: 0, transform: 'translateY(-22px) scale(.98)' })
    ])
  }
  root.querySelectorAll('.mi-ridge').forEach((ridge, index) => {
    const depth = index / 6
    const drift = (zoom: number, drop: number) => `translateY(${drop}%) scale(${1 + zoom}, ${1 + zoom * .34})`
    animate(ridge, [
      at(0, { transform: drift(0, 0) }, 'ease-in'),
      at(1140 - depth * 440, { transform: drift(.012 + depth * .039, depth * .24) }, 'cubic-bezier(.46,.12,.49,1)'),
      at(3380 - depth * 240, { transform: drift(.38 + depth * 1.28, 10 + depth * 14) }),
      at(duration, { transform: drift(.38 + depth * 1.28, 10 + depth * 14) })
    ])
  })
  animate(find('sun'), [
    at(0, { transform: 'translateY(1.8vh)' }, coast),
    at(1540, { transform: 'translateY(-1.2vh)' }, 'ease-in-out'),
    at(duration, { transform: 'translateY(-2.9vh)' })
  ])
  animate(find('road'), [
    at(0, { strokeDashoffset: 1 }),
    at(260, { strokeDashoffset: 1 }, 'cubic-bezier(.4,.1,.27,1)'),
    at(2140, { strokeDashoffset: 0 }),
    at(duration, { strokeDashoffset: 0 })
  ])
  animate(find('route'), [
    at(0, { transform: 'scale(1)', opacity: 1 }, 'ease-in'),
    at(1420, { transform: 'scale(1.085)', opacity: 1 }, accelerate),
    at(2550, { transform: 'scale(1.63)', opacity: .76 }, 'ease-in-out'),
    at(3080, { transform: 'scale(2.26)', opacity: 0 }),
    at(duration, { transform: 'scale(2.26)', opacity: 0 })
  ])
  animate(root, [
    at(0, { '--mi-reveal': '0%' }),
    at(horizon, { '--mi-reveal': '0%' }, 'cubic-bezier(.44,0,.68,1)'),
    at(duration, { '--mi-reveal': '142%' })
  ])
  for (const animation of animations) animation.pause()
  return animations
}

export function MeridianIntro({ ready, onFinish }: { ready: boolean; onFinish: () => void }) {
  const container = useRef<HTMLDivElement>(null)
  const reveal = useRef<(() => void) | null>(null)
  const id = useId().replaceAll(':', '')
  const scene = (terrain ??= landscape())
  useLayoutEffect(() => {
    const root = container.current!
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let ended = false
    const finish = () => {
      if (ended) return
      ended = true
      onFinish()
    }
    if (reduced.matches) {
      queueMicrotask(finish)
      return () => { ended = true }
    }
    const skip = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || (e.target === root && (e.key === 'Enter' || e.key === ' '))) {
        e.preventDefault()
        e.stopPropagation()
        finish()
      }
    }
    const animations = animateScene(root)
    const last = animations[animations.length - 1]
    const started = performance.now()
    let frame = 0
    let releaseTimer = 0
    // Approach the valley without ever revealing a half-built workspace.
    const approach = () => {
      const elapsed = performance.now() - started
      const progress = horizon * (1 - Math.pow(1 + elapsed / 1100, -3))
      for (const animation of animations) animation.currentTime = progress
      frame = requestAnimationFrame(approach)
    }
    approach()
    const showMap = () => {
      if (ended || !reveal.current) return
      reveal.current = null
      cancelAnimationFrame(frame)
      root.inert = true
      window.removeEventListener('keydown', skip, true)
      const exitMs = Math.min(320, 200 + (performance.now() - started) * .08)
      const position = Number(last.currentTime)
      const speed = (duration - position) / exitMs
      const now = document.timeline.currentTime
      for (const animation of animations) {
        animation.playbackRate = speed
        animation.play()
        if (now != null) animation.startTime = Number(now) - position / speed
      }
      // A minimized or occluded window may not produce another compositor frame.
      releaseTimer = window.setTimeout(finish, exitMs)
      last.onfinish = finish
    }
    reveal.current = showMap
    const watchdog = window.setTimeout(showMap, maxLoadingMs)
    reduced.addEventListener('change', finish)
    window.addEventListener('keydown', skip, true)
    root.addEventListener('click', finish)
    return () => {
      ended = true
      root.inert = false
      reveal.current = null
      cancelAnimationFrame(frame)
      window.clearTimeout(watchdog)
      window.clearTimeout(releaseTimer)
      last.onfinish = null
      animations.forEach(animation => animation.cancel())
      reduced.removeEventListener('change', finish)
      window.removeEventListener('keydown', skip, true)
      root.removeEventListener('click', finish)
    }
  }, [onFinish])
  useLayoutEffect(() => {
    if (ready) reveal.current?.()
  }, [ready])

  const range = (first: number, end: number) => scene.ridges.slice(first, end).map((d, i) =>
    <svg className="mi-ridge" viewBox="0 280 1280 520" preserveAspectRatio="none" key={first + i}>
      <path fill={`var(--mi-color${first + i})`} d={d}/>
    </svg>)
  return (
    <div className="meridian-intro" data-testid="meridian-intro" role="button" tabIndex={0} aria-label="跳过开屏动画" ref={container}>
      <div className="mi-art" aria-hidden="true">
        <svg className="mi-stars" viewBox="0 0 1280 800" preserveAspectRatio="none">
          <path d={scene.stars} stroke="#defdf0" strokeWidth={1.4} strokeLinecap="round"/>
        </svg>
        <div className="mi-sun"/>
        {range(0, 6)}
        <svg className="mi-route" viewBox="0 0 1280 800" preserveAspectRatio="none">
          <defs>
            <clipPath id={id + 'edges'}><path d={scene.edges}/></clipPath>
            <linearGradient id={id + 'trail'} x2="0%" y2="100%">
              <stop stopColor="var(--mi-path)"/><stop offset="1" stopColor="var(--mi-road)"/>
            </linearGradient>
          </defs>
          <path d={course} className="mi-road" pathLength={1} strokeDasharray="1 1" stroke={`url(#${id}trail)`}
            clipPath={`url(#${id}edges)`} fill="none" strokeWidth={16}/>
        </svg>
        {range(6, 7)}
      </div>
      <div className="mi-brand">
        <div className="mi-name">Meridian</div>
        <div className="mi-zh"><span>子午线</span></div>
      </div>
    </div>
  )
}
