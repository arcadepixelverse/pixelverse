import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import {
  getGameBriefing,
  isBriefingSkipped,
  setBriefingSkipped,
  type GameCostType,
} from '../data/gameBriefings'
import { playClick, playError, playHover } from '../lib/soundEngine'

type LaunchStep = 'briefing' | 'confirm'

export interface GameLaunchModalProps {
  gameId: string
  gameTitle: string
  gameIcon: string
  href: string
  costType: GameCostType
  isVip: boolean
  isOwner: boolean
  remainingOrbs: number
  dailyLimit: number
  /** 'briefing' shows the how-to-play guide first; 'confirm' jumps straight to the Orb gate. */
  startAt?: LaunchStep
  onLaunch: (href: string) => void
  onClose: () => void
}

/**
 * Unified 2-step launch gate.
 *  Step 1 — Mission Briefing: how-to-play + "skip next time" preference.
 *  Step 2 — Orb Confirmation Gate (ORB games only): spend 1 orb to launch.
 *
 * UNLIMITED games launch directly from Step 1; ORB games transition to Step 2
 * inside the same modal without ever closing it.
 */
export function GameLaunchModal({
  gameId,
  gameTitle,
  gameIcon,
  href,
  costType,
  isVip,
  isOwner,
  remainingOrbs,
  dailyLimit,
  startAt = 'briefing',
  onLaunch,
  onClose,
}: GameLaunchModalProps) {
  const briefing = getGameBriefing(gameId)

  const [step, setStep] = useState<LaunchStep>(startAt)
  const [skipChecked, setSkipChecked] = useState<boolean>(() => isBriefingSkipped(gameId))
  const [typed, setTyped] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const depleted = !isOwner && remainingOrbs <= 0
  const confirmed = typed.trim().toLowerCase() === 'yes'
  const canInstant = isVip || isOwner
  const isOrb = costType === 'ORB'

  const handleProceed = useCallback(() => {
    if (submitting) return
    if (isOrb) {
      playClick()
      setStep('confirm')
      return
    }
    setSubmitting(true)
    playClick()
    onLaunch(href)
  }, [submitting, isOrb, href, onLaunch])

  const handleLaunch = useCallback(() => {
    if (depleted || submitting) return
    if (!canInstant && !confirmed) {
      playError()
      return
    }
    setSubmitting(true)
    playClick()
    onLaunch(href)
  }, [depleted, submitting, canInstant, confirmed, href, onLaunch])

  // Lock background scroll; Escape closes; Enter advances the briefing.
  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
        return
      }
      if (e.key === 'Enter' && step === 'briefing' && !submitting) {
        const target = e.target as HTMLElement | null
        if (target && target.tagName === 'TEXTAREA') return
        e.preventDefault()
        handleProceed()
      }
    }

    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose, step, submitting, handleProceed])

  // Autofocus the confirmation field when entering Step 2.
  useEffect(() => {
    if (step !== 'confirm') return
    const t = window.setTimeout(() => inputRef.current?.focus(), 60)
    return () => window.clearTimeout(t)
  }, [step])

  const toggleSkip = () => {
    const next = !skipChecked
    setSkipChecked(next)
    setBriefingSkipped(gameId, next)
    playClick()
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`${step === 'briefing' ? 'Mission briefing' : 'Launch confirmation'} for ${gameTitle}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/80 backdrop-blur-sm" />

      <div className="relative w-full max-w-md max-h-[92vh] overflow-y-auto rounded-2xl border border-cyan-400/25 bg-[#0a0e14]/95 p-5 sm:p-7 shadow-[0_0_60px_rgba(0,245,255,0.15)]">
        {/* Header */}
        <div className="flex items-center gap-3.5 mb-4">
          <div className="w-14 h-14 rounded-xl flex items-center justify-center text-3xl bg-cyan-400/10 border border-cyan-400/20 flex-shrink-0">
            {gameIcon}
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-mono uppercase tracking-[0.25em] text-cyan-300/70">
              {step === 'briefing' ? 'MISSION BRIEFING' : 'ORB SPEND CONFIRMATION'}
            </p>
            <h2 className="text-lg font-black text-white tracking-tight truncate">{gameTitle}</h2>
          </div>
        </div>

        <AnimatePresence mode="wait" initial={false}>
          {step === 'briefing' ? (
            <motion.div
              key="briefing"
              initial={{ opacity: 0, x: -12 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -12 }}
              transition={{ duration: 0.18, ease: 'easeOut' }}
              className="space-y-4"
            >
              {briefing?.tagline && (
                <p className="text-sm italic text-cyan-100/70 leading-snug">{briefing.tagline}</p>
              )}

              {/* Cost badge */}
              <span
                className={`inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider px-2.5 py-1 rounded-full border ${
                  isOrb
                    ? 'border-amber-400/40 text-amber-300 bg-amber-400/10'
                    : 'border-emerald-400/40 text-emerald-300 bg-emerald-400/10'
                }`}
              >
                {isOrb ? '◈ 1 ORB' : '∞ UNLIMITED FREE PLAY'}
              </span>

              {/* How to play */}
              <div className="rounded-lg border border-white/10 bg-white/[0.03] p-4">
                <p className="text-[10px] font-mono uppercase tracking-[0.25em] text-cyan-300/70 mb-3">
                  HOW TO PLAY
                </p>
                <ul className="space-y-2.5">
                  {(briefing?.howToPlay ?? []).map((line, i) => (
                    <li
                      key={i}
                      className="flex gap-2.5 text-[13px] font-mono text-white/75 leading-relaxed"
                    >
                      <span className="flex-shrink-0 text-cyan-400/80 font-bold">
                        {String(i + 1).padStart(2, '0')}▸
                      </span>
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Skip preference */}
              <label className="flex items-center gap-2.5 cursor-pointer select-none group">
                <input
                  type="checkbox"
                  checked={skipChecked}
                  onChange={toggleSkip}
                  className="w-4 h-4 accent-cyan-400 cursor-pointer"
                />
                <span className="text-[11px] font-mono text-white/50 group-hover:text-white/80 transition">
                  Skip briefing next time for this game
                </span>
              </label>

              <div className="flex flex-col gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={handleProceed}
                  disabled={submitting}
                  onMouseEnter={playHover}
                  className={`w-full rounded-lg border px-4 py-3 font-mono text-xs font-bold uppercase tracking-[0.15em] transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                    isOrb
                      ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300 hover:bg-emerald-400/20'
                      : 'border-cyan-400/30 bg-cyan-400/10 text-cyan-300 hover:bg-cyan-400/20'
                  }`}
                >
                  {submitting ? 'LAUNCHING…' : '[ NEXT // PROCEED → ]'}
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  disabled={submitting}
                  className="w-full rounded-lg px-4 py-2 font-mono text-[10px] uppercase tracking-[0.2em] text-white/40 hover:text-white/70 transition cursor-pointer"
                >
                  [ CANCEL — ESC ]
                </button>
              </div>
            </motion.div>
          ) : (
            <motion.div
              key="confirm"
              initial={{ opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 12 }}
              transition={{ duration: 0.18, ease: 'easeOut' }}
              className="space-y-4"
            >
              <p className="text-sm font-mono text-white/70 leading-relaxed">
                ARE YOU SURE YOU WANT TO USE{' '}
                <span className="text-cyan-300 font-bold">1 ORB</span> TO PLAY{' '}
                <span className="text-white font-bold uppercase">{gameTitle}</span>?
              </p>

              {/* Live balance readout */}
              <div
                className={`rounded-lg border px-4 py-3 font-mono text-xs tracking-wider ${
                  depleted
                    ? 'border-red-500/40 bg-red-500/10 text-red-300'
                    : 'border-white/10 bg-white/[0.03] text-white/70'
                }`}
              >
                {isOwner ? (
                  <span className="font-bold text-amber-300">∞ OWNER ACCESS // UNLIMITED</span>
                ) : depleted ? (
                  <span className="font-bold">DEPLETED // RECHARGES AT 00:00 UTC</span>
                ) : (
                  <>
                    CURRENT BALANCE:{' '}
                    <span className={isVip ? 'text-amber-300 font-bold' : 'text-cyan-300 font-bold'}>
                      {remainingOrbs} / {dailyLimit} ORBS
                    </span>
                  </>
                )}
              </div>

              {/* Back to briefing */}
              <button
                type="button"
                onClick={() => {
                  playClick()
                  setStep('briefing')
                }}
                disabled={submitting}
                className="inline-flex items-center gap-1 text-[10px] font-mono uppercase tracking-[0.2em] text-cyan-300/60 hover:text-cyan-300 transition cursor-pointer disabled:opacity-40"
              >
                [ ← BACK TO BRIEFING ]
              </button>

              {/* YES confirmation input */}
              <div>
                <label className="block mb-2 text-[10px] font-mono uppercase tracking-[0.2em] text-white/40">
                  TYPE &quot;YES&quot; TO CONFIRM
                </label>
                <input
                  ref={inputRef}
                  type="text"
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      (canInstant || confirmed) &&
                      !depleted &&
                      !submitting
                    ) {
                      handleLaunch()
                    }
                  }}
                  placeholder='TYPE "YES"'
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-lg border border-white/15 bg-black/50 px-4 py-3 font-mono text-sm tracking-[0.3em] text-white placeholder-white/20 outline-none focus:border-cyan-400/60 focus:ring-1 focus:ring-cyan-400/30 uppercase"
                />
              </div>

              {/* Actions */}
              <div className="flex flex-col gap-2.5">
                {canInstant && (
                  <button
                    type="button"
                    onClick={handleLaunch}
                    disabled={depleted || submitting}
                    className="w-full rounded-lg border border-amber-400/40 bg-gradient-to-r from-amber-400/15 to-yellow-500/10 px-4 py-3 font-mono text-xs font-bold uppercase tracking-[0.15em] text-amber-300 transition hover:from-amber-400/25 hover:to-yellow-500/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {submitting
                      ? 'LAUNCHING…'
                      : isOwner
                      ? '⚡ INSTANT LAUNCH // ∞ OWNER ACCESS'
                      : '⚡ INSTANT LAUNCH'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleLaunch}
                  disabled={depleted || submitting || (!canInstant && !confirmed)}
                  className={`w-full rounded-lg border px-4 py-3 font-mono text-xs font-bold uppercase tracking-[0.15em] transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                    canInstant
                      ? 'border-cyan-400/30 bg-cyan-400/10 text-cyan-300 hover:bg-cyan-400/20'
                      : 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300 hover:bg-emerald-400/20'
                  }`}
                >
                  {submitting
                    ? 'CONSUMING ORB…'
                    : depleted
                    ? 'NO ORBS REMAINING'
                    : 'CONSUME 1 ORB & LAUNCH'}
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  disabled={submitting}
                  className="w-full rounded-lg px-4 py-2 font-mono text-[10px] uppercase tracking-[0.2em] text-white/40 hover:text-white/70 transition cursor-pointer"
                >
                  [ CANCEL — ESC ]
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}

export default GameLaunchModal
