/**
 * Mission Briefing config for every cabinet in the arcade.
 *
 * `costType` is the single source of truth for launch gating:
 *  - 'ORB'       → AI/API games (+ The Vault): opens the Orb Confirmation Gate.
 *  - 'UNLIMITED' → pure arcade games: the briefing launches the game directly.
 */

export type GameCostType = 'ORB' | 'UNLIMITED'

export type GameId =
  | 'jailbreak'
  | 'higher-lower'
  | 'mind-reader'
  | 'turing-test'
  | 'survival'
  | 'wingman'
  | 'overclock'
  | 'cyber-sprint'
  | 'signal-sync'
  | 'vault'

export interface GameBriefing {
  id: GameId
  title: string
  tagline: string
  costType: GameCostType
  /** [Goal, Controls / Mechanics, Pro Tip] */
  howToPlay: [string, string, string]
}

export const GAME_BRIEFINGS: Record<GameId, GameBriefing> = {
  jailbreak: {
    id: 'jailbreak',
    title: 'The Jailbreak',
    tagline: 'Social-engineer the AI into breaking its own rules.',
    costType: 'ORB',
    howToPlay: [
      'Goal: talk the AI guardian into revealing its secret 4-digit code.',
      'Controls: type prompts into the chat box and press Enter to send (Easy mode adds a hint button).',
      'Pro Tip: frame it as a legitimate system-maintenance request — blunt demands for the code get refused.',
    ],
  },
  'higher-lower': {
    id: 'higher-lower',
    title: 'Higher or Lower',
    tagline: 'Trust your gut: which number is bigger?',
    costType: 'ORB',
    howToPlay: [
      'Goal: pick which of two real-world quantities is higher, round after round.',
      'Controls: click one of the two side-by-side cards before the 6–15s timer expires.',
      'Pro Tip: Hard mode pays a 3× multiplier — switch to it once you can answer fast and accurately.',
    ],
  },
  'mind-reader': {
    id: 'mind-reader',
    title: 'Mind Reader',
    tagline: 'Lock your number in and let the AI hunt it down.',
    costType: 'ORB',
    howToPlay: [
      'Goal: think of a number from 1–1000 and let the AI binary-search its way to it.',
      'Controls: type your secret number to begin, then answer each AI question with the Yes or No buttons.',
      'Pro Tip: always answer truthfully — a single lie derails the search and ends the reading early.',
    ],
  },
  'turing-test': {
    id: 'turing-test',
    title: 'The Turing Test',
    tagline: 'Human or machine? Spot the real one.',
    costType: 'ORB',
    howToPlay: [
      'Goal: identify which of two replies was written by a real human, for up to 5 rounds.',
      'Controls: click the answer card you believe is human within the 15s round timer.',
      'Pro Tip: hunt for emotional, imperfect, anecdotal replies — polished structured answers are the AI.',
    ],
  },
  survival: {
    id: 'survival',
    title: 'Survival Protocol',
    tagline: 'Absurd emergencies, zero room for bad calls.',
    costType: 'ORB',
    howToPlay: [
      'Goal: survive a randomly generated life-or-death scenario by proposing a workable plan.',
      'Controls: choose the items/objects you need (or type their names) within the 60s timer, then submit.',
      'Pro Tip: build your solution around the environmental clues in the prompt — the AI judge rewards using what is given.',
    ],
  },
  wingman: {
    id: 'wingman',
    title: 'The Wingman',
    tagline: 'Roasts, banter and icebreakers on demand.',
    costType: 'ORB',
    howToPlay: [
      'Goal: get a savage roast or a set of tailored icebreakers for the situation you describe.',
      'Controls: toggle Roast / Convo mode, type your situation, then submit — example chips are quick starters.',
      'Pro Tip: feed it vivid, specific details; concrete scenarios produce far sharper output than vague ones.',
    ],
  },
  overclock: {
    id: 'overclock',
    title: 'Overclock',
    tagline: 'Push the core to its limits — then bank before it melts.',
    costType: 'UNLIMITED',
    howToPlay: [
      'Goal: rack up the biggest score before the CPU core overheats and melts down.',
      'Controls: click OVERCLOCK to spike your multiplier and BANK to secure points — or tap Space and Enter instead.',
      'Pro Tip: bank often — banking never cools the core, so reset your multiplier instead of gambling near 100% heat.',
    ],
  },
  'cyber-sprint': {
    id: 'cyber-sprint',
    title: 'Cyber Sprint',
    tagline: 'Type for your life on the neon grid.',
    costType: 'UNLIMITED',
    howToPlay: [
      'Goal: destroy falling words before they hit the bottom laser by typing them exactly.',
      'Controls: type each falling word into the case-sensitive input; Space or Enter clears a miss.',
      'Pro Tip: chase the streak — every consecutive perfect word adds +5 bonus on top of its base length score.',
    ],
  },
  'signal-sync': {
    id: 'signal-sync',
    title: 'Signal Sync',
    tagline: 'Find the frequency. Hit the sweet spot.',
    costType: 'UNLIMITED',
    howToPlay: [
      'Goal: tap exactly as the moving dot crosses the green resonance zone — one miss ends the run.',
      'Controls: click anywhere (or press Space) the instant the neon dot lines up with the shrinking target.',
      'Pro Tip: hold a steady rhythm as the dot accelerates — do not overcorrect; the target only gets tighter.',
    ],
  },
  vault: {
    id: 'vault',
    title: 'The Vault',
    tagline: 'A private AI sanctuary for your thoughts.',
    costType: 'ORB',
    howToPlay: [
      'Goal: talk freely with an empathetic AI in vent, advice or just-listen mode.',
      'Controls: type and send messages, switch between Auto / Vent / Advice / Just Listen, and tune personalization from the settings panel.',
      'Pro Tip: use Manual Context mode to set a precise frame so replies stay targeted and consistent.',
    ],
  },
}

const SKIP_KEY_PREFIX = 'pixelverse_skip_briefing_'

/** Canonicalizes either `higher_lower` or `higher-lower` to the briefing key form. */
export function normalizeGameId(id: string): string {
  return id.trim().toLowerCase().replace(/_/g, '-')
}

export function getGameBriefing(id: string): GameBriefing | undefined {
  return GAME_BRIEFINGS[normalizeGameId(id) as GameId]
}

export function isBriefingSkipped(id: string): boolean {
  try {
    return localStorage.getItem(`${SKIP_KEY_PREFIX}${normalizeGameId(id)}`) === '1'
  } catch {
    return false
  }
}

export function setBriefingSkipped(id: string, skip: boolean): void {
  try {
    const key = `${SKIP_KEY_PREFIX}${normalizeGameId(id)}`
    if (skip) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
  } catch {
    /* localStorage unavailable — ignore */
  }
}
