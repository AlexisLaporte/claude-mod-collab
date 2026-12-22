import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'
import { focusGroup, isTransverse, roleLabel, roles, rolesOf, titleOf } from './cards'
import { refreshChantier } from './chantier'
import { askContext } from './context'
import { refreshDirectory, searchRoles } from './directory'
import { findDirGroup } from './groups'
import { readReleve } from './store'
import { groupOf, loadIdentity } from './identity'
import { LINE_HEAD } from './fils'
import { WAKE, defaultMaxOpen, threshold } from './wake'
import { askTool, sendTool, taskTool, viewsText } from './outils'
import { NO_ANSWER, bandAct, commentThread, noteCompacted, noteStart, noteTurnEnd, shortNumber } from './vues'
import { etatText } from './etat'
import { H, HISTORY_COMMAND, closeHistory, historyLines, moveHistory, openHistory, searchHistory, toggleExchange } from './historique'
import { isStopping } from './open'
import { machineName, writeEntry } from './registry'
import { archiveRole, chooseRole, currentRoleText, ficheText, managedRole, moveRole, refreshFiche, rolesText, takeRole } from './roles'
import { G, ROLE_TOOL, S, T, ASK_TOOL, TASK_TOOL, WRITE_TOOL, type Task } from './state'
import { statusRow, showStatus } from './status'
import { MINE_SHOWN, commentTask, personSays, rereadDone, signalWaiting, todoTool, turnEnds, turnTakes } from './tasks'
import { adoptGroup, editText, readText, setFolder, writeText } from './texts'
import { tick } from './tick'
import { checkMemory, memoryDir, memoryReport, type MemoryReport } from './memory'
import { restart } from './restart'
import { setChime } from './chime'
import { clip, hhmm, key, launchArgs, plain } from './util'
import { modelText } from './models'
import { URGENCY_COLOR, dayOf, marksText, shortDay, stalledText } from './urgency'

// Le bandeau est compact : la phrase qui compte, sur deux lignes au plus ;
// Maj+A (A. Agrandir), ctrl+x g, /attend ou /taches ouvre le panneau BAND_PANE, la vue d'ensemble :
// ce qui attend la personne, les réponses à relire et les tâches de la session, chacune avec son champ.
// Maj+E (E. Répondre) met le curseur dans le champ de réponse, dans la vue ; Maj+C (C. Annuler)
// ferme ce qui est ouvert sans rien envoyer à la session (bandCancel).
// Maj+T ou ctrl+x t déplie la liste des tâches au-dessus de l'invite (T.isUnfolded) : les quatre
// files, titres seuls ; encore une fois, elle se replie. Depuis l'invite vide, ← → passe des files à
// l'historique du rôle (historique.tsx) et retour.
// Le bandeau ne montre en cadre que les questions et les informations (T.band) ; les demandes de la
// personne dont la réponse a été recouverte (T.reread) y tiennent en une ligne grisée.
const BAND_LINES = 2
const BAND_PANE = 'band'
type PaneId = typeof BAND_PANE
const PANE_OPEN = {
  band: { id: BAND_PANE, title: 'Vue d\'ensemble', focus: true, closeOnEscape: true, rows: 60, columns: 120 },
} as const
// Le panneau ouvert sans le clavier : du texte dans l'invite, ou le bandeau qui le tient.
const UNFOCUSED: Record<PaneId, string> = {
  band: 'Vue d\'ensemble ouverte sans le clavier : ctrl+x tab pour y aller.',
}
// La liste dépliée : au plus UNFOLDED_SHOWN titres par file, puis leur nombre.
const UNFOLDED_SHOWN = 20

// Les touches du bandeau et de la vue sont quatre majuscules : Maj+A agrandit (ouvre ou ferme la
// vue d'ensemble), Maj+E répond, Maj+C annule, Maj+T déplie ou replie la liste des tâches. Elles
// tapent aussi A, E, C et T : elles n'agissent que là où la lettre ne s'écrirait pas (letterAction),
// jamais dans un champ de la vue. ctrl+x g ouvre ou ferme aussi la vue, ctrl+x t déplie ou replie la
// liste, partout : des enchaînements que Claude Code ne lie pas, livrés entiers au hook ui.key.
const OVERVIEW_KEY = 'Maj+A'
const OVERVIEW_KEYS = `${OVERVIEW_KEY} ou ctrl+x g`
const OVERVIEW_CHORD = 'ctrl+x g'
const TASKS_KEY = 'Maj+T'
const TASKS_KEYS = `${TASKS_KEY} ou ctrl+x t`
const TASKS_CHORD = 'ctrl+x t'

type BandLetter = 'a' | 'e' | 'c' | 't'
const BAND_LETTERS: readonly string[] = ['a', 'e', 'c', 't']

// La lettre de Maj+A, Maj+E, Maj+C ou Maj+T, sous ses deux formes : la majuscule (« A »), ou la
// minuscule avec Maj (« a », shift).
// Le chiffre d'une touche : un chiffre, avec ou sans Maj. En AZERTY, la rangée des chiffres tape
// & é " ' ( - è _ ç à sans Maj ; Maj+& arrive au hook en « 1 » sans Maj, mais le terminal peut aussi
// annoncer Maj+& au lieu de Maj+1 : avec Maj, ces caractères valent leur chiffre.
const AZERTY_DIGITS = '&é"\'(-è_çà'

function shiftedDigit(e: any): number | undefined {
  if (typeof e.key !== 'string') return undefined
  if (/^[0-9]$/.test(e.key)) return Number(e.key)
  const at = e.shift ? AZERTY_DIGITS.indexOf(e.key) : -1
  return at >= 0 ? (at + 1) % 10 : undefined
}

function bandLetter(e: any): BandLetter | undefined {
  if (e.ctrl || e.meta || typeof e.key !== 'string' || e.key.length !== 1) return undefined
  const lower = e.key.toLowerCase()
  if (!BAND_LETTERS.includes(lower)) return undefined
  return e.key !== lower || e.shift ? lower as BandLetter : undefined
}

// « 9. Écarter » sur une question : ce que reçoit la session qui l'a posée.

// Ce qu'une tâche du bandeau dit : la demande (ou le sujet), et la question ou la réponse de la session.
// Une demande recouverte montre la réponse que la personne n'a pas vue, sinon ce qu'en dit la session.
function bandText(task: Task) {
  const asked = task.description ?? task.subject
  const said = task.status === 'to_read' && task.answer ? task.answer : task.result ?? ''
  return { asked, said, saidLabel: task.status === 'to_you' ? 'Sa question' : 'Sa réponse' }
}

// La phrase qui compte, seule dans le bandeau (le reste : la vue d'ensemble) : pour une question, la
// question fermée, sa dernière phrase en « ? » ; pour une réponse, sa première phrase, la conclusion.
function bandGist(task: Task, said: string) {
  const flat = plain(said).replace(/\s*\n+\s*/g, ' ')
  if (task.status === 'to_you') {
    const asks = flat.match(/[^.!?]*\?/g)
    if (asks?.length) return asks[asks.length - 1]!.trim()
  }
  const first = flat.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? flat
  return first.trim()
}

// Une réponse en entier, lisible dans le terminal : le markdown retiré (plain), chaque ligne d'un
// tableau en cellules séparées par « · », sans sa ligne de séparation.
const TABLE_RULE = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/
function readable(text: string) {
  return plain(text).split('\n')
    .filter(line => !TABLE_RULE.test(line.trim()))
    .map(line => {
      const row = line.trim()
      if (!/^\|.*\|$/.test(row)) return line
      return row.slice(1, -1).split('|').map(cell => cell.trim()).filter(Boolean).join(' · ')
    })
    .join('\n')
}

// Un texte lisible (readable), ses blancs resserrés, coupé à max lignes ; isCut : il en reste, dans la conversation.
function readableLines(text: string, max: number) {
  const lines = readable(text).replace(/\n\s*\n(\s*\n)+/g, '\n\n').trim().split('\n')
  return { shown: lines.slice(0, max).join('\n'), isCut: lines.length > max }
}

async function findPane($: any, id: PaneId) {
  return (await $.ui.panes()).find((pane: any) => pane.id === id)
}

async function isPaneOpen($: any, id: PaneId) {
  return !!(await findPane($, id))
}

// ---------- La vue d'ensemble ----------
// Les éléments de la vue d'ensemble, dans l'ordre : ce qui attend la personne (T.band), les réponses
// à relire (T.reread), puis les tâches de la session dans ses quatre files (TASK_PARTS).
// L'élément choisi s'ouvre en place, sous une ligne de repère (quoi, sa place, son numéro) : avec son
// champ pour une question (la réponse) ou une tâche (le commentaire), avec « 1. Lu » pour une réponse
// à relire, coupée à REREAD_LINES lignes. Sous une question, ce que la session a écrit avant
// (Task.context), coupé à CONTEXT_LINES lignes.
// Un élément de la vue : une question ou une information (band), une réponse à relire (reread), ou une
// tâche de l'une des quatre files (TaskKind).
type TaskKind = 'mine' | 'news' | 'later' | 'awaited'
type PaneItem = { key: string; task: Task; kind: 'band' | 'reread' | TaskKind }
// Les quatre files, dans l'ordre de la vue et de la liste dépliée : leur titre, leur liste.
const TASK_PARTS: { kind: TaskKind; title: string; list: () => Task[] }[] = [
  { kind: 'mine', title: 'Maintenant', list: () => T.mine },
  { kind: 'news', title: 'Nouvelles', list: () => T.news },
  { kind: 'later', title: 'Plus tard', list: () => T.later },
  { kind: 'awaited', title: 'J\'attends', list: () => T.awaited },
]

function isTaskItem(item: PaneItem | undefined): item is PaneItem & { kind: TaskKind } {
  return !!item && item.kind !== 'band' && item.kind !== 'reread'
}

const REREAD_LINES = 15
const CONTEXT_LINES = 12

// L'élément choisi de la vue (« band:<id> », « reread:<id> », « mine:<id> ») ; absent ou disparu : la
// tâche du bandeau, sinon le premier.
const paneAt: Record<PaneId, string | undefined> = { band: undefined }
// Change à chaque commentaire envoyé, et à chaque ouverture de la vue : le champ revient vide.
let commentRound = 0
// Change à chaque numéro de bouton tapé dans un champ de réponse, et à chaque ouverture de la vue :
// le champ revient vide, sans son chiffre.
let answerRound = 0
// Ce que tient chaque champ de la vue, par sa clé, suivi à chaque frappe (onInput) : un chiffre seul
// n'y presse un bouton que si le champ de la question choisie est vide (isDraftEmpty). Les champs
// reviennent vides, sous de nouvelles clés, à chaque ouverture de la vue (openPane).
const drafts = new Map<string, string>()

function answerKey(id: number) {
  return `band:answer:${id}:${answerRound}`
}

// Les éléments de la vue : ce qui attend la personne, les réponses à relire, puis les quatre files.
// Une demande vue dans deux files (une Nouvelle déjà rangée) n'y est qu'une fois, à la première.
function paneItems(_pane: PaneId): PaneItem[] {
  const seen = new Set<number>()
  const tasks = TASK_PARTS.flatMap(part => part.list()
    .filter(task => !seen.has(task.id) && !!seen.add(task.id))
    .map(task => ({ key: `${part.kind}:${task.id}`, task, kind: part.kind })))
  return [
    ...T.band.map(task => ({ key: `band:${task.id}`, task, kind: 'band' as const })),
    ...T.reread.map(task => ({ key: `reread:${task.id}`, task, kind: 'reread' as const })),
    ...tasks,
  ]
}

function paneCurrent(pane: PaneId, items: PaneItem[] = paneItems(pane)): PaneItem | undefined {
  const chosen = items.find(one => one.key === paneAt[pane])
  if (chosen) return chosen
  const shown = T.band[T.bandAt]
  return items.find(one => !!shown && one.key === `band:${shown.id}`) ?? items[0]
}

// Ce qui prend le curseur dans l'élément : son champ ; pour une réponse à relire, qui n'en a pas,
// son bouton « 1. Lu », qu'Entrée presse.
function focusKey(item: PaneItem) {
  if (item.kind === 'reread') return `reread:${item.task.id}:read`
  return item.kind === 'band' ? answerKey(item.task.id) : `pane:comment:${item.task.id}:${commentRound}`
}

// Le champ de l'élément choisi du panneau est vide, ou il n'a pas de champ (une réponse à relire).
function isDraftEmpty(pane: PaneId) {
  const item = paneCurrent(pane)
  return !item || !(drafts.get(focusKey(item)) ?? '').trim()
}

// Le curseur dans l'élément choisi du panneau, une fois redessiné ; isTold : un refus est dit.
function focusPane($: any, pane: PaneId, isTold = false) {
  const item = paneCurrent(pane)
  const key = item && focusKey(item)
  if (!key) return
  $.clock.after(0, () => void Promise.resolve($.ui.focus({ requestId: pane, key }))
    .then((moved: any) => { if (isTold && moved?.deny) $.ui.toast(UNFOCUSED[pane]) })
    .catch(() => undefined))
}

function paneSelect($: any, pane: PaneId, item: PaneItem) {
  paneAt[pane] = item.key
  if (item.kind === 'band') T.bandAt = Math.max(0, T.band.findIndex(one => one.id === item.task.id))
  $.ui.invalidate('ui.render')
  focusPane($, pane)
}

// Flèche haut ou bas : l'élément d'avant ou d'après.
function paneMove($: any, pane: PaneId, step: number) {
  const items = paneItems(pane)
  const current = paneCurrent(pane, items)
  if (!current) return
  const next = items[items.indexOf(current) + step]
  if (next) paneSelect($, pane, next)
}

// « E. Répondre » (sa touche, Maj+E) : la réponse s'écrit dans le champ de la vue d'ensemble, jamais
// dans l'invite, qui reste aux demandes de la personne. Vue fermée, elle s'ouvre sur la question id,
// curseur dans son champ : le bandeau ne tient jamais le clavier (l'invite le garde, et ui.focus y
// est refusé), alors qu'un panneau ouvert avec focus le prend. Vue ouverte, le curseur va dans le
// champ de cette question, ou, sans id, dans celui de l'élément choisi ; la vue sans le clavier le
// redemande, ce que Claude Code n'accorde que depuis une invite vide.
async function bandRespond($: any, id: number | undefined) {
  const held = id === undefined ? undefined : T.band.find(one => one.id === id)?.held
  if (held) {
    $.ui.toast(held)
    return
  }
  const at = id === undefined ? -1 : T.band.findIndex(one => one.id === id)
  if (at >= 0) {
    T.bandAt = at
    paneAt.band = `band:${id}`
  }
  const pane = await findPane($, BAND_PANE)
  if (!pane) {
    await openPane($, BAND_PANE)
    focusPane($, BAND_PANE)
    return
  }
  if (!pane.isFocused) await $.ui.open(PANE_OPEN.band)
  $.ui.invalidate('ui.render')
  focusPane($, BAND_PANE, true)
}

// La vue d'ensemble, dans un panneau ordinaire (à côté de la conversation en plein écran, sinon
// au-dessus de l'invite), et non posé sur toute la fenêtre (placement "full") : là, Claude Code ne
// lève plus ui.key, et ni les flèches, ni les chiffres, ni les lettres n'y marcheraient. Les champs
// reviennent vides, sous de nouvelles clés : drafts repart de rien. at : l'élément à choisir.
async function openPane($: any, id: PaneId, at?: string) {
  paneAt[id] = at
  answerRound++
  commentRound++
  drafts.clear()
  // La question masquée par « C. Annuler » revient : elle est là, dans la vue.
  if (id === BAND_PANE) T.isBandHidden = false
  const opened = await $.ui.open(PANE_OPEN[id])
  if (!opened.isPlaced) {
    $.ui.toast(`${PANE_OPEN[id].title} : pas encore affiché (${opened.reason})`)
    return
  }
  $.clock.after(300, () => void paneUnfocused($, id))
}

// Du texte dans l'invite, ou le bandeau qui a le clavier : Claude Code ouvre le panneau sans le lui donner.
async function paneUnfocused($: any, id: PaneId) {
  const pane = await findPane($, id)
  if (pane && !pane.isFocused) $.ui.toast(UNFOCUSED[id])
}

async function togglePane($: any, id: PaneId) {
  await ((await isPaneOpen($, id)) ? $.ui.close({ id }) : openPane($, id))
}

async function toggleOverview($: any) {
  await togglePane($, BAND_PANE)
}

// Maj+T, ctrl+x t : la liste au-dessus de l'invite se déplie (les quatre files, titres seuls) ou se replie.
// Elle se déplie sur les files, ou sur l'historique, relu, si la session n'a pas de tâche.
function toggleUnfolded($: any) {
  T.isUnfolded = !T.isUnfolded
  $.ui.invalidate('ui.render')
  if (!T.isUnfolded) return
  if (hasTasks() || !S.role) closeHistory($)
  else void openHistory($)
}

// Une tâche dans l'une des quatre files : de quoi déplier la liste.
function hasTasks() {
  return T.mine.length + T.news.length + T.later.length + T.awaited.length > 0
}

// « C. Annuler » (sa touche, Maj+C) : ferme ce qui est ouvert, sans rien envoyer à la session. La vue
// d'ensemble se referme ; sinon le cadre de la question se masque (T.isBandHidden), jusqu'à la
// prochaine question ou information, ou jusqu'à l'ouverture de la vue d'ensemble, où elle reste.
// La session n'en sait rien : « 9. Écarter », lui, lui répond « pas de réponse ».
async function bandCancel($: any) {
  if (await isPaneOpen($, BAND_PANE)) {
    await $.ui.close({ id: BAND_PANE })
    return
  }
  T.isBandHidden = true
  $.ui.invalidate('ui.render')
}

// Répondre, écarter ou « Lu » : la réponse part à la session. La vue passe à la suivante,
// et se ferme une fois plus rien en attente ni à relire.
async function bandAnswer($: any, id: number, answer: string | undefined) {
  const held = T.band.find(one => one.id === id)?.held
  if (held) {
    $.ui.toast(held)
    return
  }
  try {
    await bandAct($, id, answer)
  } catch (err: any) {
    $.ui.toast(err?.message ?? String(err))
    return
  }
  if (!T.band.length && !T.reread.length) {
    await $.ui.close({ id: BAND_PANE })
    return
  }
  if (!(await isPaneOpen($, BAND_PANE))) return
  paneAt.band = undefined
  focusPane($, BAND_PANE)
}

// Une réponse à relire, lue : elle quitte la vue d'ensemble, qui se ferme si plus rien n'attend.
async function rereadAnswer($: any, id: number) {
  try {
    await rereadDone($, id)
  } catch (err: any) {
    $.ui.toast(err?.message ?? String(err))
    return
  }
  if (!T.band.length && !T.reread.length) await $.ui.close({ id: BAND_PANE })
}

// Le commentaire sur une tâche de la session, depuis la vue : il part à la session, la tâche reste ouverte.
async function paneComment($: any, id: number, text: string) {
  try {
    if (S.role) await commentThread($, id, text)
    else await commentTask($, id, text)
  } catch (err: any) {
    $.ui.toast(err?.message ?? String(err))
    return
  }
  commentRound++
  $.ui.invalidate('ui.render')
  $.ui.toast(`Commentaire envoyé à la session (${shortNumber(id)}).`)
  focusPane($, BAND_PANE)
}

function bandNext($: any) {
  T.bandAt = (T.bandAt + 1) % T.band.length
  paneAt.band = undefined
  $.ui.invalidate('ui.render')
}

// Les réponses proposées d'une question ; d'une information, « Lu ».
function bandChoices(task: Task) {
  return task.status === 'to_you' ? (task.options ?? []) : ['Lu']
}

// Les chiffres des boutons de réponse, pour l'aide : « 1, 2 ou 9 » (9 : écarter).
function answerDigits(task: Task) {
  const digits = bandChoices(task).map((_, at) => String(at + 1))
  return digits.length ? `${digits.join(', ')} ou 9` : '9'
}

// L'aide du champ de réponse, et de la vue sur une question : « 1, 2 ou 9 : ce bouton (champ vide) ; … ».
function answerHelp(task: Task) {
  if (task.held) return task.held
  return `${answerDigits(task)} : ce bouton (champ vide) ; sinon ta réponse, puis Entrée`
}

// Ce que fait le bouton de ce chiffre sur une question ou une information (sa touche : Maj+chiffre ;
// le chiffre seul dans le bandeau qui a le clavier, ou dans la vue, son champ vide ; ou le chiffre
// tapé dans son champ puis Entrée) : 1, 2, 3 les réponses, 7 la suivante, 9 écarter ; undefined si
// aucun bouton ne le porte (0 et 8 n'en portent plus). Les mêmes dans le bandeau et dans la vue
// d'ensemble (isBig). Répondre, agrandir et annuler ont des lettres (letterAction).
function digitAction($: any, task: Task, digit: number, isBig: boolean): (() => Promise<unknown>) | undefined {
  if (digit === 7) {
    if (T.band.length < 2) return undefined
    const following = T.band[(T.band.findIndex(one => one.id === task.id) + 1) % T.band.length]!
    return async () => (isBig ? paneSelect($, BAND_PANE, { key: `band:${following.id}`, task: following, kind: 'band' }) : bandNext($))
  }
  if (task.held) return undefined
  // Toujours là : la personne peut ne pas répondre ; la session l'apprend et ne repose pas la question.
  if (digit === 9) return () => bandAnswer($, task.id, task.status === 'to_you' ? NO_ANSWER : undefined)
  const label = digit >= 1 ? bandChoices(task)[digit - 1] : undefined
  if (label === undefined) return undefined
  return () => bandAnswer($, task.id, task.status === 'to_read' ? undefined : label)
}

// Entrée dans le champ de réponse : le numéro d'un bouton de la question, espaces ignorés, presse ce
// bouton (le champ revient vide) ; tout autre texte part à la session comme réponse libre. Un chiffre
// tapé dans le champ vide presse déjà son bouton (bandKey) : ce cas reste pour un chiffre collé.
async function bandSubmit($: any, task: Task, value: string, isBig: boolean) {
  const typed = value.trim()
  if (!typed) return
  const bare = typed.replace(/\s+/g, '')
  const act = /^[0-9]$/.test(bare) ? digitAction($, task, Number(bare), isBig) : undefined
  if (!act) {
    await bandAnswer($, task.id, typed)
    return
  }
  answerRound++
  $.ui.invalidate('ui.render')
  await act()
}

// La hauteur des champs de réponse et de commentaire, en lignes : de quoi relire ce qu'on tape.
const ANSWER_ROWS = 2

// Les boutons d'une question ou d'une information : ses réponses, puis « E. Répondre », « A. Agrandir »
// (pas dans la vue d'ensemble, déjà agrandie), « C. Annuler », « 7. Suivante » et « 9. Écarter » ; les
// mêmes dans le bandeau et dans la vue d'ensemble (isBig), qui seule a le champ de réponse.
function bandControls($: any, e: any, task: Task, isBig: boolean) {
  const { Box, Button, Input, Text } = $.ui.resolve(e)
  const press = (digit: number) => () => void digitAction($, task, digit, isBig)?.()
  const field = answerKey(task.id)
  // Pas de réponse possible d'ici : la raison, et de quoi passer ou refermer.
  if (task.held) {
    return [
      <Text key="band:held" color="warning">{task.held}</Text>,
      <Box key="band:buttons" flexWrap="wrap">
        {!isBig && <Button key="band:big" hotkey="a" label="A. Agrandir" onPress={() => void toggleOverview($)} />}
        <Button key="band:cancel" hotkey="c" label="C. Annuler" onPress={() => void bandCancel($)} />
        {T.band.length > 1 && <Button key="band:next" hotkey="7" label="7. Suivante" onPress={press(7)} />}
      </Box>,
    ]
  }
  return [
    <Box key="band:buttons" flexWrap="wrap">
      {bandChoices(task).map((label, at) => (
        <Button key={`band:${task.id}:${at}`} hotkey={String(at + 1)} label={`${at + 1}. ${label}`} onPress={press(at + 1)} />
      ))}
      <Button key="band:respond" hotkey="e" label="E. Répondre" onPress={() => void bandRespond($, task.id)} />
      {!isBig && <Button key="band:big" hotkey="a" label="A. Agrandir" onPress={() => void toggleOverview($)} />}
      <Button key="band:cancel" hotkey="c" label="C. Annuler" onPress={() => void bandCancel($)} />
      {T.band.length > 1 && <Button key="band:next" hotkey="7" label="7. Suivante" onPress={press(7)} />}
      <Button key="band:drop" hotkey="9" label="9. Écarter" onPress={press(9)} />
    </Box>,
    isBig && <Input key={field} autoFocus label="Réponse" rows={ANSWER_ROWS}
      placeholder={answerHelp(task)}
      onInput={(value: string) => void drafts.set(field, value)}
      onSubmit={(value: string) => void bandSubmit($, task, value, isBig)} />,
  ]
}

// Les boutons d'une réponse à relire, dans la vue d'ensemble : « 1. Lu » la ferme, et prend le
// curseur, Entrée le presse ; « C. Annuler » referme la vue.
function rereadControls($: any, e: any, task: Task) {
  const { Box, Button } = $.ui.resolve(e)
  return (
    <Box key="reread:buttons" flexWrap="wrap">
      <Button key={`reread:${task.id}:read`} hotkey="1" label="1. Lu" autoFocus onPress={() => void rereadAnswer($, task.id)} />
      <Button key="reread:cancel" hotkey="c" label="C. Annuler" onPress={() => void bandCancel($)} />
    </Box>
  )
}

// Où arrive une touche : l'invite, le bandeau qui a le clavier (ctrl+x tab) ou la vue d'ensemble.
type KeySite = 'prompt' | 'band' | 'pane'

// Ce que fait Maj+A, Maj+E, Maj+C ou Maj+T là où elle arrive ; undefined : la touche suit son cours, et
// la majuscule s'écrit. Depuis l'invite, elles n'agissent que si l'invite est vide ; dans la vue,
// jamais quand l'élément choisi a un champ, même vide (une réponse ou un commentaire commence souvent
// par une de ces majuscules), seulement sur une réponse à relire ; le bandeau n'a pas de champ. Maj+E
// et Maj+C veulent en plus un cadre de question ou d'information montré, ou la vue ouverte ; Maj+T,
// une tâche dans l'une des quatre files, ou la liste dépliée.
async function letterAction($: any, letter: BandLetter, site: KeySite): Promise<(() => Promise<unknown>) | undefined> {
  if (site === 'prompt' && (await $.prompt.read()).text.trim()) return undefined
  if (site === 'pane' && paneCurrent(BAND_PANE)?.kind !== 'reread' && paneItems(BAND_PANE).length) return undefined
  if (letter === 'a') return () => toggleOverview($)
  if (letter === 't') return hasTasks() || T.isUnfolded ? async () => toggleUnfolded($) : undefined
  const shown = T.isBandHidden ? undefined : T.band[T.bandAt]
  if (!shown && site !== 'pane' && !(await isPaneOpen($, BAND_PANE))) return undefined
  if (letter === 'c') return () => bandCancel($)
  return () => bandRespond($, site === 'pane' ? undefined : shown?.id)
}

// Le chiffre d'une touche qui presse un bouton là où elle arrive ; undefined : elle suit son cours.
// Maj+chiffre presse partout, même champ rempli (Maj+9 écarte : Maj est voulu, pas une faute de
// frappe). Un chiffre seul, ou Maj+& qu'un clavier AZERTY livre en « 1 » sans Maj : dans le bandeau
// qui a le clavier, et dans la vue tant que le champ de l'élément choisi est vide ; le champ rempli,
// il s'écrit ; depuis l'invite, Claude Code le donne lui-même au bandeau quand elle est vide. Sur une
// tâche de la session choisie dans la vue, les chiffres s'écrivent dans son commentaire.
function pressedDigit(e: any, site: KeySite): number | undefined {
  if (e.ctrl || e.meta) return undefined
  if (site === 'pane' && isTaskItem(paneCurrent(BAND_PANE))) return undefined
  const digit = shiftedDigit(e)
  if (digit === undefined || e.shift) return digit
  if (site === 'band') return digit
  return site === 'pane' && isDraftEmpty(BAND_PANE) ? digit : undefined
}

// Les touches de l'invite, du bandeau et de la vue, avant tout le reste :
// - ctrl+x g ouvre ou ferme la vue, ctrl+x t déplie ou replie la liste ; Maj+A, Maj+E, Maj+C et Maj+T
//   font ce que font leurs boutons, là où la majuscule ne s'écrirait pas (letterAction) ;
// - dans la vue, haut et bas changent d'élément ;
// - un chiffre (pressedDigit) presse le bouton de ce chiffre de la question choisie (digitAction).
//   Aucun bouton de ce chiffre, ou le cadre du bandeau masqué : la touche suit son cours, et s'écrit.
async function bandKey($: any, e: any, next: any, site: KeySite) {
  if (e.key === OVERVIEW_CHORD) {
    await togglePane($, BAND_PANE)
    return {}
  }
  if (e.key === TASKS_CHORD) {
    toggleUnfolded($)
    return {}
  }
  const unfolded = await unfoldedAction($, e, site)
  if (unfolded) {
    await unfolded()
    return {}
  }
  const letter = bandLetter(e)
  if (letter) {
    const act = await letterAction($, letter, site)
    if (!act) return next(e)
    await act()
    return {}
  }
  const isArrow = !e.shift && !e.ctrl && !e.meta && (e.key === 'up' || e.key === 'down')
  if (isArrow && site === 'pane') {
    paneMove($, BAND_PANE, e.key === 'up' ? -1 : 1)
    return {}
  }
  const digit = pressedDigit(e, site)
  if (digit === undefined) return next(e)
  const isBig = site === 'pane'
  // Le cadre masqué (C. Annuler) : un chiffre ne presse pas un bouton qu'on ne voit pas.
  if (!isBig && T.isBandHidden) return next(e)
  // Dans la vue, une réponse à relire choisie : 1 (ou 9) la ferme.
  const chosen = isBig ? paneCurrent(BAND_PANE) : undefined
  if (chosen?.kind === 'reread') {
    if (digit !== 1 && digit !== 9) return next(e)
    await bandAnswer($, chosen.task.id, undefined)
    return {}
  }
  const task = chosen?.kind === 'band' ? chosen.task : T.band[T.bandAt]
  const act = task && digitAction($, task, digit, isBig)
  if (!act) return next(e)
  await act()
  return {}
}

// Les touches de la liste dépliée, depuis l'invite vide ; undefined : la touche suit son cours. ← → passe
// des files à l'historique et retour ; dans l'historique, ↑ ↓ choisit une ligne, Entrée ouvre ou replie
// son échange, « / » écrit « /historique » dans l'invite (un clavier AZERTY le donne avec Maj).
// Claude Code laisse 50 ms à un hook de touche, ses appels à $ compris : au-delà, la touche suit son cours
// et ce qu'il attend est coupé. La touche est donc prise tout de suite, et la lecture chez yah part à côté ;
// la vue se redessine quand elle arrive.
async function unfoldedAction($: any, e: any, site: KeySite): Promise<(() => Promise<unknown>) | undefined> {
  if (!T.isUnfolded || site !== 'prompt' || e.ctrl || e.meta) return undefined
  const isPlain = !e.shift
  const work = e.key === 'right' && isPlain && !H.isShown && S.role ? () => openHistory($)
    : e.key === 'left' && isPlain && H.isShown ? async () => closeHistory($)
      : !H.isShown ? undefined
        : (e.key === 'up' || e.key === 'down') && isPlain ? () => moveHistory($, e.key === 'up' ? -1 : 1)
          : e.key === 'return' && isPlain ? () => toggleExchange($)
            : e.key === '/' ? () => $.prompt.fill({ text: `/${HISTORY_COMMAND} ` })
              : undefined
  if (!work || (await $.prompt.read()).text.trim()) return undefined
  return async () => { void work().catch((err: any) => $.ui.toast(err?.message ?? String(err))) }
}

// Le compteur du bandeau : « T'attend », et la place de la tâche montrée s'il y en a plusieurs.
function bandHead() {
  return T.band.length > 1 ? `T'attend · ${T.bandAt + 1}/${T.band.length}` : 'T\'attend'
}

// Une ligne d'un panneau : un clic la choisit. Une réponse à relire tient en une ligne :
// la demande et la première phrase de la réponse. Une tâche de la session porte, sur une
// ligne en dessous, sa description ou son résultat.
// Le numéro d'une demande, devant son sujet, atténué : « n° 852 » (shortNumber, vues.ts).
function numberOf($: any, e: any, id: number) {
  const { Text } = $.ui.resolve(e)
  return <Text dimColor>{shortNumber(id)}</Text>
}

// La priorité, « bloque », l'échéance et le jour où elle revient, dans la couleur de son urgence, telle que
// yah la dit (urgency.ts) ; rien pour une tâche sans marque.
function taskMarks($: any, e: any, task: Task, today: string) {
  const { Text } = $.ui.resolve(e)
  const marks = marksText(task, today)
  if (!marks) return null
  const color = task.urgency ? URGENCY_COLOR[task.urgency] : undefined
  return <Text color={color} dimColor={!color}>{marks} · </Text>
}

// La liste dépliée (Maj+T) : les quatre files, chacune sous son titre, une ligne par tâche (marques et
// titre), UNFOLDED_SHOWN au plus par file ; une file vide n'est pas montrée.
function unfoldedLines($: any, e: any, today: string) {
  const { Text } = $.ui.resolve(e)
  return TASK_PARTS.flatMap(part => {
    const list = part.list()
    if (!list.length) return []
    return [
      <Text key={`unfold:${part.kind}`} bold>{part.title} ({list.length})</Text>,
      ...list.slice(0, UNFOLDED_SHOWN).map((one, at) => (
        <Text key={`unfold:${part.kind}:${one.id}`} wrap="truncate-end">
          <Text dimColor>{part.kind === 'mine' ? (at ? '○ ' : '◐ ') : '  '}</Text>{numberOf($, e, one.id)} {taskMarks($, e, one, today)}<Text dimColor>{clip(one.subject, 150)}</Text>
          {part.kind === 'awaited' && one.carrier ? <Text dimColor> · chez {one.carrier}</Text> : null}
        </Text>
      )),
      list.length > UNFOLDED_SHOWN && <Text key={`unfold:${part.kind}:more`} dimColor>  +{list.length - UNFOLDED_SHOWN}</Text>,
    ]
  })
}

// En tête de la liste dépliée, ses vues : les quatre files avec leur nombre, puis « Historique » s'il y a
// un rôle ; celle qui est montrée en gras ; le rôle à droite.
function viewsLine($: any, e: any) {
  const { Box, Text } = $.ui.resolve(e)
  const files = TASK_PARTS.map(part => `${part.title} ${part.list().length}`).join(' · ')
  return (
    <Box key="unfold:views" flexDirection="row">
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="truncate-end"><Text bold={!H.isShown} dimColor={H.isShown}>{files}</Text>{S.role ? <Text dimColor> · </Text> : null}{S.role ? <Text bold={H.isShown} dimColor={!H.isShown}>Historique</Text> : null}</Text>
      </Box>
      {S.role ? <Box flexShrink={0}><Text dimColor>  {S.role}</Text></Box> : null}
    </Box>
  )
}

// Au pied de la liste dépliée, ses touches, depuis l'invite vide.
function unfoldedHelp($: any, e: any) {
  const { Text } = $.ui.resolve(e)
  if (!S.role) return null
  return <Text key="unfold:help" dimColor>{H.isShown ? '← → changer de vue · ↑ ↓ choisir · Entrée : ouvrir · / chercher' : '→ : l\'historique'}</Text>
}

// La ligne « à l'arrêt » : la session au repos, sa tâche en cours ouverte, sans rien attendre.
function stalledLine($: any, e: any) {
  const { Text } = $.ui.resolve(e)
  if (T.stalled === undefined) return null
  return <Text key="stalled" color="warning">{stalledText(T.stalled)} · la tâche en cours n'est pas close</Text>
}

function paneRow($: any, e: any, item: PaneItem, isOn: boolean, today: string) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const { task } = item
  const mark = item.kind === 'band' ? (task.status === 'to_you' ? '?' : '✎') : item.kind === 'reread' ? '↩' : T.mine[0]?.id === task.id ? '◐' : '○'
  const carrier = item.kind === 'awaited' && task.carrier ? ` · chez ${task.carrier}` : ''
  const said = item.kind === 'reread' ? bandText(task).said : ''
  const subject = item.kind === 'reread' ? `(${hhmm(task.createdAt)}) ${task.subject}${said ? ` → ${bandGist(task, said)}` : ''}` : task.subject
  const more = !isTaskItem(item) ? '' : [task.description, task.result].filter(Boolean).map(one => plain(one!).replace(/\s*\n+\s*/g, ' ')).join(' · ')
  return (
    <Box key={`pane:row:${item.key}`} flexDirection="column">
      <Button key={`pane:item:${item.key}`} plain onPress={() => paneSelect($, BAND_PANE, item)}>
        <Text color={isOn ? 'warning' : undefined} bold={isOn}>{isOn ? '▸' : ' '} {mark} </Text>{numberOf($, e, task.id)} {isTaskItem(item) && taskMarks($, e, task, today)}<Text bold={isOn}>{clip(plain(subject).replace(/\s*\n+\s*/g, ' '), 160)}</Text>{carrier ? <Text dimColor>{carrier}</Text> : null}
      </Button>
      {more && !isOn ? <Text dimColor wrap="truncate-end">     {more}</Text> : null}
    </Box>
  )
}

// La ligne de repère, en tête du cadre de l'élément choisi : ce qu'il est, sa place dans sa partie,
// son numéro, et ↑ pour revenir s'il n'est pas le premier (« Réponse à relire 1 sur 1 · #103 · ↑ pour revenir »).
function paneWhere($: any, e: any, item: PaneItem, items: PaneItem[]) {
  const { Text } = $.ui.resolve(e)
  const same = items.filter(one => one.kind === item.kind)
  const what = item.kind === 'reread' ? 'Réponse à relire' : isTaskItem(item) ? TASK_PARTS.find(part => part.kind === item.kind)!.title
    : item.task.status === 'to_you' ? 'Question' : 'Information'
  const back = items.indexOf(item) > 0 ? ' · ↑ pour revenir' : ''
  return (
    <Text key={`pane:where:${item.key}`}>
      <Text bold color="warning">{what} {same.indexOf(item) + 1} sur {same.length}</Text><Text dimColor> · </Text>{numberOf($, e, item.task.id)}<Text dimColor>{back}</Text>
    </Text>
  )
}

// Ce que la session a écrit juste avant de poser la question, dans le même tour (Task.context), sous
// celle-ci : lisible (readable), coupé à CONTEXT_LINES lignes, le reste étant dans la conversation.
function contextLines($: any, e: any, task: Task) {
  if (!task.context) return []
  const { Text } = $.ui.resolve(e)
  const { shown, isCut } = readableLines(task.context, CONTEXT_LINES)
  return [
    <Text key={`band:context:head:${task.id}`} bold>Ce que la session a écrit avant :</Text>,
    <Text key={`band:context:${task.id}`} maxLines={CONTEXT_LINES}>{shown}</Text>,
    isCut && <Text key={`band:context:cut:${task.id}`} dimColor>… (suite dans la conversation)</Text>,
  ]
}

// L'élément choisi, sous sa ligne de repère : une question avec ce que la session a écrit avant
// (contextLines), ses boutons et le champ de réponse ; une réponse à relire, lisible (readable) et
// coupée à REREAD_LINES lignes, le reste étant dans la conversation, avec « 1. Lu » ; une tâche de la
// session avec sa description, son résultat et le champ de commentaire.
function paneDetail($: any, e: any, item: PaneItem, items: PaneItem[]) {
  const { Box, Text, Input } = $.ui.resolve(e)
  const { task } = item
  const where = paneWhere($, e, item, items)
  if (item.kind === 'reread') {
    const { asked, said } = bandText(task)
    const { shown, isCut } = readableLines(said, REREAD_LINES)
    return (
      <Box key={`pane:detail:${item.key}`} flexDirection="column" borderStyle="round" paddingX={1}>
        {where}
        <Text maxLines={3}><Text bold>Ta demande</Text><Text dimColor> ({hhmm(task.createdAt)})</Text> : {plain(asked)}</Text>
        {said ? <Text bold>Sa réponse</Text> : null}
        {said ? <Text maxLines={REREAD_LINES}>{shown}</Text> : null}
        {said && isCut ? <Text dimColor>… (suite dans la conversation)</Text> : null}
        {rereadControls($, e, task)}
      </Box>
    )
  }
  if (item.kind === 'band') {
    const { said, saidLabel } = bandText(task)
    return (
      <Box key={`pane:detail:${item.key}`} flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1}>
        {where}
        {said ? <Text><Text bold>{saidLabel}</Text> : {plain(said)}</Text> : null}
        {contextLines($, e, task)}
        {bandControls($, e, task, true)}
      </Box>
    )
  }
  const field = focusKey(item)
  return (
    <Box key={`pane:detail:${item.key}`} flexDirection="column" borderStyle="round" paddingX={1}>
      {where}
      <Text dimColor>{taskState(item.kind as TaskKind, task)}</Text>
      {task.description ? <Text>{plain(task.description)}</Text> : null}
      {task.result ? <Text><Text bold>Où elle en est</Text> : {plain(task.result)}</Text> : null}
      <Input key={field} autoFocus label="Commentaire" rows={ANSWER_ROWS} placeholder="envoyé à la session (Entrée)"
        onInput={(value: string) => void drafts.set(field, value)}
        onSubmit={(value: string) => { if (value.trim()) void paneComment($, task.id, value.trim()) }} />
    </Box>
  )
}

// Où en est une tâche de la vue, sous sa ligne de repère.
function taskState(kind: TaskKind, task: Task) {
  if (kind === 'mine') return T.mine[0]?.id === task.id ? 'En cours' : 'À faire'
  if (kind === 'news') return `Nouvelle, de « ${task.by} »`
  if (kind === 'later') return task.returnsOn ? `Plus tard : revient seule en maintenant le ${shortDay(task.returnsOn)}` : 'Plus tard : attend qu\'on la passe en maintenant'
  return `Portée par « ${task.carrier ?? '?'} »${task.owner ? `, pour ${task.owner}` : ''}`
}

// La ligne d'aide du bas, selon l'élément choisi. Dans un champ, les majuscules s'écrivent : Échap ferme.
function paneHelp(_pane: PaneId, item: PaneItem | undefined) {
  if (!item) return 'Échap ou Maj+C : fermer'
  if (item.kind === 'reread') return '1 ou Entrée : lu · ↑↓ : changer · Échap ou Maj+C : fermer'
  if (isTaskItem(item)) return 'Entrée envoie le commentaire · ↑↓ : changer · Échap : fermer'
  return `${answerHelp(item.task)} · ↑↓ : changer · Échap : fermer`
}

// Une partie d'un panneau : ses éléments, l'élément choisi ouvert en place.
function paneRows($: any, e: any, part: PaneItem[], items: PaneItem[], current: PaneItem | undefined, today: string) {
  return part.flatMap(item => [
    paneRow($, e, item, item === current, today),
    item === current && paneDetail($, e, item, items),
  ])
}

// La vue d'ensemble : ce qui attend la personne, les réponses à relire, puis les tâches de la session
// dans ses quatre files (TASK_PARTS) ; ↑↓ choisit un élément, qui s'ouvre en place avec son champ.
async function bandPane($: any, e: any) {
  const { Box, Text } = $.ui.resolve(e)
  const items = paneItems(BAND_PANE)
  const current = paneCurrent(BAND_PANE, items)
  const band = items.filter(one => one.kind === 'band')
  const reread = items.filter(one => one.kind === 'reread')
  const today = dayOf(await $.clock.now())
  return (
    <Box flexDirection="column">
      {band.length
        ? <Text bold color="warning">T'attend ({band.length})</Text>
        : <Text bold color="success">Rien ne t'attend.</Text>}
      {paneRows($, e, band, items, current, today)}
      {reread.length > 0 && <Box marginTop={1}><Text bold>Réponses à relire ({reread.length})</Text></Box>}
      {paneRows($, e, reread, items, current, today)}
      {TASK_PARTS.flatMap(part => {
        const rows = items.filter(one => one.kind === part.kind)
        if (!rows.length) return []
        return [
          <Box key={`pane:part:${part.kind}`} marginTop={1}><Text bold>{part.title} ({rows.length})</Text></Box>,
          part.kind === 'mine' && stalledLine($, e),
          ...paneRows($, e, rows, items, current, today),
        ]
      })}
      <Box marginTop={1}>
        <Text dimColor>{paneHelp(BAND_PANE, current)}</Text>
      </Box>
    </Box>
  )
}

// Mod « yah » : chaque session Claude Code a un nom, un rôle et un groupe,
// attachés à son identifiant (ils survivent à la reprise et au résumé).
// - Le nom : celui de /rename, par lequel les autres sessions la trouvent.
// - Le rôle : sa fiche, que yah tient (store.ts, cards.ts) pour toutes les machines,
//   envoyée comme un fichier d'instructions et renvoyée quand elle change ; elle se
//   change par l'outil role. /role propose les fiches de son groupe et les transverses.
// - Le groupe : celui où yah tient sa fiche, s'il est adopté sur cette machine, avec
//   l'arbre de supervision de sa description et ce qu'elle ajoute à chaque fiche ;
//   sans rôle groupé, celui du dossier (« .claude/session.json », { "group": "<nom>" },
//   cherché en remontant) ; aucun pour un rôle transverse. La fenêtre n'en donne pas.
// Le terminal n'est connu que par un adaptateur, un exécutable externe
// (SESSION_TERMINAL, sinon terminals/default, le terminal du poste, qui passe à
// terminals/kitty dans kitty) : il dit où tourne la session et sait ouvrir un onglet
// ou le fermer. Sans lui, le mod
// marche sans fenêtres : pas de groupe automatique, la commande de reprise à la place.
// Registre commun : ~/.local/state/claude-pool/sessions/<id>.json.
// /role : la session et son rôle en un panneau (fiche, groupe, consignes reçues, mémoire), ou le choix d'un rôle.
// Ce fichier branche les hooks et dessine les panneaux (seul à lire et écrire les
// atomes) ; le reste vit dans un module par responsabilité : state, util, terminal,
// store, yah, texts, twins, groups, cards, directory, chantier, roles, tasks, registry, mail, identity, status, tick, open, memory.

const BEAT_MS = 5000
const ROLE_PANE = 'role'
const filter = atom({ plugin: 'yah', key: 'filter' } as const, '', { shape: 'filter-1' })
const view = atom({ plugin: 'yah', key: 'view' } as const, 'card', { shape: 'view-1' })
// Le choix du rôle montre tous les groupes, et non le seul groupe de la session.
// L'heure du premier message de la personne dans le tour en cours (0 : le tour n'est pas le sien).
// Dans l'état de session et non dans le module : une nouvelle version du mod, chargée en plein
// tour, ne doit pas lui faire oublier que le tour est celui de la personne.
const personTurn = atom({ plugin: 'yah', key: 'personTurn' } as const, 0, { shape: 'person-turn-1' })
const everyRole = atom({ plugin: 'yah', key: 'everyRole' } as const, false, { shape: 'every-role-1' })
// Les fichiers d'instructions envoyés au dernier tour, dans l'ordre (prompt.context) : la pile que /role montre.
// Gardés aussi dans l'état de session (stack), relus au rechargement du mod : sans quoi une
// nouvelle version laisse la pile vide jusqu'au tour suivant.
type Injected = { path: string; kind: string; content: string; parent?: string }
let injected: Injected[] = []
const stack = atom({ plugin: 'yah', key: 'stack' } as const, [] as Injected[], { shape: 'stack-1' })
// Le début du tour en cours de la session (0 : aucun) : dans l'état de la session, il passe un
// rechargement du mod en plein tour, qui sinon la croirait libre (la ligne partirait pendant le tour,
// /team la dirait libre). Une reprise de la session repart d'un état vide.
const turnOn = atom({ plugin: 'yah', key: 'turnOn' } as const, 0, { shape: 'turn-on-1' })

// Rechargé en plein tour : la session reste au travail jusqu'à la fin de ce tour.
export async function resumeTurn($: any) {
  const turnAt = await read($, turnOn)
  if (!turnAt) return
  S.busy = true
  T.turnStartAt = turnAt
}

// Une consigne du mod (fiche, annuaire, chantier) : son adresse dans yah, pas un fichier.
function isOwnInstruction(path: string): boolean {
  return path.startsWith('yah://')
}

// La session a un rôle, et les consignes du dernier rendu n'ont pas sa fiche.
export function lacksFiche(files: readonly { path: string }[]): boolean {
  return !!S.role && !files.some(one => isOwnInstruction(one.path) && one.path.endsWith(`/roles/${S.role}`))
}


// ---------- Télémétrie du contexte ----------
// Claude Code ne renvoie à la session un fichier d'instructions que s'il a changé : chaque fichier
// neuf ou changé depuis l'envoi précédent est noté, une ligne par fichier (contexte.jsonl : heure,
// session, rôle, fichier, caractères, et mod : envoyé par ce mod), pour voir ce que pèse le mod.
async function recordContext($: any, before: readonly Injected[], files: readonly any[]) {
  const previous = new Map(before.map(one => [one.path, one.content]))
  const t = await $.clock.now()
  const lines = files
    .filter((one: any) => typeof one?.content === 'string' && previous.get(one.path) !== one.content)
    .map((one: any) => JSON.stringify({ t, sid: S.sid, role: S.role ?? null, file: one.path, chars: one.content.length, mod: !String(one.path).startsWith('/') || String(one.path).startsWith(`${S.base}/`) }))
  if (!lines.length) return
  await $.process.run(['sh', '-c', 'printf "%s\\n" "$1" >> "$2"', 'sh', lines.join('\n'), `${S.base}/contexte.jsonl`])
}

// ---------- Panneaux ----------

async function closePane($: any, id: string) {
  await $.ui.close({ id })
  await update($, filter, () => '')
  await update($, view, () => 'card')
  await update($, everyRole, () => false)
}

async function pickRole($: any, pane: string, name: string) {
  await closePane($, pane)
  const text = await chooseRole($, name)
  if (text) $.ui.toast(text.split('\n')[0])
}

// Le choix d'un rôle, dans le panneau /role : les fiches du groupe
// de la session et les transverses ; « tous les groupes » montre le reste. Le nom d'un manager est en
// couleur (suggestion : le rouge et l'orange disent l'urgence des tâches).
async function rolePicker($: any, e: any, pane: string) {
  const { Box, Text, Input, Button } = $.ui.resolve(e)
  const typed = await read($, filter)
  const isEvery = await read($, everyRole)
  const all = await roles($)
  const focus = focusGroup(all)
  const mine = rolesOf(all, focus)
  const base = isEvery ? all : mine
  const shown = base.filter(one => key(one.name).includes(key(typed)))
  const room = Math.max(1, (e.viewport?.rows ?? 24) - 8)
  const exact = all.find(one => key(one.name) === key(typed.trim()))
  const isNew = typed.trim() && !exact
  const others = all.length - mine.length
  return (
    <Box flexDirection="column">
      <Text dimColor>{S.fiche ? `Rôle actuel : ${roleLabel(S.fiche)}` : 'Pas de rôle'}{all.length ? '' : ' · aucune fiche sur cette machine'}</Text>
      <Input key="role" label="Rôle" placeholder="filtrer, ou nom d'un nouveau rôle" autoFocus submitLabel={isNew ? 'créer' : 'prendre'}
        value={typed}
        onInput={(value: string) => void update($, filter, () => value)}
        onSubmit={(value: string) => void pickRole($, pane, exact ? exact.name : shown.length === 1 && !isNew ? shown[0]!.name : value)} />
      {shown.slice(0, room).map(one => (
        <Button key={`role:${one.path}`} plain onPress={() => pickRole($, pane, one.name)}>
          {one.isManager ? <Text color="suggestion">{one.name}</Text> : one.name}<Text dimColor>{one.isManager ? ' · manager' : ''}{one.group ? (isEvery || !focus ? ` · ${one.group}` : '') : ' · transverse'}{S.fiche?.path === one.path ? ' (actuel)' : ''}</Text>
        </Button>
      ))}
      {shown.length > room && <Text dimColor>… {shown.length - room} autres : tape pour filtrer</Text>}
      {focus && others > 0 && (
        <Button key="role:every" plain onPress={() => update($, everyRole, () => !isEvery)}>
          <Text dimColor>{isEvery ? `▸ seulement le groupe « ${focus} »` : `▸ tous les groupes (${others} de plus)`}</Text>
        </Button>
      )}
      {isNew && <Text color="warning">Entrée : créer la fiche « {typed.trim()} »{focus ?? S.dirGroup ? ` dans le groupe « ${focus ?? S.dirGroup} »` : ''}</Text>}
      {pane === ROLE_PANE && sessionLine($, e)}
      {pane === ROLE_PANE && <Box gap={2}>{sessionButtons($, e)}</Box>}
    </Box>
  )
}

// La session elle-même : son nom (/rename), son groupe et d'où il vient, son identifiant.
function sessionLine($: any, e: any) {
  const { Text } = $.ui.resolve(e)
  const group = S.group ? `groupe ${S.group} (${S.fiche?.group ? 'du rôle' : 'du dossier'})` : isTransverse() ? 'aucun groupe (rôle transverse)' : 'aucun groupe'
  return <Text key="session-line" dimColor>Session « {S.name ?? 'sans nom'} » (/rename) · {group} · id {S.sid.slice(0, 8)} · profil {S.profile}</Text>
}

// Ce que la session reçoit : la pile des fichiers d'instructions, et sa mémoire.
function sessionButtons($: any, e: any) {
  const { Text, Button } = $.ui.resolve(e)
  return [
    <Button key="to-stack" plain onPress={() => update($, view, () => 'stack')}><Text dimColor>▸ consignes reçues : {stackSummary()}</Text></Button>,
    <Button key="to-memory" plain onPress={() => openMemory($)}>
      <Text dimColor>▸ mémoire</Text>{S.memoryWarn ? <Text color="warning"> ⚠ lourde</Text> : ''}
    </Button>,
  ]
}

// Ouvre un fichier d'instructions (fiche, CLAUDE.md) dans l'éditeur du bureau, détaché ;
// la session le relit dès qu'il est enregistré.
// Seulement un fichier Markdown, lien résolu : le gestionnaire par défaut d'un autre
// type (un fichier importé par @) pourrait exécuter quelque chose.
async function editFile($: any, path: string) {
  const real = (await $.process.run(['realpath', '--', path])).stdout.trim()
  if (!path.endsWith('.md') || !real.endsWith('.md')) {
    $.ui.toast(`${path} n'est pas un fichier Markdown : pas d'ouverture.`)
    return
  }
  const out = await $.process.run(['setsid', '-f', 'xdg-open', real])
  $.ui.toast(out.exitCode === 0 ? `${path.replace(S.home, '~')} ouvert dans l'éditeur : la session le relit dès qu'il est enregistré.` : `Ouverture refusée : ${out.stderr.trim()}`)
}

// Les fichiers que le mod écrit lui-même (annuaire, tâches) : réécrits sans cesse, pas à modifier à la main.
function isEditable(path: string) {
  return path.startsWith('/') && path.endsWith('.md') && !path.startsWith(`${S.base}/`)
}

// La fiche du rôle en place, en pleine largeur, et ce qu'on peut en faire.
async function ficheView($: any, e: any) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const fiche = S.fiche!
  return (
    <Box flexDirection="column">
      <Text dimColor>{titleOf(fiche)} · {fiche.group ? `groupe ${fiche.group}` : 'transverse'} · {fiche.path}</Text>
      <Box gap={2}>
        <Button key="fiche:other" plain autoFocus onPress={() => update($, view, () => 'role')}><Text dimColor>▸ changer de rôle</Text></Button>
      </Box>
      {sessionLine($, e)}
      <Box gap={2}>{sessionButtons($, e)}</Box>
      <Text>{fiche.text}</Text>
    </Box>
  )
}

function stackSummary() {
  if (!injected.length) return 'connues au prochain tour'
  const chars = injected.reduce((sum, one) => sum + one.content.length, 0)
  return `${injected.length} fichier${injected.length > 1 ? 's' : ''}, ${Math.round(chars / 1000)} k car.`
}

// La pile des fichiers d'instructions envoyés au dernier tour ; un fichier choisi se lit en entier.
async function stackView($: any, e: any, current: string) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const rows = Math.max(5, (e.viewport?.rows ?? 24) - 6)
  const back = (to: string, label: string) => (
    <Button key={`stack:back:${to}`} plain onPress={() => update($, view, () => to)}><Text dimColor>◂ {label}</Text></Button>
  )
  const open = current.startsWith('file:') ? injected.find(one => one.path === current.slice(5)) : undefined
  if (open) {
    return (
      <Box flexDirection="column">
        <Text dimColor>{open.kind} · {open.path}{open.parent ? ` · importé par ${open.parent}` : ''} · {open.content.length} car.</Text>
        <Box gap={2}>
          {isEditable(open.path) && <Button key="stack:edit" plain autoFocus onPress={() => editFile($, open.path)}>✎ modifier</Button>}
          {back('stack', 'la pile')}
        </Box>
        <Text>{open.content}</Text>
      </Box>
    )
  }
  return (
    <Box flexDirection="column">
      <Text dimColor>Envoyés au dernier tour, dans l'ordre : {stackSummary()}</Text>
      {injected.slice(0, rows).map(one => (
        <Button key={`stack:${one.path}`} plain onPress={() => update($, view, () => `file:${one.path}`)}>
          {one.path.replace(S.home, '~')}<Text dimColor> · {one.kind}{one.parent ? ' · importé' : ''} · {Math.round(one.content.length / 100) / 10} k</Text>
        </Button>
      ))}
      {back('card', S.fiche ? 'la fiche' : 'le choix du rôle')}
    </Box>
  )
}

// La mémoire de la session, lue par drift-lint à l'ouverture de la vue (pas à chaque dessin).
let memory: MemoryReport | { error: string } | undefined

async function openMemory($: any) {
  const dir = memoryDir(injected)
  try {
    memory = dir ? await memoryReport($, dir) : { error: injected.length ? 'Pas de mémoire chargée pour cette session (aucun MEMORY.md).' : 'Connue au prochain tour.' }
  } catch (err) {
    memory = { error: String((err as Error).message ?? err) }
  }
  await update($, view, () => 'memory')
  $.ui.invalidate('ui.render')
}

const LEVEL = { error: '✗', warn: '⚠' } as const

// Les fichiers de mémoire, du plus lourd au plus léger, et ce que drift-lint y relève ;
// un fichier s'ouvre dans l'éditeur. Le nettoyage guidé : skill yah:memory.
async function memoryView($: any, e: any) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const room = Math.max(6, (e.viewport?.rows ?? 24) - 8)
  const back = (
    <Box gap={2}>
      <Button key="memory:refresh" plain onPress={() => openMemory($)}><Text dimColor>↻ relire</Text></Button>
      <Button key="memory:back" plain onPress={() => update($, view, () => 'card')}><Text dimColor>◂ {S.fiche ? 'la fiche' : 'le choix du rôle'}</Text></Button>
    </Box>
  )
  if (!memory || 'error' in memory) return <Box flexDirection="column"><Text>{memory?.error ?? 'Pas encore lue.'}</Text>{back}</Box>
  const total = memory.files.reduce((sum, one) => sum + one.size, 0)
  const index = memory.files.find(one => one.name === 'MEMORY.md')
  const findings = memory.findings.slice(0, Math.ceil(room / 2))
  return (
    <Box flexDirection="column">
      <Text dimColor>{memory.dir.replace(S.home, '~')} · {memory.files.length} fichiers, {Math.round(total / 1024)} Ko · index {index ? Math.round(index.size / 100) / 10 : 0} k, relu à chaque session</Text>
      {S.memoryWarn && <Text color="warning">⚠ {S.memoryWarn}</Text>}
      {memory.findings.length ? (
        <Box flexDirection="column">
          <Text bold>drift-lint : {memory.findings.length} signalement(s)</Text>
          {findings.map((one, i) => (
            <Text key={`finding:${i}`} wrap="truncate-end"><Text color={one.level === 'error' ? 'error' : 'warning'}>{LEVEL[one.level]} {one.category}</Text> {one.file} : {one.message}</Text>
          ))}
          {memory.findings.length > findings.length && <Text dimColor>… {memory.findings.length - findings.length} autres : drift-lint memory {memory.dir}</Text>}
        </Box>
      ) : <Text color="success">✓ drift-lint : rien à signaler</Text>}
      <Text bold>Fichiers (✎ ouvre dans l'éditeur)</Text>
      {memory.files.slice(0, room - findings.length).map(one => (
        <Button key={`memory:${one.name}`} plain onPress={() => editFile($, one.path)}>
          {one.name}<Text dimColor> · {Math.round(one.size / 100) / 10} k</Text>
        </Button>
      ))}
      <Text dimColor>Nettoyer avec l'agent : /yah:memory</Text>
      {back}
    </Box>
  )
}

// Un appel d'un outil du mod : son résultat, ou son refus avec la raison.
export async function runTool($: any, e: any, tool: 'send' | 'task' | 'ask' | 'role') {
  // Rechargé à chaud, le mod relit d'abord l'identité de la session : avant, elle n'a ni identifiant ni rôle.
  if (!S.isStarted) return { deny: 'Le mod yah redémarre : réessaie dans quelques secondes.' }
  // Les paramètres de l'outil seuls, sans les clés que l'appel porte à côté (CALL_KEYS).
  const params = Object.fromEntries(Object.entries(e).filter(([name]) => !CALL_KEYS.includes(name)))
  try {
    if (tool === 'send') {
      checkParams(e, WRITE_TOOL, ['action', 'to', 'to_group', 'to_all', 'kind', 'subject', 'message', 'reply_to', 'blocking', 'priority', 'about', 'due', 'ref', 'id', 'ids', 'full'])
      return { result: await sendTool($, params) }
    }
    if (tool === 'task') {
      checkParams(e, TASK_TOOL, ['action', 'id', 'subject', 'description', 'status', 'result', 'priority', 'due', 'reminders', 'ref', 'queue', 'at', 'owner', 'assignee', 'blocking', 'starred', 'role', 'since', 'until', 'q', 'before'])
      // Une session sans rôle n'a pas de fils : sa liste reste sur le poste.
      if (!S.role) {
        for (const field of ['assignee', 'blocking', 'reminders', 'role', 'since', 'until', 'q', 'before']) if (e[field] !== undefined) throw new Error(`${field} : pour une session qui tient un rôle (/role <nom>).`)
        return { result: await todoTool($, params) }
      }
      return { result: await taskTool($, params) }
    }
    if (tool === 'ask') {
      checkParams(e, ASK_TOOL, ['action', 'id', 'subject', 'text', 'options', 'about', 'blocking', 'priority', 'kind'])
      return { result: await askTool($, params) }
    }
    checkParams(e, ROLE_TOOL, ['name', 'search', 'read', 'write', 'edit', 'text', 'version', 'group', 'manager', 'after', 'old_text', 'new_text', 'move', 'folder', 'tasks', 'etat', 'archive', 'unarchive', 'adopt', 'unadopt', 'model'])
    const place = { group: e.group === undefined ? undefined : String(e.group), manager: e.manager === undefined ? undefined : String(e.manager), after: e.after === undefined ? undefined : String(e.after) }
    if (e.search !== undefined) return { result: await searchRoles($, String(e.search)) }
    if (e.read !== undefined) return { result: await readText($, String(e.read)) }
    if (e.write !== undefined) {
      if (typeof e.text !== 'string') throw new Error('write : il faut text, le texte entier.')
      if (e.version !== undefined && !Number.isSafeInteger(e.version)) throw new Error('version : un nombre, celui que read donne.')
      return { result: await writeText($, String(e.write), e.text, e.version, place) }
    }
    if (e.edit !== undefined) {
      if (typeof e.old_text !== 'string' || typeof e.new_text !== 'string') throw new Error('edit : il faut old_text et new_text.')
      return { result: await editText($, String(e.edit), e.old_text, e.new_text) }
    }
    if (e.move !== undefined) return { result: await moveRole($, String(e.move), place) }
    if (e.folder !== undefined) return { result: await setFolder($, place.group, String(e.folder)) }
    if (e.adopt !== undefined) return { result: await adoptGroup($, String(e.adopt), true) }
    if (e.unadopt !== undefined) return { result: await adoptGroup($, String(e.unadopt), false) }
    if (e.tasks !== undefined) return { result: await viewsText($, await managedRole($, String(e.tasks), 'Lecture', 'tasks')) }
    if (e.etat !== undefined) return { result: await etatText($, String(e.etat)) }
    if (e.model !== undefined) return { result: await modelText($, String(e.model)) }
    if (e.archive !== undefined) return { result: await archiveRole($, String(e.archive), true) }
    if (e.unarchive !== undefined) return { result: await archiveRole($, String(e.unarchive), false) }
    return { result: await takeRole($, String(e.name ?? '')) }
  } catch (err: any) {
    return { deny: err?.message ?? String(err) }
  }
}

// ---------- Hooks ----------

// Les clés que l'appel d'un outil porte à côté de ses paramètres (ToolCallInput).
const CALL_KEYS = ['tool', 'tool_use_id', 'agentId', 'requestMeta']

// Un paramètre que l'outil ne connaît pas (une session qui garde une ancienne
// liste d'outils, par exemple) est refusé en le disant, jamais ignoré.
function checkParams(e: any, tool: string, own: string[]) {
  const unknown = Object.keys(e).filter(one => !CALL_KEYS.includes(one) && !own.includes(one))
  if (unknown.length) throw new Error(`Paramètre inconnu pour l'outil ${tool} : ${unknown.join(', ')}. Ses paramètres : ${own.join(', ')}.`)
}

// Un battement à la fois. Suspendu plus de BEAT_STUCK_MS (un appel qui attendrait
// la fin d'un tour), il est signalé une fois : la session paraîtrait fermée au registre.
const BEAT_STUCK_MS = 60000
// Le processus Claude Code de la session : le parent des commandes que le mod lance.
async function claudePid($: any): Promise<number> {
  const out = await $.process.run(['sh', '-c', 'echo $PPID; tr "\\0" " " < /proc/$PPID/cmdline'])
  const [pid, command = ''] = out.stdout.split('\n')
  if (out.exitCode !== 0 || !/claude/.test(command)) throw new Error(`processus de la session introuvable (${out.stderr.trim() || command})`)
  return Number(pid)
}

let isBeating = false
let beatSince = 0
let isStuckTold = false
async function beat($: any) {
  const now = await $.clock.now()
  if (isBeating) {
    if (now - beatSince > BEAT_STUCK_MS && !isStuckTold) {
      isStuckTold = true
      await tickFailed($, new Error(`battement suspendu depuis ${Math.round((now - beatSince) / 1000)} s à l'étape ${S.tickStep ?? '?'} : la session paraît fermée au registre`))
    }
    return
  }
  isBeating = true
  isStuckTold = false
  beatSince = now
  await tick($).catch((err: any) => tickFailed($, err)).finally(() => { isBeating = false })
}
let lastTickError = ''
async function tickFailed($: any, err: any) {
  const text = String(err?.stack ?? err).slice(0, 2000)
  const line = JSON.stringify({ t: await $.clock.now(), sid: S.sid, error: text })
  await $.process.run(['sh', '-c', 'printf "%s\\n" "$1" >> "$2"', 'sh', line, `${S.base}/errors.log`])
  if (text === lastTickError) return
  lastTickError = text
  $.ui.toast(`session : le battement a échoué (${(text.split('\n')[0] ?? '').slice(0, 160)})`)
}


export const register: Register = (on, options) => {
  setChime(options.waitingChime)
  // Un battement qui échoue ne se tait pas : l'erreur va au journal du poste, et une
  // fois par message différent en toast, sans quoi la session cesse d'être vue ouverte en silence.
  on('session.start', async ($, e, next) => {
    S.home = (await $.env.get('HOME')) ?? ''
    S.base = `${S.home}/.local/state/claude-pool`
    S.machine = await machineName($)
    S.pid = await claudePid($)
    // Le nouvel identifiant n'est posé qu'avec l'identité lue (loadIdentity) : un outil ou un tour
    // pendant le démarrage l'inscrirait sinon avec un rôle vide, que loadIdentity relirait ensuite.
    const sid = await $.session.id()
    S.cwd = await $.session.root()
    injected = await read($, stack)
    S.memoryDir = memoryDir(injected)
    S.configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${S.home}/.claude`
    S.profile = S.configDir.replace(/^.*\/\.claude-?/, '') || 'claude'
    S.claudeProfile = (await $.env.get('CLAUDE_PROFILE')) || undefined
    const transcript = (await $.session.info()).transcriptPath ?? ''
    S.dirGroup = await findDirGroup($)
    const args = await launchArgs($)
    S.isOneShot = args.includes('-p') || args.includes('--print')
    S.isBackground = (await $.env.get('CLAUDE_CODE_SESSION_KIND')) === 'bg'
    WAKE.maxOpen = threshold('SESSION_WAKE_MAX_OPEN', await $.env.get('SESSION_WAKE_MAX_OPEN'), await defaultMaxOpen($))
    WAKE.minFreeGb = threshold('SESSION_WAKE_MIN_FREE_GB', await $.env.get('SESSION_WAKE_MIN_FREE_GB'), 4)
    await loadIdentity($, sid, transcript)
    await resumeTurn($)
    S.isStarted = true
    // Un rendu des consignes fait avant ce démarrage (rechargement à chaud) n'avait pas la fiche du rôle :
    // le contexte est redemandé, pour qu'elle revienne dès la requête suivante.
    if (!S.isOneShot && lacksFiche(injected)) await askContext($)
    // L'ouverture ou la reprise de la session (pas un rechargement du mod) : le rappel des tâches est dû.
    if (!S.isOneShot) await noteStart($)
    S.group = groupOf()
    await $.command.register({ name: 'role', description: 'Cette session et son rôle : la fiche, le groupe, les consignes reçues, la mémoire ; /role <nom> pour prendre un rôle', argumentHint: '<nom>' })
    await $.command.register({ name: 'attend', description: `Vue d'ensemble : ce qui t'attend, avec un champ pour répondre, et les réponses à relire (aussi ${OVERVIEW_KEYS})` })
    await $.command.register({ name: 'taches', description: `Vue d'ensemble, sur les tâches de la session : chacune avec un champ pour la commenter (${TASKS_KEYS} : les déplier sous la conversation)` })
    await $.command.register({ name: HISTORY_COMMAND, description: `Historique du rôle, dans la liste dépliée au-dessus de l'invite (${TASKS_KEYS}, puis →) : /${HISTORY_COMMAND} <mots> pour chercher`, argumentHint: '<mots>' })
    await $.command.register({ name: 'redemarrer', description: 'Redémarrer cette session avec sa conversation (un connecteur ou un réglage changé ne se voit qu\'après) : elle repart dans son onglet dès qu\'elle est au repos ; /redemarrer <profil> la relance sur ce profil, par claude-helper', argumentHint: '[profil]' })
    // Les noms des outils (WRITE_TOOL, ROLE_TOOL, TASK_TOOL, ASK_TOOL de state.ts) sont écrits ici en
    // toutes lettres : le contrôle du mod veut lire dans ce fichier ce que $.tool.register déclare.
    await $.tool.register({
      name: 'send',
      isDeferred: false,
      description: 'Écrit à une autre session Claude Code, désignée par son rôle (l\'identifiant de sa fiche, celui de l\'annuaire), sur n\'importe quelle machine, même fermée : '
        + 'yah le garde, et sa machine la rouvre pour une demande. kind dit ce que c\'est : demande (un travail ; son porteur la range, puis la clôt avec un résultat que tu reçois ; '
        + 'blocking si tu ne peux plus avancer sans elle) ou info (à lire). reply_to écrit dans un fil existant (une réponse, une précision), sans kind ni to. subject : la ligne que l\'annonce montre. '
        + 'Écris le message nu, sans en-tête « X → Y » ni signature : le mod dit qui l\'envoie. '
        + 'Ce qui t\'arrive s\'annonce par une ligne, comme un tour ; action read (id, ou ids pour plusieurs) le lit et pose l\'accusé. Tes demandes et leurs suites : l\'outil ' + TASK_TOOL + '. Pour la personne : l\'outil ' + ASK_TOOL + '. '
        + 'À préférer à SendMessage dès que la destinataire peut être fermée.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['send', 'read'], description: 'Défaut : send' },
          to: { type: 'string', description: 'send : le rôle destinataire (ex. « ol cto »), sans machine ; absent pour reply_to' },
          to_group: { type: 'string', description: 'send, au lieu de to : un groupe ; une demande va alors à son manager' },
          to_all: { type: 'boolean', description: 'send, au lieu de to : une info pour tous les rôles' },
          kind: { type: 'string', enum: ['demande', 'info'], description: 'send : demande (un travail, que son porteur clôt) ou info (à lire)' },
          subject: { type: 'string', description: 'send : le sujet, en une ligne (120 caractères au plus), lisible sans le message' },
          message: { type: 'string', description: 'send : le message, lisible sans le contexte de cette session' },
          reply_to: { type: 'number', description: 'send : écrit dans ce fil (son numéro, ou celui d\'un de ses messages), sans kind ni to' },
          blocking: { type: 'boolean', description: 'send, demande : tu ne peux plus avancer sans elle' },
          priority: { type: 'string', enum: ['P1', 'P2', 'P3'], description: 'send, demande : la priorité' },
          about: { type: 'string', description: 'send, demande : une clé courte et stable du sujet (minuscules, chiffres, « . » et « - », 40 au plus) ; yah refuse une seconde demande ouverte de toi sur le même' },
          due: { type: 'string', description: 'send, demande : l\'échéance, AAAA-MM-JJ' },
          ref: { type: 'string', description: 'send, demande : le renvoi vers la source (URL https d\'une issue, d\'une page de documentation)' },
          id: { type: 'number', description: 'read : le numéro du fil, ou d\'un de ses messages' },
          ids: { type: 'array', items: { type: 'number' }, description: 'read : plusieurs numéros (50 au plus)' },
          full: { type: 'boolean', description: 'read : true pour le fil entier ; sinon, les seuls messages nouveaux pour ton rôle' },
        },
      },
    })
    await $.tool.register({
      name: 'role',
      isDeferred: false,
      description: 'Les rôles des sessions du poste : prendre le sien (name), chercher qui tient quoi (search), lire les tâches d\'un exécutant (tasks, pour un manager), l\'état de tout son arbre sans interrompre personne (etat, pour un manager). '
        + 'Les fiches de rôle et les textes des groupes vivent dans yah, pas dans des fichiers : les lire (read), les changer (edit : un passage ; write : tout le texte, ou un texte neuf). '
        + 'Un texte se désigne par « <rôle> » (sa fiche) ou « <groupe>/<texte> » : brief (ce qui est donné à tout le groupe), en cours (cap et priorités, managers seuls). '
        + 'L\'organigramme se déduit du manager de chaque rôle : un rôle se déplace ou se range par move ; est manager un rôle qui a des rôles actifs sous lui, ou qui n\'en a aucun au-dessus. '
        + 'Sans nom : le rôle en place et les fiches disponibles. Avec un nom : prend ce rôle ; changer de rôle demande l\'accord de la personne. '
        + 'Fiche absente : l\'outil dit comment la créer, à rédiger avec la personne avant de l\'écrire. '
        + 'yah propose des modèles de rôle (model) : lis celui du poste avant d\'écrire une fiche ou d\'y ajouter un travail, puis adapte-le au projet.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Nom du rôle à prendre (ex. « ol cto ») ; vide pour voir le rôle en place et les fiches' },
          search: { type: 'string', description: 'Au lieu de prendre un rôle : les rôles de tous les groupes dont le nom, le groupe ou la phrase contient ce texte (« * » : tous), avec leur état (ouverte, fermée, personne)' },
          read: { type: 'string', description: 'Au lieu de prendre un rôle : le texte entier et sa version, « <rôle> » ou « <groupe>/<texte> »' },
          edit: { type: 'string', description: 'Au lieu de prendre un rôle : remplace dans ce texte old_text (présent une seule fois) par new_text' },
          old_text: { type: 'string', description: 'edit : le passage à remplacer, exactement tel qu\'il est' },
          new_text: { type: 'string', description: 'edit : ce qui le remplace' },
          write: { type: 'string', description: 'Au lieu de prendre un rôle : écrit tout ce texte (text), sur la version lue (version) ; sans version, crée un texte neuf' },
          text: { type: 'string', description: 'write : le texte entier' },
          version: { type: 'number', description: 'write : la version lue par read, que ton texte remplace ; absente pour un texte neuf' },
          group: { type: 'string', description: 'write d\'une fiche neuve, move : le groupe du rôle (« _ » : transverse ; défaut, celui de la session) ; folder : le groupe' },
          manager: { type: 'string', description: 'write d\'une fiche neuve, move : le rôle au-dessus de lui (« » : aucun)' },
          after: { type: 'string', description: 'write d\'une fiche neuve, move : le rôle du même groupe qui le précède dans l\'ordre d\'affichage (« » : le premier)' },
          move: { type: 'string', description: 'Au lieu de prendre un rôle : déplace ou range ce rôle (group, manager, after : ce qui change)' },
          folder: { type: 'string', description: 'Au lieu de prendre un rôle : le dossier de travail du groupe (group), un chemin sous le dossier des projets (workspaceRoot de client.json) ; « » le retire' },
          tasks: { type: 'string', description: 'Au lieu de prendre un rôle : les quatre vues de ce rôle (outil task, list), en lecture seule. Réservé à un manager, pour un rôle sous lui, directement ou non' },
          etat: { type: 'string', description: 'Au lieu de prendre un rôle : l\'état des rôles sous toi dans l\'arbre, toutes machines, en un appel (vide : tous ; un nom : ce rôle, ou le tien), tiré des fils : session ouverte ou fermée, machine, demande en cours, files, J\'attends avec leur ancienneté, dernières clôtures avec leur résultat. Réservé au manager pour les autres rôles' },
          archive: { type: 'string', description: 'Au lieu de prendre un rôle : archive ce rôle sur toutes les machines (la personne confirme) ; sa session ne s\'ouvre plus, ne se réveille plus, ne reçoit plus de messages ; yah garde sa fiche' },
          unarchive: { type: 'string', description: 'Au lieu de prendre un rôle : remet ce rôle archivé en service (la personne confirme)' },
          adopt: { type: 'string', description: 'Au lieu de prendre un rôle : adopte ce groupe de yah sur cette machine (la personne confirme) : ses rôles y deviennent disponibles, ses textes des consignes' },
          unadopt: { type: 'string', description: 'Au lieu de prendre un rôle : quitte ce groupe sur cette machine (la personne confirme) ; rien n\'est supprimé dans yah' },
          model: { type: 'string', description: 'Au lieu de prendre un rôle : un modèle de rôle de yah (« * » : la liste ; un nom : son texte entier)' },
        },
      },
    })
    await $.tool.register({
      name: 'task',
      isDeferred: false,
      description: 'Les demandes que ton rôle porte, et celles qu\'il attend, en quatre vues (list) : Nouvelles (arrivées et pas encore rangées, ou un message non lu), '
        + 'Maintenant (dans l\'ordre, la première en cours ; les priorités de la personne, ★, en tête : elles te sont rappelées jusqu\'à ce qu\'elles soient finies), Plus tard (datée, elle revient seule en maintenant le jour dit ; sinon, quand on l\'y passe), J\'attends (tes demandes chez un autre). '
        + 'Ranger une Nouvelle, ou changer une place : move (queue, at). Un travail qui dure : découpe-le en tâches à toi (create), à l\'impératif et dans tes mots. '
        + 'Clore : update, status completed avec result (ce qui est fait, avec le commit ou le lien), ou dropped avec la raison ; une demande reçue, sa clôture arrive à son auteur ; la tienne chez un autre, dropped la retire. '
        + 'Passer à un autre rôle : update, assignee. Chaque message que la personne tape devient une demande en maintenant, close seule à la fin du tour qui y répond. '
        + 'Un engagement suivi ailleurs (une issue) : ref. Une demande que tu suis pour une personne extérieure : owner (dans J\'attends). get lit un fil. '
        + 'archive cherche dans ce qui est fini, demandes closes et infos, où ton rôle a pris part (q, since, until) ; sa réponse dit comment lire un échange entier et avoir la suite. '
        + 'Manager : role, pour un rôle sous toi. Ce que tu attends de la personne : l\'outil ' + ASK_TOOL + '. Une session sans rôle garde une liste sur son poste.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'move', 'archive'], description: 'Défaut : list' },
          id: { type: 'number', description: 'get, update, move : le numéro' },
          subject: { type: 'string', description: 'create : la tâche en une ligne, à l\'impératif, lisible par la personne sans le fil' },
          description: { type: 'string', description: 'create : le détail, si besoin' },
          status: { type: 'string', enum: ['completed', 'dropped', 'pending'], description: 'update : completed (faite), dropped (abandonnée, ou ta demande retirée), pending (rouverte)' },
          result: { type: 'string', description: 'update, avec status : ce qui est fait (avec le commit ou le lien), ou pourquoi tu y renonces' },
          queue: { type: 'string', enum: ['now', 'later'], description: 'create (défaut now), move : la file' },
          at: { type: 'number', description: 'create, move : la place dans la file, 1 pour la tête (now : la demande en cours) ; absente, au bout' },
          priority: { type: 'string', enum: ['P1', 'P2', 'P3', ''], description: 'create, update : la priorité (vide la retire)' },
          due: { type: 'string', description: 'create, update : l\'échéance, AAAA-MM-JJ (vide la retire)' },
          reminders: { type: 'array', items: { type: 'string' }, description: 'create, update : les jours où elle revient en maintenant, AAAA-MM-JJ ([] les retire)' },
          ref: { type: 'string', description: 'create, update : le renvoi vers la source (URL https d\'une issue GitHub, d\'une page de documentation), au lieu d\'en recopier le contenu (vide le retire)' },
          owner: { type: 'string', description: 'create, update : la personne extérieure pour qui tu la suis (vide le retire)' },
          assignee: { type: 'string', description: 'update : passe la demande à ce rôle (elle y arrive en Nouvelles)' },
          blocking: { type: 'boolean', description: 'update, ta demande chez un autre : tu ne peux plus avancer sans elle' },
          starred: { type: 'boolean', description: 'update : true en fait une priorité de la personne (★), seulement si elle vient de te le demander ; elle seule retire l\'étoile, sur le site' },
          role: { type: 'string', description: 'Manager : le rôle sous toi dont tu lis ou ranges les demandes ; absent, le tien' },
          q: { type: 'string', description: 'archive : des mots, cherchés dans le sujet, les messages et les noms des rôles ; un nombre : la fin d\'un numéro' },
          since: { type: 'string', description: 'archive : depuis ce jour, AAAA-MM-JJ' },
          until: { type: 'string', description: 'archive : jusqu\'à ce jour compris, AAAA-MM-JJ' },
          before: { type: 'string', description: 'archive : la suite, le repère que donne la page d\'avant' },
        },
      },
    })
    await $.tool.register({
      name: 'ask',
      isDeferred: false,
      description: 'Ce que tu veux de la personne sans t\'arrêter : une question qui peut attendre (ask, avec les 2 ou 3 réponses que tu proposes, la recommandée d\'abord ; blocking si tu ne peux plus avancer sans elle), '
        + 'ou ce qu\'elle doit lire et n\'a sans doute pas vu (tell). Affiché dans un bandeau au-dessus de son invite et sur sa page /boite (téléphone compris) jusqu\'à ce qu\'elle y réponde, d\'un côté ou de l\'autre ; sa réponse t\'arrive comme un tour. '
        + 'Une question ne se pose qu\'une fois : about, une clé stable de son sujet, fait refuser par yah une seconde question ouverte sur le même sujet. '
        + 'Urgent, ou tu ne peux plus avancer sans elle : AskUserQuestion. Tes tâches : l\'outil ' + TASK_TOOL + '. Pour une autre session : l\'outil ' + WRITE_TOOL + '. close : retirer une question qui n\'a plus lieu d\'être ; list : ce qui l\'attend de toi.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['ask', 'tell', 'close', 'list'], description: 'Défaut : list' },
          subject: { type: 'string', description: 'ask, tell : le sujet, en une ligne' },
          text: { type: 'string', description: 'Lu par la personne hors contexte, au-dessus de son invite : des mots qu\'elle comprend sans le fil, sans jargon. ask : ta question ; tell : ce qu\'elle doit lire ; close : pourquoi, si utile' },
          options: { type: 'array', items: { type: 'string' }, description: 'ask : 2 ou 3 réponses courtes (80 caractères au plus), la recommandée d\'abord' },
          about: { type: 'string', description: 'ask : une clé courte et stable du sujet (ex. « mise-en-ligne-0.63 » ; minuscules, chiffres, « . » et « - », 40 au plus)' },
          blocking: { type: 'boolean', description: 'ask : tu ne peux plus avancer sans sa réponse' },
          priority: { type: 'string', enum: ['P1', 'P2', 'P3'], description: 'ask : la priorité' },
          id: { type: 'number', description: 'close : le numéro' },
        },
      },
    })
    // Le battement ne tient pas dans le budget de 10 s du démarrage : un premier battement
    // lent (grosses conversations, beaucoup de sessions) le faisait couper, et la session
    // restait sans battement jusqu'à sa relance. Il part à côté, un seul à la fois.
    $.clock.every(BEAT_MS, () => void beat($))
    void beat($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    S.doneAt = undefined
    S.askingSince = undefined
    S.isMailTurn = LINE_HEAD.test(String((e as any).text ?? ''))
    // Un tour de la personne : la session réveillée est reprise, elle reste ouverte.
    if (!S.isMailTurn) S.wokenAt = undefined
    const kind = (e as any).origin?.kind
    // Une fois tapé par la personne, le tour reste le sien jusqu'à sa fin, même si une
    // notification (tâche de fond, sous-agent) s'insère ensuite : ses demandes s'y ferment.
    const isPerson = (kind === 'composer' || kind === 'bridge') && !S.isMailTurn && !(e as any).isMeta && !(e as any).command
    if (isPerson && !(await read($, personTurn))) {
      const now = await $.clock.now()
      await update($, personTurn, () => now)
    }
    // La demande est rattachée au tour de la personne en cours : celui qu'elle ouvre, ou celui
    // qui tourne quand elle l'a tapée (le message reçu en cours de tour) ; sa fin la ferme.
    if (isPerson && !S.isOneShot) await personSays($, String((e as any).text ?? ''), await read($, personTurn)).catch(err => $.ui.toast(`yah, tâches : ${err?.message ?? err}`))
    await refreshFiche($).catch(() => undefined)
    return next(e)
  })


  // Les outils du mod, sous son nom.
  on('tool.run', { tool: 'mcp__yah__send' as any }, async ($, e: any) => runTool($, e, 'send'))
  on('tool.run', { tool: 'mcp__yah__task' as any }, async ($, e: any) => runTool($, e, 'task'))
  on('tool.run', { tool: 'mcp__yah__ask' as any }, async ($, e: any) => runTool($, e, 'ask'))
  on('tool.run', { tool: 'mcp__yah__role' as any }, async ($, e: any) => runTool($, e, 'role'))

  on('prompt.context', async ($, e, next) => {
    S.contextAt = await $.clock.now()
    if (S.contextCut) {
      S.contextCut = false
      await showStatus($)
    }
    const out = await next(e)
    const below: readonly any[] = out.instructionFiles ?? e.instructionFiles ?? []
    // Rechargé à chaud, le mod n'a pas encore relu l'identité de la session : sans rôle, il retirerait sa
    // fiche et l'annuaire. Il garde ses consignes du dernier rendu ; le démarrage redemande le contexte.
    // De même tant que la machine n'a pas de relève de yah (la première, ou un yah qui ne sert pas encore
    // GET /texts) : un cache vide les retirerait. La relève arrivée, la fiche change, et le contexte avec.
    if (!S.isStarted || !(await readReleve($))) {
      const kept = (await read($, stack)).filter(one => isOwnInstruction(one.path) && !below.some((other: any) => other.path === one.path))
      return kept.length ? { ...out, instructionFiles: [...below, ...kept] } : out
    }
    await refreshFiche($)
    await refreshDirectory($)
    await refreshChantier($)
    // La fiche de la session, l'annuaire de son groupe et le chantier du groupe, chacun s'il existe. Les
    // tâches et les fils n'y entrent plus : ils s'annoncent par une ligne, et un rappel (vues.ts).
    const added: { path: string; kind: 'user'; content: string }[] = []
    if (S.fiche) added.push({ path: S.fiche.path, kind: 'user', content: ficheText() })
    if (G.directory) added.push({ path: G.directory.path, kind: 'user', content: G.directory.text })
    if (G.chantier?.text) added.push({ path: G.chantier.path, kind: 'user', content: G.chantier.text })
    const files = [...below.filter((one: any) => !added.some(mine => mine.path === one.path)), ...added]
    await recordContext($, injected, files).catch(() => undefined)
    injected = files.map((one: any) => ({ path: one.path, kind: one.kind, content: one.content, ...(one.parent ? { parent: one.parent } : {}) }))
    await update($, stack, () => injected)
    await checkMemory($, injected)
    await showStatus($)
    return added.length ? { ...out, instructionFiles: files } : out
  })

  // Au travail : un tour de la session elle-même (pas d'un sous-agent) est en cours.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      S.busy = true
      T.turnStartAt = await $.clock.now()
      await update($, turnOn, () => T.turnStartAt)
      await writeEntry($).catch(() => undefined)
      // Un tour qui part d'une demande mise en file pendant le précédent est un tour de la personne,
      // et la demande lui est rattachée.
      const since = await read($, personTurn)
      const turnAt = since || await $.clock.now()
      if (e.text && !S.isMailTurn && (await turnTakes($, e.text, turnAt).catch(() => false))) {
        T.liveTurnAt = turnAt
        if (!since) await update($, personTurn, () => turnAt)
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (e.agentId === undefined) {
      S.busy = false
      await update($, turnOn, () => 0)
      S.askingSince = undefined
      // Un tour ouvert par le courrier d'une autre session a répondu à elle, pas à la personne.
      S.doneAt = e.reason === 'aborted' || S.isMailTurn ? undefined : await $.clock.now()
      S.lastTurnAt = await $.clock.now()
      // Une demande de prompt.context faite avant ce tour, et toujours sans appel à sa fin : un plugin
      // placé avant le mod l'a sautée, et la session n'a reçu ni sa fiche ni l'annuaire.
      // Un tour sans demande ne dit rien : le moteur n'appelle prompt.context que sur demande.
      const wanted = S.contextWanted ?? 0
      const isCut = e.reason !== 'aborted' && wanted > 0 && wanted < T.turnStartAt && (S.contextAt ?? 0) < wanted
      if (isCut !== !!S.contextCut) {
        S.contextCut = isCut
        await showStatus($)
      }
      await writeEntry($).catch(() => undefined)
      const since = await read($, personTurn)
      T.isPersonTurn = since > 0
      if (since) T.personTurnAt = since
      if (!S.isOneShot && e.reason !== 'aborted') {
        await turnEnds($, String(out.text ?? '')).catch(err => $.ui.toast(`yah, tâches : ${err?.message ?? err}`))
        await signalWaiting($).catch(err => $.ui.toast(`session, SESSION_WAITING_CMD : ${err?.message ?? err}`))
      }
      T.isPersonTurn = false
      T.liveTurnAt = 0
      T.turnStartAt = 0
      await update($, personTurn, () => 0)
      noteTurnEnd(e.reason === 'aborted')
    }
    return out
  })

  // Un résumé posé sur la conversation de la session (pas un précalcul, ni celle d'un sous-agent) :
  // il efface les tâches qu'elle avait sous les yeux ; le rappel part à la fin du tour qui suit.
  on('session.compact', async ($, e, next) => {
    const out = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && !(out as any).skip) noteCompacted()
    return out
  })

  // Fermée : /exit, /clear, une reprise ailleurs, ou un signal hors extinction de
  // la machine. Pendant une extinction (ou si on ne peut pas le savoir), elle
  // reste « perdue » : ouverte à l'arrêt, à rouvrir.
  on('session.end', async ($, e, next) => {
    const isShutdown = e.reason === 'other' && (await isStopping($))
    await writeEntry($, isShutdown ? undefined : await $.clock.now()).catch(() => undefined)
    return next(e)
  })

  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const row = statusRow($, e)
    if (!row) return next(e)
    const { Box } = $.ui.resolve(e)
    if (!e.props.text) return row
    return (
      <Box flexDirection="column">
        {await next(e)}
        {row}
      </Box>
    )
  })

  // Le bandeau, compact : les tâches de la session (en entier dans leur panneau, Maj+T), une ligne
  // grisée pour les réponses à relire (lues dans la vue d'ensemble), puis la question ou l'information
  // montrée, « T'attend » et le sujet sur une ligne, sa phrase qui compte, puis les boutons sur une
  // (A. Agrandir ouvre la vue d'ensemble, BAND_PANE). Le cadre masqué (C. Annuler, T.isBandHidden) :
  // à sa place, une ligne grisée, le nombre de ce qui attend et Maj+A.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const isRoleless = !S.fiche && (await roles($)).length > 0
    const task = T.band[T.bandAt]
    const isHidden = !!task && T.isBandHidden
    if (!isRoleless && !task && !hasTasks() && !T.reread.length && !T.isUnfolded) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    T.bandRequest = (e as any).requestId
    const text = task ? bandText(task) : undefined
    const now = await $.clock.now()
    const today = dayOf(now)
    // Repliée : les MINE_SHOWN premières tâches en cours ; sans tâche en cours, celles de « plus tard »,
    // sous leur titre. Au-delà, leur nombre, et celles en rouge, pour qu'une urgente ne disparaisse pas
    // sous « +N » ; puis le nombre des autres files.
    const isLaterShown = !T.isUnfolded && !T.mine.length && T.later.length > 0
    const shown = isLaterShown ? T.later : T.mine
    const hidden = T.isUnfolded ? [] : shown.slice(MINE_SHOWN)
    const hiddenUrgent = hidden.filter(one => one.urgency === 'high').length
    const others = T.isUnfolded ? [] : [
      hidden.length ? `+${hidden.length} ${isLaterShown ? 'plus tard' : 'maintenant'}` : '',
      T.news.length ? `${T.news.length} ${T.news.length > 1 ? 'nouvelles' : 'nouvelle'}` : '',
      T.later.length && !isLaterShown ? `${T.later.length} plus tard` : '',
      T.awaited.length ? `${T.awaited.length} j'attends` : '',
    ].filter(Boolean)
    return (
      <Box flexDirection="column">
        {(hasTasks() || T.isUnfolded) && <Text dimColor>Ce que la session fait · {TASKS_KEY} : {T.isUnfolded ? 'replier' : 'tout voir'} · {OVERVIEW_KEY} : ouvrir</Text>}
        {T.isUnfolded && viewsLine($, e)}
        {stalledLine($, e)}
        {isLaterShown && <Text dimColor>Rien en cours · plus tard ({T.later.length})</Text>}
        {T.isUnfolded ? (H.isShown ? historyLines($, e, now) : unfoldedLines($, e, today)) : shown.slice(0, MINE_SHOWN).map((one, at) => (
          <Text key={`folded:${one.id}`} wrap="truncate-end"><Text dimColor>{isLaterShown ? ' ' : at ? '○' : '◐'} </Text>{numberOf($, e, one.id)} {taskMarks($, e, one, today)}<Text dimColor>{clip(one.subject, 150)}</Text></Text>
        ))}
        {T.isUnfolded && unfoldedHelp($, e)}
        {others.length > 0 && (
          <Text>
            <Text dimColor>  {others.join(' · ')}</Text>
            {hiddenUrgent > 0 && <Text color={URGENCY_COLOR.high}> · dont {hiddenUrgent} {hiddenUrgent > 1 ? 'urgentes' : 'urgente'}</Text>}
          </Text>
        )}
        {T.reread.length > 0 && <Text dimColor>{T.reread.length} {T.reread.length > 1 ? 'réponses' : 'réponse'} à relire : {OVERVIEW_KEY}</Text>}
        {task && text && !isHidden && (
          <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1}>
            <Text wrap="truncate-end" maxLines={1}><Text bold color="warning">{bandHead()}</Text> · {numberOf($, e, task.id)} <Text bold>{clip(task.subject, 300)}</Text></Text>
            {text.said && <Text maxLines={BAND_LINES}>{bandGist(task, text.said)}</Text>}
            {bandControls($, e, task, false)}
          </Box>
        )}
        {isHidden && <Text dimColor>T'attend ({T.band.length}) · {OVERVIEW_KEY} : vue d'ensemble</Text>}
        {isRoleless && <Text color="warning">Pas de rôle : /role pour en choisir un</Text>}
      </Box>
    )
  })


  // /role seul : la fiche du rôle en place, à modifier, ou le choix d'un rôle s'il n'y en a pas.
  // /role <nom> : ce rôle, ou créer sa fiche.
  on('command.run', { command: 'role' }, async ($, e) => {
    await refreshFiche($)
    const asked = e.args.trim()
    if (!asked) {
      await update($, view, () => 'card')
      const opened = await $.ui.open({ id: ROLE_PANE, title: S.fiche ? `Rôle « ${S.fiche.name} »` : 'Rôle de cette session', focus: true, closeOnEscape: true })
      if (opened.isPlaced) return { text: S.fiche ? 'Fiche du rôle ouverte (Échap pour fermer).' : 'Choisis ou tape un rôle (Échap pour fermer).', isTextDisplayOnly: true }
      return { text: S.fiche ? currentRoleText() : `Pas de rôle.\n\n${await rolesText($)}`, isTextDisplayOnly: true }
    }
    // La fiche du rôle pris arrive par les consignes, relues à la requête suivante (askContext) : la
    // réponse de la commande ne la redonne pas.
    return { text: await chooseRole($, asked) }
  })

  // « /role h… » : les noms connus, espaces compris.
  on('prompt.autocomplete', async ($, e, next) => {
    const out = await next(e)
    const before = e.text.slice(0, e.cursor)
    const found = /^\/role (.*)$/.exec(before)
    if (!found) return out
    const typed = found[1] ?? ''
    const all = await roles($)
    const options = rolesOf(all, focusGroup(all)).map(one => ({ name: one.name, description: one.group ? `rôle${one.isManager ? ' manager' : ''} · ${one.group}` : 'rôle transverse' }))
    const mine = options
      .filter(one => key(one.name).startsWith(key(typed)) && key(one.name) !== key(typed))
      .map(one => ({ text: one.name.slice(typed.length - e.token.length), label: one.name, description: one.description }))
    return { suggestions: [...out.suggestions, ...mine] }
  })

  on('ui.render', { component: 'Pane', requestId: ROLE_PANE }, async ($, e) => {
    const current = await read($, view)
    if (current === 'stack' || current.startsWith('file:')) return stackView($, e, current)
    if (current === 'memory') return memoryView($, e)
    return S.fiche && current !== 'role' ? ficheView($, e) : rolePicker($, e, ROLE_PANE)
  })

  on('ui.render', { component: 'Pane', requestId: BAND_PANE }, async ($, e) => bandPane($, e))

  // /attend : la vue d'ensemble, en secours de Maj+A et de ctrl+x g.
  on('command.run', { command: 'attend' }, async ($) => {
    await openPane($, BAND_PANE)
    return { text: 'Vue d\'ensemble ouverte (Échap pour fermer).', isTextDisplayOnly: true }
  })

  // /redemarrer : la session repart dans son onglet, avec sa conversation (restart.ts).
  on('command.run', { command: 'redemarrer' }, async ($, e) => ({ text: await restart($, e.args.trim()), isTextDisplayOnly: true }))

  // /historique <mots> : la liste se déplie sur l'historique du rôle, qui cherche ces mots (sans mots : tout).
  on('command.run', { command: HISTORY_COMMAND }, async ($, e) => {
    if (!S.role) return { text: 'Pas de rôle, pas d\'historique : /role pour en prendre un.', isTextDisplayOnly: true }
    const words = e.args.trim()
    T.isUnfolded = true
    await searchHistory($, words)
    return { text: `${words ? `Historique : « ${words} »` : 'Historique du rôle'}, au-dessus de l'invite (${TASKS_KEY} pour le replier).`, isTextDisplayOnly: true }
  })

  // /taches : la vue d'ensemble, sur la première tâche de la session.
  on('command.run', { command: 'taches' }, async ($) => {
    const first = paneItems(BAND_PANE).find(isTaskItem)
    await openPane($, BAND_PANE, first?.key)
    return { text: first ? 'Vue d\'ensemble ouverte sur les tâches (Échap pour fermer).' : 'Vue d\'ensemble ouverte : la session n\'a pas de tâche (Échap pour fermer).', isTextDisplayOnly: true }
  })

  // ctrl+x g, ctrl+x t, Maj+A, Maj+E, Maj+C, Maj+T et les chiffres (bandKey) : depuis l'invite (Maj +
  // chiffre même quand elle n'est pas vide, les lettres seulement sur une invite vide) ; depuis la vue
  // d'ensemble (Maj + chiffre même quand le curseur est dans un champ, un chiffre seul dans un champ
  // de réponse vide, les lettres seulement hors d'un champ), où haut et bas changent d'élément ; ou
  // depuis le bandeau qui a le clavier (ctrl+x tab), où un chiffre, avec ou sans Maj, presse son bouton.
  on('ui.key', { component: 'Prompt' } as any, async ($, e: any, next) => bandKey($, e, next, 'prompt'))
  on('ui.key', { component: 'Pane', requestId: BAND_PANE } as any, async ($, e: any, next) => bandKey($, e, next, 'pane'))
  on('ui.key', { component: 'AbovePrompt' } as any, async ($, e: any, next: any) => bandKey($, e, next, 'band'))
}
