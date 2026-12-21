import { measureMemory } from './memory'
import { refreshDirectory } from './directory'
import { adoptSession, retryForkRole, syncGroup } from './identity'
import { deliverMail, hasMail, wakeDeferred } from './mail'
import { adoptOldLinks } from './links'
import { syncBand } from './person'
import { followState, writeEntry } from './registry'
import { refreshFiche } from './roles'
import { S } from './state'
import { showStatus } from './status'
import { refreshTasks } from './tasks'
import { terminal, where } from './terminal'
import { CHUNK, lastTitle } from './util'
import { flushOwn, syncRoleTasks, yahBeat } from './yah'

// ---------- Battement ----------

const TERM_MS = 30000
// Un /rename lancé attend la fin du tour en cours : on ne le relance qu'après ce délai.
const RENAME_MS = 60000
// Une session rouverte par un réveil se referme après ce délai sans activité ni geste de la personne.
const WOKEN_IDLE_MS = 30 * 60 * 1000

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
  await step($, 'writeEntry')
  await writeEntry($)
  await step($, 'showStatus')
  await showStatus($)
  await step($, 'refreshTasks')
  await refreshTasks($)
  await step($, 'flushOwn')
  // La file de la session : seule elle renvoie ce qu'elle a écrit ; une erreur ne retient pas le reste.
  await flushOwn($).catch((err: any) => tellOnce($, `collab, file du courrier : ${err?.message ?? err}`))
  await step($, 'adoptOldLinks')
  // Les liens de la 0.65 entrent dans les tâches avant que la liste parte dans yah.
  await adoptOldLinks($).catch((err: any) => tellOnce($, `collab, liens du bandeau : ${err?.message ?? err}`))
  await step($, 'syncRoleTasks')
  // La liste du rôle part dans yah, ou y est reprise : une erreur ne retient pas le reste.
  await syncRoleTasks($).catch((err: any) => tellOnce($, `collab, tâches du rôle et yah : ${err?.message ?? err}`))
  await step($, 'syncBand')
  // Une erreur ici (des liens illisibles) ne doit retenir ni le courrier ni le bail : dite, une fois.
  await syncBand($).catch((err: any) => tellOnce($, `collab, bandeau et yah : ${err?.message ?? err}`))
  await step($, 'deliverMail')
  await deliverMail($)
  await step($, 'sleepIfWokenIdle')
  await sleepIfWokenIdle($, now)
  await step($, 'wakeDeferred')
  await wakeDeferred($, now)
  // yah : le travail réseau part à côté, sans retenir le battement.
  await step($, 'yah')
  await yahBeat($, now)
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
  if (!S.wokenAt || S.busy || S.askingSince || (!S.term && !S.isBackground)) return
  if (now - Math.max(S.wokenAt, S.lastTurnAt ?? 0) < WOKEN_IDLE_MS) return
  if (await hasMail($, S.sid)) return
  S.wokenAt = undefined
  await writeEntry($, now)
  if (S.isBackground) await $.process.run(['claude', 'stop', S.sid.slice(0, 8)], { timeoutMs: 30000 })
  else await terminal($, 'close', S.term!.place)
}
