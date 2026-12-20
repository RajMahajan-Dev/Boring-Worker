import { useRef } from 'react'
import './AnimatedThemeToggler.css'

// Magic UI AnimatedThemeToggler equivalent for plain CSS (no Tailwind/shadcn):
// sun/moon morph button + circular reveal via View Transitions API, with fallback.
export default function AnimatedThemeToggler({ theme = 'dark', onToggle }) {
  const ref = useRef(null)
  const isDark = theme === 'dark'

  const handleClick = () => {
    const next = isDark ? 'light' : 'dark'
    const apply = () => onToggle?.(next)
    if (!document.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      apply()
      return
    }
    const rect = ref.current?.getBoundingClientRect()
    const x = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
    const y = rect ? rect.top + rect.height / 2 : window.innerHeight / 2
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))
    const transition = document.startViewTransition(apply)
    transition.ready.then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 650, easing: 'ease-in-out', pseudoElement: '::view-transition-new(root)' }
      )
    }).catch(() => {})
  }

  return (
    <button ref={ref} type="button" className="animated-theme-toggler" onClick={handleClick}
      aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      aria-pressed={!isDark} title={isDark ? 'Light theme' : 'Dark theme'}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <circle className="att-sun-core" cx="12" cy="12" r="4" />
        <g className="att-rays">
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </g>
        <path className="att-moon" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" fill="currentColor" stroke="none" />
      </svg>
    </button>
  )
}
