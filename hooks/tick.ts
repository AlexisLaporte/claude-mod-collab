import { measureMemory } from './memory'
import { refreshDirectory } from './directory'
import { adoptSession, nameAfterRole, retryForkRole, syncGroup } from './identity'
import { drainWaiting, leftoverList } from './drain'
import { chime } from './chime'
import { followState, wakeMarkPath, writeEntry } from './registry'
import { refreshLink } from './link'
import { screensBeat } from './screens'
import { refreshFiche } from './roles'
import { S } from './state'
import { showStatus } from './status'
import { refreshTasks, taskOwner, tasksPath } from './tasks'
import { terminal, where } from './terminal'
import { CHUNK, lastTitle } from './util'
import { deliverLine, fetchBandBodies, replayBand } from './vues'
import { wakeForThreads } from './wake'
import { roleTasksPath, threadsReady, yahBeat } from './yah'

// ---------- Battement ----------

const TERM_MS = 30000
// Un /rename lancé attend la fin du tour en cours : on ne le relance qu'après ce délai.
const RENAME_MS = 60000
// Une session rouverte par un réveil se referme après ce délai sans activité ni geste de la personne.
const WOKEN_IDLE_MS = 30 * 60 * 1000
const WOKEN_MARK_MS = 10 * 60 * 1000

// La durée de chaque étape du battement ; un battement de plus de SLOW_MS est noté
// dans le journal des erreurs, étape par étape.
const SLOW_MS = 1000
const DIRECTORY_MS = 30000
let directoryAt = 0
const MEMORY_MS = 60000
let memoryAt = 0
let stepAt = 0
let steps: [string, number][] = []
async function step($: any, name: string) {
  const now = await $.clock.now()
  if (S.tickStep) steps.push([S.tickStep, now - stepAt])
  S.tickStep = name
  stepAt = now
}

export async function tick($: any) {
  steps = []
  S.tickStep = undefined
  await step($, 'start')
  const startedAt = stepAt
  await tickSteps($)
  await step($, 'end')
  const total = stepAt - startedAt
  if (total > SLOW_MS) {
    const detail = steps.filter(([, ms]) => ms >= 50).map(([name, ms]) => `${name} ${ms} ms`).join(', ')
    const line = JSON.stringify({ t: stepAt, sid: S.sid, slow: `battement lent : ${total} ms (${detail})` })
    await $.process.run(['sh', '-c', 'printf "%s\\n" "$1" >> "$2"', 'sh', line, `${S.base}/errors.log`])
  }
}

async function tickSteps($: any) {
  const now = await $.clock.now()
  const sid = await $.session.id()
  if (sid !== S.sid) await adoptSession($, sid)
  await step($, 'retryForkRole')
  await retryForkRole($)
  // /rename en plein tour se met en file d'attente : on le lance session libre,
  // une fois, et on ne le relance que s'il n'a toujours rien donné après RENAME_MS.
  if (S.pendingName && (await lastTitle($, S.transcript, CHUNK)) === S.pendingName) {
    S.pendingName = undefined
    S.renameAt = undefined
  }
  if (S.pendingName && !S.busy && (!S.renameAt || now - S.renameAt > RENAME_MS)) {
    S.renameAt = now
    // Sans attendre : /rename attend la fin du tour en cours, et le battement ne doit jamais s'arrêter.
    void $.command.run({ command: 'rename', args: S.pendingName }).catch((err: any) => $.ui.toast(`session : /rename refusé (${String(err)})`))
  }
  if (now - S.termAt > TERM_MS) {
    S.term = await where($).catch(() => S.term)
    S.termAt = now
    if (!S.pendingName) S.name = (await lastTitle($, S.transcript, CHUNK)) ?? S.name
    await nameAfterRole($, now)
  }
  await step($, 'refreshFiche')
  await refreshFiche($)
  await step($, 'syncGroup')
  await syncGroup($)
  await step($, 'refreshDirectory')
  // L'annuaire ne bouge qu'avec les fiches et les groupes : recalculé toutes les DIRECTORY_MS, et à chaque tour.
  if (now - directoryAt > DIRECTORY_MS) {
    directoryAt = now
    await refreshDirectory($)
  }
  await step($, 'measureMemory')
  if (now - memoryAt > MEMORY_MS) {
    memoryAt = now
    await measureMemory($)
  }
  await step($, 'followState')
  await followState($)
  await chime($, now)
  await step($, 'writeEntry')
  await refreshLink($)
  await writeEntry($)
  await step($, 'showStatus')
  await showStatus($)
  await step($, 'refreshTasks')
  await refreshTasks($)
  await step($, 'drainWaiting')
  // Ce que le mod d'attente a gardé part sur les fils, une fois ; une erreur ne retient pas le reste.
  await drainOnce($).catch((err: any) => tellOnce($, `collab, vidage de ce qui était gardé : ${err?.message ?? err}`))
  await step($, 'fetchBandBodies')
  await fetchBandBodies($).catch((err: any) => tellOnce($, `collab, bandeau et yah : ${err?.message ?? err}`))
  await step($, 'replayBand')
  replayBand($, now)
  await step($, 'noteWoken')
  await noteWoken($, now)
  await step($, 'deliverLine')
  await deliverLine($).catch((err: any) => tellOnce($, `collab, ligne des fils : ${err?.message ?? err}`))
  await step($, 'sleepIfWokenIdle')
  await sleepIfWokenIdle($, now)
  await step($, 'wakeForThreads')
  await wakeForThreads($, now)
  // yah : le travail réseau part à côté, sans retenir le battement.
  await step($, 'yah')
  if (await yahBeat($, now)) screensBeat($, now)
}

// Le vidage de ce que le mod d'attente a gardé : à chaque battement jusqu'à ce qu'il aboutisse (yah
// injoignable, il reprend au suivant). La liste du rôle attend que les fils soient relevés sur le poste :
// sans eux, ses écarts ne retrouveraient pas leur fil.
let isDrained = false
async function drainOnce($: any) {
  if (isDrained || !S.isStarted || S.isOneShot) return
  const isReady = await threadsReady($)
  // La liste du rôle attend que les fils soient relevés, et qu'aucun tour ne soit en cours : elle est
  // réécrite, et le tour y note ses demandes tapées.
  const isListTime = !!S.role && isReady && !S.busy
  const lists = isListTime ? await leftoverList($, S.role!, tasksPath(taskOwner()), roleTasksPath(S.role!)) : undefined
  if (!(await drainWaiting($, lists))) return
  if (!S.role || isListTime) isDrained = true
}

// Rouverte par un réveil (le marqueur posé par wake.ts, avec l'heure du réveil) : elle se refermera seule
// si personne ne la reprend. Un marqueur plus vieux que WOKEN_MARK_MS ne vient pas de cette ouverture
// (une réouverture ratée, puis une reprise par la personne) : retiré sans effet.
async function noteWoken($: any, now: number) {
  if (!S.sid || !S.base) return
  const mark = wakeMarkPath(S.sid)
  if (!(await $.fs.exists(mark))) return
  const at = Number(await $.fs.read(mark).catch(() => 0))
  await $.fs.remove(mark)
  if (now - at <= WOKEN_MARK_MS) S.wokenAt = now
}

// Une erreur dite une fois par session, jusqu'à ce qu'elle change.
let toldError = ''
function tellOnce($: any, text: string) {
  if (text === toldError) return
  toldError = text
  $.ui.toast(text)
}

// Une session rouverte par un réveil, que personne n'a reprise, se referme après
// WOKEN_IDLE_MS sans tour ni question ; sa conversation reste à rouvrir.
async function sleepIfWokenIdle($: any, now: number) {
  if (!S.wokenAt || S.busy || S.askingSince || !S.term) return
  if (now - Math.max(S.wokenAt, S.lastTurnAt ?? 0) < WOKEN_IDLE_MS) return
  S.wokenAt = undefined
  await writeEntry($, now)
  await terminal($, 'close', S.term.place)
}
