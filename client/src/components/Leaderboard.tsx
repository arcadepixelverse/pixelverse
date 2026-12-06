import { useState, useEffect } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { apiFetch } from '../lib/apiClient'
import { useAuth } from '../context/AuthContext'
import { LoadingOrb } from './LoadingOrb'

export interface LeaderboardEntry {
  id?: string
  rank: number
  display_name?: string
  email_prefix: string
  score: number
  is_vip?: boolean
  is_owner?: boolean
}

export type LeaderboardGame =
  | 'higher-lower'
  | 'turing-test'
  | 'cyber-sprint'
  | 'signal-sync'
  | 'overclock'

interface LeaderboardProps {
  isOpen: boolean
  onClose: () => void
}

const TABS: { id: LeaderboardGame; label: string; icon: string }[] = [
  { id: 'higher-lower', label: 'Higher / Lower', icon: '📈' },
  { id: 'turing-test', label: 'Turing Test', icon: '🤖' },
  { id: 'cyber-sprint', label: 'Cyber Sprint', icon: '⚡' },
  { id: 'signal-sync', label: 'Signal Sync', icon: '〰️' },
  { id: 'overclock', label: 'Overclock', icon: '🔥' },
]

export function Leaderboard({ isOpen, onClose }: LeaderboardProps) {
  const { isOwner } = useAuth()
  const [activeTab, setActiveTab] = useState<LeaderboardGame>('higher-lower')
  const [scores, setScores] = useState<LeaderboardEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Bumped by "Retry Connection" so the fetch effect re-runs for the same tab
  const [reloadKey, setReloadKey] = useState(0)

  // Fetch only when modal is open and on activeTab change
  useEffect(() => {
    if (!isOpen) return

    let isMounted = true
    const fetchScores = async () => {
      setLoading(true)
      setError(null)
      try {
        const res = await apiFetch(`/api/leaderboard/${activeTab}`)
        if (!res.ok) {
          throw new Error(`Server returned HTTP ${res.status}`)
        }
        const data = await res.json()
        if (isMounted) {
          setScores(Array.isArray(data) ? data : [])
        }
      } catch (err: any) {
        if (isMounted) {
          console.warn('[Leaderboard] Fetch error:', err)
          setError(err?.message || 'Failed to fetch leaderboard')
        }
      } finally {
        if (isMounted) {
          setLoading(false)
        }
      }
    }

    fetchScores()

    return () => {
      isMounted = false
    }
  }, [isOpen, activeTab, reloadKey])

  const handleDeleteScore = async (entryId?: string) => {
    if (!entryId) return
    if (!window.confirm('Delete this score permanently from the leaderboard?')) return
    setDeletingId(entryId)
    try {
      const res = await apiFetch(`/api/admin/leaderboard/${entryId}`, {
        method: 'DELETE',
      })
      if (!res.ok) throw new Error('Failed to delete score')
      setScores((prev) => prev.filter((s) => s.id !== entryId))
    } catch (err) {
      console.error('[Leaderboard] Delete error:', err)
      alert('Could not delete score.')
    } finally {
      setDeletingId(null)
    }
  }

  // Close on Escape key + lock background scroll while open
  useEffect(() => {
    if (!isOpen) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, onClose])

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          {/* Backdrop */}
          <motion.div
            className="absolute inset-0 bg-black/75 backdrop-blur-md"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
          />

          {/* Modal Container */}
          <motion.div
            role="dialog"
            aria-modal="true"
            className="relative w-full max-w-lg rounded-2xl overflow-hidden border border-cyan-500/30 bg-[#0c0d14]/90 backdrop-blur-2xl shadow-[0_0_50px_rgba(0,245,255,0.18)] z-10 flex flex-col max-h-[85vh]"
            initial={{ opacity: 0, scale: 0.94, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.94, y: 16 }}
            transition={{ type: 'spring', damping: 25, stiffness: 300 }}
          >
            {/* Header */}
            <div className="px-4 sm:px-6 pt-5 sm:pt-6 pb-4 border-b border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-cyan-500/10 border border-cyan-500/30 flex items-center justify-center text-xl shadow-[0_0_15px_rgba(0,245,255,0.2)]">
                  🏆
                </div>
                <div>
                  <h2 className="text-lg font-black tracking-wider uppercase text-white flex items-center gap-2">
                    Global Hall of Fame
                  </h2>
                  <div className="flex items-center gap-2 mt-0.5">
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    <span className="text-[10px] font-mono tracking-widest uppercase text-white/50">
                      Cached for 5m • Realtime Upserts
                    </span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-white/60 hover:text-white flex items-center justify-center text-sm transition-all cursor-pointer"
                aria-label="Close Leaderboard"
              >
                ✕
              </button>
            </div>

            {/* Game Selector Tabs */}
            <div className="px-4 sm:px-6 pt-4 pb-2 flex gap-2 border-b border-white/5 bg-white/[0.02] overflow-x-auto whitespace-nowrap scrollbar-none">
              {TABS.map((tab) => {
                const isActive = activeTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`relative flex-shrink-0 py-2.5 px-3.5 rounded-xl text-xs font-bold uppercase tracking-wider transition-all flex items-center justify-center gap-1.5 cursor-pointer select-none ${
                      isActive
                        ? 'text-cyan-300 bg-cyan-500/15 border border-cyan-500/40 shadow-[0_0_15px_rgba(0,245,255,0.15)]'
                        : 'text-white/40 hover:text-white/70 bg-transparent border border-transparent'
                    }`}
                  >
                    <span>{tab.icon}</span>
                    <span>{tab.label}</span>
                  </button>
                )
              })}
            </div>

            {/* Content List */}
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-2">
              {loading ? (
                <div className="py-16 flex flex-col items-center justify-center gap-3">
                  <LoadingOrb size={48} color="#00F5FF" />
                  <p className="text-xs font-mono tracking-widest text-cyan-400/70 uppercase animate-pulse">
                    Querying Satellite Leaderboard...
                  </p>
                </div>
              ) : error ? (
                <div className="py-12 px-4 text-center">
                  <p className="text-sm text-rose-400 font-mono mb-2">⚠️ {error}</p>
                  <button
                    type="button"
                    onClick={() => setReloadKey((k) => k + 1)}
                    className="text-xs font-mono text-cyan-400 hover:underline uppercase"
                  >
                    Retry Connection
                  </button>
                </div>
              ) : scores.length === 0 ? (
                <div className="py-16 text-center text-white/40">
                  <div className="text-3xl mb-2">🎯</div>
                  <p className="text-sm font-medium text-white/60">No scores recorded yet</p>
                  <p className="text-xs font-mono mt-1 text-white/40">
                    Play a round and claim the rank #1 position!
                  </p>
                </div>
              ) : (
                <motion.div
                  initial="hidden"
                  animate="visible"
                  variants={{
                    visible: { transition: { staggerChildren: 0.04 } },
                    hidden: {},
                  }}
                  className="space-y-2"
                >
                  {scores.map((entry) => {
                    const isTop1 = entry.rank === 1
                    const isTop2 = entry.rank === 2
                    const isTop3 = entry.rank === 3
                    const displayName = entry.display_name || entry.email_prefix

                    const badgeColor = isTop1
                      ? 'text-amber-400 border-amber-400/40 bg-amber-400/10'
                      : isTop2
                      ? 'text-cyan-300 border-cyan-400/40 bg-cyan-400/10'
                      : isTop3
                      ? 'text-orange-400 border-orange-400/40 bg-orange-400/10'
                      : 'text-white/40 border-white/10 bg-white/5'

                    return (
                      <motion.div
                        key={`${entry.rank}-${displayName}-${entry.score}`}
                        variants={{
                          hidden: { opacity: 0, y: 10 },
                          visible: { opacity: 1, y: 0 },
                        }}
                        className={`flex items-center justify-between px-4 py-3 rounded-xl border transition-all ${
                          entry.is_owner
                            ? 'bg-gradient-to-r from-red-950/25 via-amber-950/20 to-yellow-950/20 border-amber-400/50 shadow-[0_0_20px_rgba(245,197,24,0.18)]'
                            : entry.is_vip
                            ? 'bg-amber-400/[0.06] border-amber-400/25 shadow-[0_0_16px_rgba(245,197,24,0.08)]'
                            : isTop1
                            ? 'bg-amber-400/[0.07] border-amber-400/30 shadow-[0_0_20px_rgba(251,191,36,0.12)]'
                            : isTop2
                            ? 'bg-cyan-400/[0.05] border-cyan-400/25'
                            : isTop3
                            ? 'bg-orange-400/[0.05] border-orange-400/25'
                            : 'bg-white/[0.02] border-white/5 hover:border-white/10'
                        }`}
                      >
                        {/* Rank + User */}
                        <div className="flex items-center gap-3">
                          <span
                            className={`w-7 h-7 rounded-lg border flex items-center justify-center font-mono font-bold text-xs ${
                              entry.is_owner ? 'text-amber-300 border-amber-400/60 bg-amber-400/20' : badgeColor
                            }`}
                          >
                            {isTop1 ? '🥇' : isTop2 ? '🥈' : isTop3 ? '🥉' : `#${entry.rank}`}
                          </span>
                          <div className="flex flex-col">
                            <span className="text-sm font-semibold tracking-wide text-white flex items-center gap-1.5 flex-wrap">
                              {displayName}
                              {entry.is_owner ? (
                                <span
                                  className="text-[8px] font-mono font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border border-amber-400/60 bg-amber-400/20 text-amber-300 shadow-[0_0_10px_rgba(245,197,24,0.4)]"
                                  title="Supreme Platform Owner"
                                >
                                  👑 SUPREME OWNER
                                </span>
                              ) : entry.is_vip ? (
                                <span
                                  className="text-[8px] font-mono font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border border-amber-400/50 bg-amber-400/15 text-amber-300 shadow-[0_0_8px_rgba(245,197,24,0.3)]"
                                  title="VIP Member"
                                >
                                  ★ VIP
                                </span>
                              ) : null}
                            </span>
                            <span className="text-[10px] font-mono uppercase text-white/30 tracking-wider">
                              Player
                            </span>
                          </div>
                        </div>

                        {/* Score + Owner Moderation */}
                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <span
                              className={`text-base font-black font-mono tracking-tight ${
                                entry.is_owner || isTop1 ? 'text-amber-300' : 'text-cyan-400'
                              }`}
                            >
                              {entry.score}
                            </span>
                            <span className="block text-[10px] uppercase font-mono text-white/40 tracking-wider">
                              PTS
                            </span>
                          </div>

                          {/* Supreme Owner 1-click delete */}
                          {isOwner && entry.id && (
                            <button
                              type="button"
                              onClick={() => handleDeleteScore(entry.id)}
                              disabled={deletingId === entry.id}
                              className="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/30 text-rose-400 border border-rose-500/40 text-[10px] font-mono font-bold tracking-wider transition cursor-pointer disabled:opacity-50"
                              title="Delete fraudulent score (Owner Moderation)"
                            >
                              {deletingId === entry.id ? '...' : '🗑 DEL'}
                            </button>
                          )}
                        </div>
                      </motion.div>
                    )
                  })}
                </motion.div>
              )}
            </div>

            {/* Footer */}
            <div className="px-4 sm:px-6 py-3 border-t border-white/10 bg-black/40 flex items-center justify-between text-[11px] font-mono text-white/40">
              <span>TOP 10 PILOTS</span>
              <span>IN-MEMORY MEMOIZED</span>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )
}
