// L'historique : ce que le rôle de la session a reçu et traité (les demandes closes, les infos), lu chez
// yah (GET /history, yahHistory) seulement quand on l'ouvre, qu'on cherche ou qu'on descend plus bas,
// jamais au battement ; yah n'y rend que ce à quoi ce rôle, ou un rôle sous lui, a pris part.
// - Dans la liste dépliée au-dessus de l'invite (Maj+T), la vue « Historique », après les quatre files
//   (← → passe de l'une à l'autre, depuis l'invite vide) : par jour, l'heure, le sujet, l'autre partie et
//   le numéro. ↑ ↓ choisit une ligne, Entrée montre l'échange sous elle ou le replie, « / » écrit
//   « /historique » dans l'invite : les mots tapés derrière cherchent (searchHistory).
// - L'outil task, action archive : la même recherche, dite en peu de lignes (historyText).
import { S } from './state'
import { PERSON } from './threads'
import type { Header, Thread } from './threads'
import { GESTURE_SAID } from './fils'
import { historyPage, yahHistory, yahThreads } from './yah'
import type { Finished, HistoryAsk } from './yah'
import { clip, key, plain, plainText } from './util'
import { dayOf } from './urgency'
import { shortNumber } from './vues'

export const HISTORY_COMMAND = 'historique'
// Les lignes lues à la fois, et montrées au plus, autour de la ligne choisie.
const PAGE = 20
// Les lignes d'un échange ouvert dans la vue, chacune sur EXCHANGE_WRAP lignes d'écran au plus ; au-delà,
// la page /historique de yah.
const EXCHANGE_LINES = 12
const EXCHANGE_WRAP = 3
const RESULT_MAX = 200
const SUBJECT_MAX = 120
const DAY_MS = 86400000

// La vue : choisie dans la liste dépliée (isShown), la recherche (query), le rôle des lignes lues (role),
// ces lignes (rows) et le repère de la suite (next), la ligne choisie (at), l'échange ouvert (opened, avec
// sa page sur le site de yah), une lecture en cours (isLoading), un refus (told).
type Opened = { id: number; lines: string[]; page?: string }
export const H: {
  isShown: boolean; query: string; role?: string; rows: Finished[]; next: string | null; at: number
  opened?: Opened; isLoading: boolean; told?: string
} = { isShown: false, query: '', rows: [], next: null, at: 0, isLoading: false }

// Chaque lecture de la première page prend un numéro : une réponse plus ancienne qu'elle est jetée.
let round = 0

// ---------- Les parties d'un fil ----------

// Celui qui a le fil en main, ou le destinataire d'une info adressée à un acteur.
function targetOf(thread: Header): string | undefined {
  return thread.assignee ?? (thread.to && 'actor' in thread.to ? thread.to.actor : undefined)
}

// Un participant, la personne nommée person (« toi » pour elle, « la personne » pour une session).
function nameOf(actor: string | null | undefined, person: string): string {
  return actor === PERSON ? person : actor ?? 'yah'
}

// Le destinataire d'un fil : son porteur, ou le groupe ou tous pour une info.
function addresseeOf(thread: Header, person: string): string {
  const target = targetOf(thread)
  if (target) return nameOf(target, person)
  return thread.to && 'group' in thread.to ? `groupe ${thread.to.group}` : 'tous'
}

// L'autre partie, vue de role : « à soi » pour ce qu'il s'est donné, celui d'en face sinon ; les deux
// pour un fil dont il n'est ni l'auteur ni le destinataire (il y a écrit).
export function otherParty(thread: Header, role: string): string {
  const isMine = (actor: string | null | undefined) => !!actor && key(actor) === key(role)
  const target = targetOf(thread)
  if (isMine(thread.author)) return isMine(target) ? 'à soi' : addresseeOf(thread, 'toi')
  if (isMine(target)) return nameOf(thread.author, 'toi')
  return `${nameOf(thread.author, 'toi')} → ${addresseeOf(thread, 'toi')}`
}

// Quand le fil a fini : sa clôture, ou l'envoi d'une info.
function finishedAt(thread: Header): number {
  return thread.closedAt ?? thread.at
}

const pad = (n: number) => String(n).padStart(2, '0')

function hourOf(ms: number): string {
  const date = new Date(ms)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// « 22/12 », l'année en plus si ce n'est pas celle de now.
function dateOf(ms: number, now: number): string {
  const date = new Date(ms)
  const day = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}`
  return date.getFullYear() === new Date(now).getFullYear() ? day : `${day}/${date.getFullYear()}`
}

// ---------- L'outil task, action archive ----------

// L'état d'un fil de l'historique et son jour : « faite le 22/12 », « répondue le 22/12 » (une question
// à la personne), « abandonnée le 22/12 », « info du 22/12 ».
function stateOf(thread: Finished, now: number): string {
  const day = dateOf(finishedAt(thread), now)
  if (thread.kind === 'info') return `info du ${day}`
  const done = thread.status === 'abandonnee' ? 'abandonnée' : targetOf(thread) === PERSON ? 'répondue' : 'faite'
  return `${done} le ${day}`
}

// Ce que yah trouve où role a pris part : par fil, le numéro, l'état et le jour, qui → qui, puis le
// résultat sur une ligne (le sujet s'il n'y en a pas) ; comment lire l'échange entier, et la suite s'il
// y en a une.
export async function historyText($: any, role: string, ask: HistoryAsk): Promise<string> {
  const { threads, next } = await yahHistory($, { ...ask, actor: role })
  const now = await $.clock.now()
  const under = S.role && key(role) !== key(S.role) ? `, où « ${role} » a pris part` : ''
  const where = `${ask.q ? ` pour « ${ask.q} »` : ''}, parmi ce que « ${S.role ?? role} » peut lire${under}`
  if (!threads.length) return `Rien trouvé${where}.`
  const count = next ? `Les ${threads.length} plus récentes` : `${threads.length} ${threads.length > 1 ? 'trouvées' : 'trouvée'}`
  const lines = threads.map(one => `n° ${one.id} · ${stateOf(one, now)} · ${nameOf(one.author, 'la personne')} → ${addresseeOf(one, 'la personne')}\n  `
    + (one.result ? clip(plainText(one.result), RESULT_MAX) : `« ${clip(plainText(one.subject), SUBJECT_MAX)} »`))
  const more = next ? `\nLa suite : la même action archive, avec before « ${next} ».` : ''
  return `${count}${where} :\n${lines.join('\n')}\nLire l'échange entier : action get, id ${threads[0]!.id}.${more}`
}

// ---------- La vue de la liste dépliée ----------

// La vue s'ouvre : l'historique est relu, la recherche gardée.
export async function openHistory($: any) {
  H.isShown = true
  await loadHistory($)
}

// /historique <mots> : la vue cherche ces mots ; sans mots, elle montre tout.
export async function searchHistory($: any, words: string) {
  H.query = words
  H.isShown = true
  await loadHistory($)
}

// Les files reprennent la liste dépliée.
export function closeHistory($: any) {
  H.isShown = false
  $.ui.invalidate('ui.render')
}

// La première page (la vue repart du haut), ou la suivante (before, le repère de la page d'avant).
async function loadHistory($: any, before?: string) {
  if (before && H.isLoading) return
  const mine = before ? round : ++round
  if (!before) Object.assign(H, { rows: [], next: null, at: 0, opened: undefined, role: S.role })
  H.isLoading = true
  H.told = undefined
  $.ui.invalidate('ui.render')
  try {
    if (!H.role) throw new Error('Pas de rôle, pas d\'historique : /role pour en prendre un.')
    const page = await yahHistory($, { actor: H.role, q: H.query || undefined, before, limit: PAGE })
    if (mine !== round) return
    H.rows = [...H.rows, ...page.threads]
    H.next = page.next
  } catch (err: any) {
    if (mine === round) H.told = err?.message ?? String(err)
  } finally {
    if (mine === round) H.isLoading = false
    $.ui.invalidate('ui.render')
  }
}

// ↑ ↓ : la ligne d'avant ou d'après ; au-delà de la dernière, la page suivante. L'échange ouvert se replie.
export async function moveHistory($: any, step: number) {
  const at = H.at + step
  if (at < 0 || H.isLoading) return
  if (at >= H.rows.length && H.next) await loadHistory($, H.next)
  if (at >= H.rows.length) return
  H.at = at
  H.opened = undefined
  $.ui.invalidate('ui.render')
}

// Entrée : l'échange de la ligne choisie, sous elle (yahThreads), ou replié s'il est ouvert.
export async function toggleExchange($: any) {
  const row = H.rows[H.at]
  if (!row) return
  if (H.opened?.id === row.id) {
    H.opened = undefined
    $.ui.invalidate('ui.render')
    return
  }
  H.opened = { id: row.id, lines: ['Lecture de l\'échange…'] }
  $.ui.invalidate('ui.render')
  let opened: Opened
  try {
    const [thread] = await yahThreads($, [row.id])
    if (!thread) throw new Error(`yah ne montre pas le fil n° ${row.id} à cette session.`)
    opened = { id: row.id, lines: exchangeLines(thread), page: historyPage(row.id) }
  } catch (err: any) {
    opened = { id: row.id, lines: [err?.message ?? String(err)] }
  }
  if (H.opened?.id !== row.id) return
  H.opened = opened
  $.ui.invalidate('ui.render')
}

// Un échange, pour la personne : chaque message à son heure (et son jour, s'il n'est pas celui où le fil
// a fini), son auteur (« toi » pour elle), un geste (faite, abandonnée…) ou le bouton choisi, puis son
// texte, ligne à ligne, sans sa mise en forme markdown.
function exchangeLines(thread: Thread): string[] {
  const end = dayOf(finishedAt(thread))
  return thread.messages.flatMap(one => {
    const when = dayOf(one.at) === end ? hourOf(one.at) : `${dateOf(one.at, finishedAt(thread))} ${hourOf(one.at)}`
    const gesture = one.kind === 'message' ? '' : ` — ${GESTURE_SAID[one.kind] ?? one.kind}`
    const choice = one.choice !== null && thread.options?.[one.choice] !== undefined ? ` [${thread.options[one.choice]}]` : ''
    const [first, ...rest] = plain(plainText(one.text ?? '')).split('\n').map(line => line.trim()).filter(Boolean)
    return [`${when} ${nameOf(one.author, 'toi')}${gesture}${choice}${first ? ` : ${first}` : ''}`, ...rest.map(line => `      ${line}`)]
  })
}

// Le titre d'un jour : « Aujourd'hui », « Hier », sinon « Lundi 21 décembre » (l'année si ce n'est pas
// celle de now).
function dayTitle(day: string, now: number): string {
  if (day === dayOf(now)) return 'Aujourd\'hui'
  if (day === dayOf(now - DAY_MS)) return 'Hier'
  const [year, month, date] = day.split('-').map(Number)
  const text = new Date(year!, month! - 1, date!).toLocaleDateString('fr-FR',
    { weekday: 'long', day: 'numeric', month: 'long', ...(year === new Date(now).getFullYear() ? {} : { year: 'numeric' }) })
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// Combien de closes et d'infos ce jour-là, parmi les lignes lues ; « + » si la page suivante peut en
// avoir d'autres (le jour est celui de la dernière ligne lue).
function dayCount(day: string): string {
  const same = H.rows.filter(one => dayOf(finishedAt(one)) === day)
  const closed = same.filter(one => one.kind !== 'info').length
  const infos = same.length - closed
  const plus = H.next && dayOf(finishedAt(H.rows.at(-1)!)) === day ? '+' : ''
  return [closed ? `${closed}${plus} ${closed > 1 ? 'closes' : 'close'}` : '', infos ? `${infos}${plus} ${infos > 1 ? 'infos' : 'info'}` : '']
    .filter(Boolean).join(' · ')
}

// La vue « Historique » de la liste dépliée : la recherche, puis les lignes par jour (son titre, et
// combien de closes et d'infos), la ligne choisie marquée, son échange ouvert sous elle ; PAGE lignes au
// plus, autour de la ligne choisie, avec ce qui est au-dessus et la suite.
export function historyLines($: any, e: any, now: number) {
  const { Box, Text } = $.ui.resolve(e)
  const lines: any[] = []
  if (H.query) lines.push(<Text key="history:query">Recherche <Text bold>« {H.query} »</Text><Text dimColor> · /{HISTORY_COMMAND} sans mots : tout</Text></Text>)
  if (H.told) lines.push(<Text key="history:told" color="warning">{H.told}</Text>)
  if (!H.rows.length) {
    if (H.isLoading || !H.told) lines.push(<Text key="history:empty" dimColor>{H.isLoading ? 'Lecture de l\'historique…' : H.query ? 'Rien trouvé.' : 'Rien encore.'}</Text>)
    return lines
  }
  const start = Math.max(0, Math.min(H.at - (PAGE - 3), H.rows.length - PAGE))
  if (start > 0) lines.push(<Text key="history:above" dimColor>   ↑ {start} plus {start > 1 ? 'récentes' : 'récente'}</Text>)
  let day = ''
  H.rows.slice(start, start + PAGE).forEach((one, i) => {
    const isOn = start + i === H.at
    const today = dayOf(finishedAt(one))
    if (today !== day) {
      day = today
      lines.push(
        <Box key={`history:day:${day}`} flexDirection="row" marginTop={lines.length ? 1 : 0}>
          <Box flexGrow={1}><Text bold>{dayTitle(day, now)}</Text></Box>
          <Text dimColor>{dayCount(day)}</Text>
        </Box>,
      )
    }
    lines.push(
      <Box key={`history:${one.id}`} flexDirection="row">
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="truncate-end"><Text color={isOn ? 'warning' : undefined} bold={isOn}>{isOn ? ' ▸ ' : '   '}</Text><Text dimColor>{hourOf(finishedAt(one))}</Text>  <Text bold={isOn}>{clip(plainText(one.subject), 150)}</Text></Text>
        </Box>
        <Box flexShrink={0}><Text dimColor>  {otherParty(one, H.role ?? '')}  {shortNumber(one.id, H.rows)}</Text></Box>
      </Box>,
    )
    if (isOn && H.opened?.id === one.id) lines.push(exchangeBox($, e, H.opened))
  })
  if (H.isLoading) lines.push(<Text key="history:loading" dimColor>   Lecture de la suite…</Text>)
  else if (H.next || start + PAGE < H.rows.length) lines.push(<Text key="history:more" dimColor>   ↓ la suite</Text>)
  return lines
}

// L'échange ouvert, dans un cadre sous sa ligne : EXCHANGE_LINES lignes au plus, puis sa page sur le site.
function exchangeBox($: any, e: any, opened: Opened) {
  const { Box, Text } = $.ui.resolve(e)
  const rest = opened.lines.length - EXCHANGE_LINES
  return (
    <Box key={`history:open:${opened.id}`} flexDirection="column" borderStyle="round" paddingX={1} marginLeft={3}>
      {opened.lines.slice(0, EXCHANGE_LINES).map((line, i) => <Text key={`history:open:${opened.id}:${i}`} maxLines={EXCHANGE_WRAP}>{line}</Text>)}
      {rest > 0 && opened.page ? <Text dimColor>… {rest} {rest > 1 ? 'lignes' : 'ligne'} de plus : {opened.page}</Text> : null}
    </Box>
  )
}
