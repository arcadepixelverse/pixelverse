import { useState, useEffect, useCallback, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Link } from 'react-router-dom'
import { LoadingOrb } from '../components/LoadingOrb'
import { apiFetch, getApiErrorMessage, SERVER_OVERLOAD_MESSAGE } from '../lib/apiClient'
import { DifficultySelector, type Difficulty, DIFFICULTY_MULTIPLIERS } from '../components/DifficultySelector'
import { useAuth } from '../context/AuthContext'

export interface Question {
  prompt?: string
  factA: string
  factB: string
  answer: 'A' | 'B' | string
  explanation?: string
}



// 5 decent fallback questions if AI is slow or offline
const HARDCODED_5_FALLBACK_QUESTIONS: Question[] = [
  {
    prompt: 'Which value is higher?',
    factA: 'Speed of sound in air',
    factB: 'Top speed of a Formula 1 race car',
    answer: 'A',
    explanation: 'Sound is 343 m/s; an F1 car peaks around 105 m/s.',
  },
  {
    prompt: 'Which value is higher?',
    factA: 'Population of Canada',
    factB: 'Population of the Tokyo Metropolitan Area',
    answer: 'A',
    explanation: 'Canada has over 40 million people; Greater Tokyo has 37.4 million.',
  },
  {
    prompt: 'Which value is higher?',
    factA: 'Height of the Burj Khalifa in Dubai',
    factB: 'Height of the Empire State Building in New York',
    answer: 'A',
    explanation: 'The Burj Khalifa is 828m, while Empire State is 381m.',
  },
  {
    prompt: 'Which value is higher?',
    factA: 'Depth of the Mariana Trench',
    factB: 'Elevation of Mount Everest',
    answer: 'A',
    explanation: 'Mariana Trench reaches 10,994m down; Everest stands at 8,849m.',
  },
  {
    prompt: 'Which value is higher?',
    factA: 'Number of bones in an adult human body',
    factB: 'Number of keys on a full-size piano',
    answer: 'A',
    explanation: 'An adult has 206 bones; a piano has 88 keys.',
  },
]

const QUESTION_TIMEOUT: Record<Difficulty, number> = {
  easy: 15,
  medium: 10,
  hard: 6,
}

export function HigherLower() {
  const { syncPlaySession, isOwner } = useAuth()
  const [difficulty, setDifficulty] = useState<Difficulty>('medium')
  const [isGameDisabled, setIsGameDisabled] = useState<boolean>(false)
  const [playSessionId, setPlaySessionId] = useState<string | null>(null)
  const [questions, setQuestions] = useState<Question[]>([])
  const [currentIndex, setCurrentIndex] = useState<number>(0)
  const [score, setScore] = useState<number>(0)
  const [gameState, setGameState] = useState<'select' | 'loading' | 'playing' | 'gameover'>('select')
  const [feedback, setFeedback] = useState<string>('')
  const [selectedCard, setSelectedCard] = useState<'A' | 'B' | null>(null)
  const [cardStatus, setCardStatus] = useState<'correct' | 'wrong' | null>(null)
  const [explanation, setExplanation] = useState<string>('')
  const [timeLeft, setTimeLeft] = useState<number>(10)
  const [isTimeExpired, setIsTimeExpired] = useState<boolean>(false)
  const hasSubmittedScore = useRef(false)
  const difficultyRef = useRef<Difficulty>(difficulty)
  difficultyRef.current = difficulty

  // Verify live game kill switch status on mount
  useEffect(() => {
    apiFetch('/api/status')
      .then((r) => r.json())
      .then((d) => {
        if (d?.gameStatus?.higher_lower === false && !isOwner) {
          setIsGameDisabled(true)
        }
      })
      .catch(() => {})
  }, [])

  // Fetch 10 questions from the backend API with a 4-second safety threshold
  const fetchQuestions = useCallback(async (selectedDiff?: Difficulty) => {
    const diff = selectedDiff || difficultyRef.current
    hasSubmittedScore.current = false
    // A replay must never reuse the previous round's (already consumed)
    // play session, otherwise the leaderboard POST 403s. A fresh session is
    // issued with this round's questions and replaces this value.
    setPlaySessionId(null)
    setGameState('loading')
    setFeedback('')
    setSelectedCard(null)
    setCardStatus(null)
    setScore(0)
    setCurrentIndex(0)
    setExplanation('')
    const timeout = QUESTION_TIMEOUT[diff]
    setTimeLeft(timeout)
    setIsTimeExpired(false)

    let hasHandled = false

    // Safety fallback: if fetch takes longer than 4 seconds, auto-load 5 fallback questions
    const timer = setTimeout(() => {
      if (!hasHandled) {
        console.warn('[HigherLower] Fetch exceeded 4s safety threshold; auto-loading 5 fallback questions.')
        hasHandled = true
        setQuestions([...HARDCODED_5_FALLBACK_QUESTIONS].sort(() => Math.random() - 0.5))
        setGameState('playing')
        setTimeLeft(QUESTION_TIMEOUT[difficultyRef.current])
        setIsTimeExpired(false)
      }
    }, 4000)

    try {
      const response = await apiFetch('/api/games/higher-lower/generate', {
        method: 'POST',
      })

      if (response.status === 403) {
        const errJson = await response.json().catch(() => ({}))
        if (errJson?.error === 'GAME_DISABLED') {
          clearTimeout(timer)
          hasHandled = true
          setIsGameDisabled(true)
          setGameState('select')
          return
        }
      }

      if (!response.ok) {
        const errMsg = await getApiErrorMessage(response, `Server returned HTTP ${response.status}`)
        if (errMsg === SERVER_OVERLOAD_MESSAGE) {
          clearTimeout(timer)
          hasHandled = true
          setExplanation(SERVER_OVERLOAD_MESSAGE)
          setFeedback(SERVER_OVERLOAD_MESSAGE)
          setGameState('gameover')
          return
        }
        throw new Error(errMsg)
      }

      const sessionHeader = response.headers.get('x-play-session-id')
      if (sessionHeader) {
        setPlaySessionId(sessionHeader)
      }

      const data = await response.json()
      if (data?.playSessionId) {
        setPlaySessionId(data.playSessionId)
      }
      if (data?.playSession) {
        syncPlaySession(data)
      }
      const rawList = Array.isArray(data) ? data : data.questions || []

      if (!hasHandled && rawList.length > 0) {
        clearTimeout(timer)
        hasHandled = true

        // Normalize any variations in field names
        const normalized: Question[] = rawList.slice(0, 10).map((q: any, i: number) => ({
          prompt: q.prompt || q.question || 'Which is higher?',
          factA: q.factA || q.fact_a || q.optionA || `Fact A (${i + 1})`,
          factB: q.factB || q.fact_b || q.optionB || `Fact B (${i + 1})`,
          answer: (q.answer || q.correctAnswer || 'A').toString().trim().toUpperCase() === 'B' ? 'B' : 'A',
          explanation: q.explanation || q.reason || 'AI comparison completed.',
        }))

        // Immediately transition once ready
        setQuestions(normalized)
        setGameState('playing')
        setTimeLeft(QUESTION_TIMEOUT[difficultyRef.current])
        setIsTimeExpired(false)
        return
      }
    } catch (err) {
      if (!hasHandled) {
        clearTimeout(timer)
        hasHandled = true
        console.warn('Backend unavailable, deploying fallback deck:', err)
        setQuestions([...HARDCODED_5_FALLBACK_QUESTIONS].sort(() => Math.random() - 0.5))
        setGameState('playing')
        setTimeLeft(QUESTION_TIMEOUT[difficultyRef.current])
        setIsTimeExpired(false)
      }
    }
  }, [syncPlaySession])

  // Countdown timer per question
  useEffect(() => {
    if (gameState !== 'playing' || selectedCard !== null) return

    if (timeLeft <= 0) {
      setIsTimeExpired(true)
      setCardStatus('wrong')
      setFeedback('Time Expired!')
      setExplanation('TIME EXPIRED. You hesitated and lost.')
      setGameState('gameover')
      return
    }

    const interval = setInterval(() => {
      setTimeLeft((prev) => prev - 1)
    }, 1000)

    return () => clearInterval(interval)
  }, [gameState, selectedCard, timeLeft])

  // Quietly submit score to leaderboard when game ends with difficulty multiplier
  useEffect(() => {
    if (gameState === 'gameover' && score > 0 && !hasSubmittedScore.current) {
      hasSubmittedScore.current = true
      const mult = DIFFICULTY_MULTIPLIERS[difficulty]
      const finalScore = Math.round(score * mult)
      apiFetch('/api/leaderboard/higher-lower', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ score: finalScore, difficulty, playSessionId: playSessionId || undefined }),
      }).catch((err) => {
        console.warn('[HigherLower] Quiet leaderboard submit failed:', err)
      })
    }
  }, [gameState, score, difficulty, playSessionId])

  const handleCardClick = (choice: 'A' | 'B') => {
    if (gameState !== 'playing' || selectedCard !== null) return

    const currentQ = questions[currentIndex]
    if (!currentQ) return

    setSelectedCard(choice)

    // Check if user answer matches
    const answerNormalized = currentQ.answer.toString().trim().toUpperCase()
    const isCorrect = answerNormalized === choice

    if (isCorrect) {
      setCardStatus('correct')
      setScore((prev) => prev + 1)
      setFeedback('Correct! +1')

      // Wait 1 second, then proceed or end game if last question
      setTimeout(() => {
        if (currentIndex + 1 < questions.length) {
          setCurrentIndex((prev) => prev + 1)
          setSelectedCard(null)
          setCardStatus(null)
          setFeedback('')
          setTimeLeft(QUESTION_TIMEOUT[difficultyRef.current])
          setIsTimeExpired(false)
        } else {
          // Cleared all 10 questions!
          setExplanation(currentQ.explanation || 'Perfect streak! You mastered all challenges.')
          setGameState('gameover')
        }
      }, 1000)
    } else {
      setCardStatus('wrong')
      setFeedback('Incorrect!')
      setExplanation(
        currentQ.explanation ||
          `Option ${currentQ.answer} was the correct answer.`
      )

      // Wait 1.2 seconds, then transition to game over
      setTimeout(() => {
        setGameState('gameover')
      }, 1200)
    }
  }

  const currentQ = questions[currentIndex]

  if (isGameDisabled) {
    return (
      <div className="min-h-screen bg-black text-white font-mono flex items-center justify-center p-6 select-none relative z-20">
        <div className="max-w-md w-full p-8 rounded-2xl bg-red-950/20 border-2 border-red-500/60 shadow-[0_0_60px_rgba(255,55,95,0.3)] text-center">
          <div className="text-4xl mb-4">⛔</div>
          <h2 className="text-xl font-black uppercase text-red-500 tracking-[0.2em] mb-3">
            MODULE OFFLINE // DISABLED BY ADMIN
          </h2>
          <p className="text-xs text-red-200/80 mb-6 uppercase tracking-wider leading-relaxed">
            THIS ARCADE PROTOCOL HAS BEEN SUSPENDED FOR MAINTENANCE. COME BACK LATER.
          </p>
          <Link
            to="/"
            className="inline-block px-6 py-2.5 rounded-xl text-xs font-bold uppercase tracking-widest text-white bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 transition"
          >
            RETURN TO ARCADE
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="relative z-10 min-h-screen flex flex-col text-white font-sans px-4 py-6 md:px-12 md:py-8">
      {/* ── Top Navigation Bar ── */}
      <header className="w-full max-w-5xl mx-auto flex items-center justify-between mb-8">
        <Link
          to="/"
          className="group flex items-center gap-2 text-xs uppercase tracking-widest text-white/50 hover:text-cyan-400 transition-colors"
        >
          <span className="text-lg transition-transform group-hover:-translate-x-1">←</span>
          <span>Arcade</span>
        </Link>

        {/* Prominent Glowing Timer Badge & Live Score Counter */}
        <div className="flex items-center gap-3">
          {gameState === 'playing' && (
            <motion.div
              animate={timeLeft < 3 ? { scale: [1, 1.15, 1] } : {}}
              transition={timeLeft < 3 ? { repeat: Infinity, duration: 0.4 } : {}}
              className={`flex items-center gap-2 px-4 py-2 rounded-xl backdrop-blur-md border font-mono tracking-tight transition-all ${
                timeLeft < 3
                  ? 'bg-red-500/25 border-red-500/80 text-red-300 shadow-[0_0_22px_rgba(255,69,58,0.7)] animate-pulse'
                  : 'bg-red-500/10 border-red-500/35 text-red-400 shadow-[0_0_12px_rgba(255,69,58,0.2)]'
              }`}
            >
              <span className="text-sm">⏱</span>
              <span className="text-lg font-black">{timeLeft}s</span>
            </motion.div>
          )}

          <div
            className="flex items-center gap-3 px-4 py-2 rounded-xl backdrop-blur-md"
            style={{
              background: 'rgba(255, 255, 255, 0.04)',
              border: '1px solid rgba(48, 209, 88, 0.3)',
              boxShadow: '0 0 15px rgba(48, 209, 88, 0.15)',
            }}
          >
            <span className="text-xs uppercase tracking-widest text-white/50 font-semibold">Score</span>
            <span className="text-xl font-black text-green-400 tracking-tight font-mono">{score}</span>
          </div>
        </div>
      </header>

      {/* ── Header Title & Progress ── */}
      <div className="w-full max-w-4xl mx-auto text-center mb-8">
        <motion.h1
          className="neon-title text-4xl sm:text-5xl md:text-6xl font-black tracking-tight mb-3"
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
        >
          Higher or Lower
        </motion.h1>

        {gameState === 'playing' && (
          <motion.div
            className="flex flex-col items-center gap-2"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
          >
            <p className="text-sm md:text-base text-cyan-300/80 font-medium tracking-wide">
              {currentQ?.prompt || 'Which is higher? Select the winning card.'}
            </p>
            <div className="flex items-center gap-3 text-xs text-white/40 font-mono">
              <span>Question {currentIndex + 1} of {questions.length}</span>
              <div className="w-32 h-1.5 rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-cyan-400 to-purple-500 transition-all duration-300"
                  style={{ width: `${((currentIndex + 1) / questions.length) * 100}%` }}
                />
              </div>
            </div>
          </motion.div>
        )}
      </div>

      {/* ── Main Content Area ── */}
      <main className="w-full max-w-5xl mx-auto flex-1 flex flex-col items-center justify-center" style={{ touchAction: 'manipulation' }}>
        {/* State 0: Difficulty Selection / Start Screen */}
        {gameState === 'select' && (
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="w-full max-w-md flex flex-col items-center text-center p-8 md:p-10 rounded-3xl backdrop-blur-2xl border border-white/10"
            style={{
              background: 'rgba(255, 255, 255, 0.04)',
              boxShadow: '0 25px 60px rgba(0, 0, 0, 0.6), 0 0 40px rgba(0, 245, 255, 0.1)',
            }}
          >
            <div className="w-16 h-16 rounded-2xl bg-cyan-500/10 border border-cyan-400/30 flex items-center justify-center text-3xl mb-4 shadow-[0_0_25px_rgba(0,245,255,0.3)]">
              📈
            </div>
            <h2 className="text-2xl sm:text-3xl font-black uppercase tracking-tight text-white mb-2">
              Intuition Trial
            </h2>
            <p className="text-xs text-white/50 leading-relaxed mb-6">
              Compare pairs of real-world quantities. Select the winning metric before the timer expires.
            </p>

            <div className="w-full mb-6">
              <DifficultySelector difficulty={difficulty} onChange={setDifficulty} />
            </div>

            <button
              type="button"
              onClick={() => fetchQuestions()}
              style={{ touchAction: 'manipulation' }}
              className="w-full py-3.5 px-6 rounded-xl font-bold text-xs uppercase tracking-widest text-black bg-gradient-to-r from-cyan-400 to-green-400 hover:from-cyan-300 hover:to-green-300 shadow-[0_0_25px_rgba(0,245,255,0.4)] transition-all transform hover:-translate-y-0.5 active:translate-y-0 cursor-pointer"
            >
              COMMENCE RUN ▶
            </button>
          </motion.div>
        )}

        {/* State 1: Loading */}
        {gameState === 'loading' && (
          <motion.div
            className="flex flex-col items-center justify-center gap-6 py-20 text-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            <LoadingOrb size={96} color="#00F5FF" />
            <div className="flex flex-col gap-2">
              <p className="text-lg font-bold tracking-wider text-cyan-300 uppercase">
                Generating Challenges
              </p>
              <p className="text-xs text-white/40 tracking-widest uppercase">
                AI is compiling 10 mind-bending comparisons...
              </p>
            </div>
          </motion.div>
        )}

        {/* State 2: Active Gameplay */}
        {gameState === 'playing' && currentQ && (
          <div className="w-full flex flex-col items-center gap-6">
            {/* Feedback notification */}
            <div className="h-6 flex items-center justify-center">
              <AnimatePresence>
                {feedback && (
                  <motion.div
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 6 }}
                    className={`text-sm font-bold tracking-widest uppercase px-3 py-1 rounded-full ${
                      cardStatus === 'correct'
                        ? 'text-green-400 bg-green-500/10 border border-green-500/30'
                        : 'text-red-400 bg-red-500/10 border border-red-500/30'
                    }`}
                  >
                    {feedback}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Cards Grid */}
            <div className="w-full grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch relative">
              {/* Center VS Badge */}
              <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-20 pointer-events-none hidden md:flex items-center justify-center">
                <div
                  className="w-12 h-12 rounded-full flex items-center justify-center text-xs font-black tracking-widest border border-white/20 backdrop-blur-xl shadow-2xl"
                  style={{
                    background: 'rgba(10, 10, 15, 0.85)',
                    boxShadow: '0 0 25px rgba(0, 245, 255, 0.25)',
                  }}
                >
                  <span className="text-transparent bg-clip-text bg-gradient-to-r from-cyan-400 to-purple-400">
                    VS
                  </span>
                </div>
              </div>

              {/* Card A (Cyan Neon) */}
              <motion.button
                type="button"
                onClick={() => handleCardClick('A')}
                disabled={selectedCard !== null}
                whileHover={
                  !selectedCard
                    ? { scale: 1.025, y: -4 }
                    : undefined
                }
                whileTap={!selectedCard ? { scale: 0.98 } : undefined}
                animate={
                  selectedCard === 'A'
                    ? cardStatus === 'correct'
                      ? {
                          borderColor: 'rgba(48, 209, 88, 1)',
                          boxShadow: '0 0 40px rgba(48, 209, 88, 0.5), inset 0 0 20px rgba(48, 209, 88, 0.2)',
                          scale: 1.03,
                        }
                      : {
                          x: [-12, 12, -8, 8, -4, 4, 0],
                          borderColor: 'rgba(255, 69, 58, 1)',
                          boxShadow: '0 0 40px rgba(255, 69, 58, 0.5), inset 0 0 20px rgba(255, 69, 58, 0.2)',
                          transition: { duration: 0.5 },
                        }
                    : {
                          borderColor: 'rgba(0, 245, 255, 0.35)',
                          boxShadow: '0 0 25px rgba(0, 245, 255, 0.12)',
                        }
                }
                className="group relative flex flex-col justify-between p-8 rounded-2xl text-left border backdrop-blur-xl transition-all duration-300 min-h-[220px] md:min-h-[280px] cursor-pointer"
                style={{
                  background: 'rgba(255, 255, 255, 0.03)',
                  touchAction: 'manipulation',
                }}
              >
                {/* Header Tag */}
                <div className="flex items-center justify-between w-full">
                  <span
                    className="text-xs uppercase font-bold tracking-widest px-3 py-1 rounded-full"
                    style={{
                      background: 'rgba(0, 245, 255, 0.12)',
                      color: '#00F5FF',
                      border: '1px solid rgba(0, 245, 255, 0.3)',
                    }}
                  >
                    Choice A
                  </span>
                  <span className="text-xs text-white/30 tracking-widest uppercase group-hover:text-cyan-400 transition-colors">
                    Click to Select ↵
                  </span>
                </div>

                {/* Fact Text */}
                <div className="my-auto py-4">
                  <h2 className="text-xl md:text-2xl font-bold tracking-tight text-white leading-snug">
                    {currentQ.factA}
                  </h2>
                </div>

                {/* Footer Glow Line */}
                <div className="w-full h-1 rounded-full bg-cyan-400/20 group-hover:bg-cyan-400/60 transition-colors" />
              </motion.button>

              {/* Card B (Purple Neon) */}
              <motion.button
                type="button"
                onClick={() => handleCardClick('B')}
                disabled={selectedCard !== null}
                whileHover={
                  !selectedCard
                    ? { scale: 1.025, y: -4 }
                    : undefined
                }
                whileTap={!selectedCard ? { scale: 0.98 } : undefined}
                animate={
                  selectedCard === 'B'
                    ? cardStatus === 'correct'
                      ? {
                          borderColor: 'rgba(48, 209, 88, 1)',
                          boxShadow: '0 0 40px rgba(48, 209, 88, 0.5), inset 0 0 20px rgba(48, 209, 88, 0.2)',
                          scale: 1.03,
                        }
                      : {
                          x: [-12, 12, -8, 8, -4, 4, 0],
                          borderColor: 'rgba(255, 69, 58, 1)',
                          boxShadow: '0 0 40px rgba(255, 69, 58, 0.5), inset 0 0 20px rgba(255, 69, 58, 0.2)',
                          transition: { duration: 0.5 },
                        }
                    : {
                          borderColor: 'rgba(191, 90, 242, 0.35)',
                          boxShadow: '0 0 25px rgba(191, 90, 242, 0.12)',
                        }
                }
                className="group relative flex flex-col justify-between p-8 rounded-2xl text-left border backdrop-blur-xl transition-all duration-300 min-h-[220px] md:min-h-[280px] cursor-pointer"
                style={{
                  background: 'rgba(255, 255, 255, 0.03)',
                  touchAction: 'manipulation',
                }}
              >
                {/* Header Tag */}
                <div className="flex items-center justify-between w-full">
                  <span
                    className="text-xs uppercase font-bold tracking-widest px-3 py-1 rounded-full"
                    style={{
                      background: 'rgba(191, 90, 242, 0.12)',
                      color: '#BF5AF2',
                      border: '1px solid rgba(191, 90, 242, 0.3)',
                    }}
                  >
                    Choice B
                  </span>
                  <span className="text-xs text-white/30 tracking-widest uppercase group-hover:text-purple-400 transition-colors">
                    Click to Select ↵
                  </span>
                </div>

                {/* Fact Text */}
                <div className="my-auto py-4">
                  <h2 className="text-xl md:text-2xl font-bold tracking-tight text-white leading-snug">
                    {currentQ.factB}
                  </h2>
                </div>

                {/* Footer Glow Line */}
                <div className="w-full h-1 rounded-full bg-purple-400/20 group-hover:bg-purple-400/60 transition-colors" />
              </motion.button>
            </div>
          </div>
        )}

        {/* State 3: Game Over */}
        {gameState === 'gameover' && (
          <motion.div
            className="w-full max-w-lg flex flex-col items-center text-center p-8 md:p-10 rounded-3xl backdrop-blur-2xl border"
            style={{
              background: 'rgba(255, 255, 255, 0.04)',
              borderColor: 'rgba(255, 255, 255, 0.1)',
              boxShadow: '0 25px 60px rgba(0, 0, 0, 0.6), 0 0 40px rgba(0, 245, 255, 0.1)',
            }}
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.4 }}
          >
            {/* Badge */}
            <div className="text-4xl mb-3">
              {isTimeExpired ? '⏰' : score >= 8 ? '🏆' : score >= 5 ? '⚡' : '💀'}
            </div>

            <h2 className="text-3xl md:text-4xl font-black tracking-tight mb-2 text-white">
              {isTimeExpired
                ? 'TIME EXPIRED'
                : score === questions.length
                ? 'FLAWLESS VICTORY'
                : 'GAME OVER'}
            </h2>

            <p className={`text-sm mb-6 ${isTimeExpired ? 'text-red-400 font-bold font-mono tracking-wide' : 'text-white/50'}`}>
              {isTimeExpired
                ? 'TIME EXPIRED. You hesitated and lost.'
                : score === questions.length
                ? 'You conquered every single comparison!'
                : 'The AI challenged your intuition.'}
            </p>

            {/* Final Score Stat with Multiplier Breakdown */}
            <div
              className="w-full py-4 px-6 rounded-2xl mb-6 flex items-center justify-around"
              style={{
                background: 'rgba(0, 245, 255, 0.06)',
                border: '1px solid rgba(0, 245, 255, 0.2)',
              }}
            >
              <div className="flex flex-col">
                <span className="text-[10px] uppercase tracking-widest text-white/40">Raw Score</span>
                <span className="text-xl font-black font-mono text-white/80">{score} / {questions.length}</span>
              </div>
              <div className="h-8 w-px bg-white/10" />
              <div className="flex flex-col">
                <span className="text-[10px] uppercase tracking-widest text-cyan-400">Multiplier</span>
                <span className="text-xl font-black font-mono text-cyan-300">{DIFFICULTY_MULTIPLIERS[difficulty]}x</span>
              </div>
              <div className="h-8 w-px bg-white/10" />
              <div className="flex flex-col">
                <span className="text-[10px] uppercase tracking-widest text-green-400">Final Score</span>
                <span className="text-2xl font-black font-mono text-green-400">{score * DIFFICULTY_MULTIPLIERS[difficulty]}</span>
              </div>
            </div>

            {/* AI Explanation / Analysis */}
            {explanation && (
              <div
                className="w-full p-4 rounded-xl mb-6 text-left border"
                style={{
                  background: 'rgba(191, 90, 242, 0.06)',
                  borderColor: 'rgba(191, 90, 242, 0.25)',
                }}
              >
                <div className="flex items-center gap-2 mb-2 text-xs uppercase tracking-wider text-purple-300 font-bold">
                  <span>🧠</span>
                  <span>AI Breakdown</span>
                </div>
                <p className="text-sm leading-relaxed text-white/80 font-normal">
                  {explanation}
                </p>
              </div>
            )}

            {/* Actions */}
            <div className="w-full flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => fetchQuestions()}
                style={{ touchAction: 'manipulation' }}
                className="w-full py-3.5 px-6 rounded-xl font-bold text-xs uppercase tracking-wider text-black bg-gradient-to-r from-cyan-400 to-green-400 hover:from-cyan-300 hover:to-green-300 shadow-[0_0_25px_rgba(0,245,255,0.4)] transition-all transform hover:-translate-y-0.5 active:translate-y-0 cursor-pointer"
              >
                Play Again ↻
              </button>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setGameState('select')}
                  style={{ touchAction: 'manipulation' }}
                  className="py-3 px-4 rounded-xl font-bold text-xs uppercase tracking-wider text-cyan-300 bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/30 transition-all cursor-pointer"
                >
                  Difficulty
                </button>
                <Link
                  to="/"
                  className="py-3 px-4 rounded-xl font-bold text-xs uppercase tracking-wider text-white/70 hover:text-white border border-white/20 hover:border-white/40 backdrop-blur-md transition-all text-center"
                >
                  Arcade Menu
                </Link>
              </div>
            </div>
          </motion.div>
        )}
      </main>
    </div>
  )
}

export default HigherLower
