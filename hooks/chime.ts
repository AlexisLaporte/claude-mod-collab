import { ASK_MS } from './registry'
import { S } from './state'
import { logOnce } from './yah'

// ---------- Sonnerie d'attente ----------
// Réglage du mod (userConfig waitingChime), « off » par défaut : quand la session attend la personne
// en plein tour (une autorisation, une question) depuis ASK_MS, une sonnerie, une fois par attente.
// « notification » : par le canal de notifications de la personne (preferredNotifChannel de Claude
// Code : kitty, iTerm2, la cloche du terminal…), après ses crochets Notification (plugin_notification).
// « sound » : un son du mod (sounds/attente.wav), que Claude Code joue sous macOS ou fait jouer par
// l'app de bureau ; un terminal Linux n'en joue aucun.

export type ChimeMode = 'off' | 'notification' | 'sound'
const MODES: readonly ChimeMode[] = ['off', 'notification', 'sound']

let mode: ChimeMode = 'off'
// L'attente déjà sonnée (son heure de début).
let rungFor: number | undefined

// Absent : une session qui a lu le manifeste avant que le réglage existe (rechargement à chaud), éteinte.
export function setChime(value: unknown) {
  if (value === undefined) {
    mode = 'off'
    return
  }
  if (!MODES.includes(value as ChimeMode)) throw new Error(`waitingChime : ${MODES.join(', ')} attendu, pas ${JSON.stringify(value)}`)
  mode = value as ChimeMode
}

// À chaque battement, après followState.
export async function chime($: any, now: number) {
  if (mode === 'off' || !S.askingSince || now - S.askingSince <= ASK_MS || rungFor === S.askingSince) return
  rungFor = S.askingSince
  const who = S.role ? `« ${S.role} »` : S.name ? `« ${S.name} »` : 'Une session'
  if (mode === 'sound') {
    await $.audio.play({ asset: 'sounds/attente.wav' }).catch((err: any) => logOnce($, `sonnerie : son refusé (${err?.message ?? err})`))
    return
  }
  const sent = await $.ui.notify(`${who} attend ta décision`, { title: 'Claude Code' })
    .catch((err: any) => ({ isSent: false, reason: String(err?.message ?? err) }))
  if (!sent.isSent) await logOnce($, `sonnerie : notification non envoyée (${sent.reason})`)
}
