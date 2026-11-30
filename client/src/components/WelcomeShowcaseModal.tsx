import { useEffect } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { playClick, playHover } from '../lib/soundEngine'

interface WelcomeShowcaseModalProps {
  isOpen: boolean
  onClose: () => void
}

interface Highlight {
  icon: string
  title: string
  body: string
}

const HIGHLIGHTS: Highlight[] = [
  {
    icon: '⚡',
    title: '3-Tier Neural Engine',
    body: 'Sub-second AI challenges powered by an automatic Groq → Gemini → OpenRouter failover core.',
  },
  {
    icon: '🕹️',
    title: '10-Protocol Arcade',
    body: 'Blend of high-IQ AI duels (Jailbreak, Turing Test, Mind Reader) and unlimited reflex/typing sprints (Overclock, Cyber Sprint).',
  },
  {
    icon: '🏆',
    title: 'Live Global Rankings & Custom Handles',
    body: 'Claim your @username, climb the real-time leaderboard, and unlock VIP perks.',
  },
  {
    icon: '🌌',
    title: 'Private & Quota-Smart',
    body: 'Zero-bloat architecture with local privacy, anti-cheat validation, and instant responsiveness on mobile or desktop.',
  },
]

export function WelcomeShowcaseModal({ isOpen, onClose }: WelcomeShowcaseModalProps) {
  // Lock background scroll + close on Escape while open
  useEffect(() => {
    if (!isOpen) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKey)
    }
  }, [isOpen, onClose])

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Pixelverse system tour"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose()
          }}
        >
          {/* Backdrop */}
          <div className="absolute inset-0 bg-black/80 backdrop-blur-sm" />

          <motion.div
            className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-cyan-400/25 bg-[#0a0e14]/95 p-6 sm:p-8 shadow-[0_0_60px_rgba(0,245,255,0.15)]"
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
            {/* Close */}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close system tour"
              className="absolute right-4 top-4 text-white/40 hover:text-white text-sm transition cursor-pointer"
            >
              ✕
            </button>

            {/* Header */}
            <div className="flex flex-col items-start gap-2 mb-6 pr-8">
              <span className="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-[0.25em] text-cyan-300 border border-cyan-400/30 bg-cyan-400/10 px-2.5 py-1 rounded-full">
                SYSTEM BOOT // PIXELVERSE v2.5
              </span>
              <h2 className="neon-title text-2xl sm:text-3xl font-black tracking-tight leading-tight">
                WELCOME TO THE CYBER-ARCADE
              </h2>
            </div>

            {/* Highlights */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {HIGHLIGHTS.map((item) => (
                <div
                  key={item.title}
                  className="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 flex flex-col gap-2 transition hover:border-cyan-400/30 hover:bg-cyan-400/[0.04]"
                >
                  <div className="w-10 h-10 rounded-lg flex items-center justify-center text-xl bg-cyan-400/10 border border-cyan-400/20">
                    {item.icon}
                  </div>
                  <h3 className="text-sm font-bold text-white tracking-tight leading-snug">
                    {item.title}
                  </h3>
                  <p className="text-[13px] text-white/55 leading-relaxed">{item.body}</p>
                </div>
              ))}
            </div>

            {/* Origin tag */}
            <p className="mt-6 text-center text-[11px] font-mono italic text-white/35 leading-relaxed">
              Engineered solo from scratch by a 15-year-old developer — launched on his birthday.
            </p>

            {/* CTA */}
            <button
              type="button"
              onClick={() => {
                playClick()
                onClose()
              }}
              onMouseEnter={playHover}
              className="mt-5 w-full rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-4 py-3 font-mono text-xs font-bold uppercase tracking-[0.15em] text-emerald-300 transition hover:bg-emerald-400/20 cursor-pointer"
            >
              [ ENTER PIXELVERSE → ]
            </button>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export default WelcomeShowcaseModal
