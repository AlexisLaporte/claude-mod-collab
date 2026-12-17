import { refreshDirectory } from './directory'
import { adoptSession, retryForkRole, syncGroup } from './identity'
import { deliverMail, inboxDir, wakeDeferred } from './mail'
import { writeEntry } from './registry'
import { refreshFiche } from './roles'
import { S } from './state'
import { showStatus } from './status'
import { refreshTasks } from './tasks'
import { terminal, where } from './terminal'
import { CHUNK, lastTitle } from './util'

// ---------- Battement ----------

const TERM_MS = 30000
// Un /rename lancé attend la fin du tour en cours : on ne le relance qu'après ce délai.
const RENAME_MS = 60000
// Une session rouverte par un réveil se referme après ce délai sans activité ni geste de la personne.
const WOKEN_IDLE_MS = 30 * 60 * 1000

export async function tick($: any) {
  const now = await $.clock.now()
  const sid = await $.session.id()
  if (sid !== S.sid) await adoptSession($, sid)
  S.tickStep = 'retryForkRole'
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
  S.tickStep = 'refreshFiche'
  await refreshFiche($)
  S.tickStep = 'syncGroup'
  await syncGroup($)
  S.tickStep = 'refreshDirectory'
  await refreshDirectory($)
  S.tickStep = 'writeEntry'
  await writeEntry($)
  S.tickStep = 'showStatus'
  await showStatus($)
  S.tickStep = 'refreshTasks'
  await refreshTasks($)
  S.tickStep = 'deliverMail'
  await deliverMail($)
  S.tickStep = 'sleepIfWokenIdle'
  await sleepIfWokenIdle($, now)
  S.tickStep = 'wakeDeferred'
  await wakeDeferred($, now)
}

// Une session rouverte par un réveil, que personne n'a reprise, se referme après
// WOKEN_IDLE_MS sans tour ni question ; sa conversation reste à rouvrir.
async function sleepIfWokenIdle($: any, now: number) {
  if (!S.wokenAt || S.busy || S.askingSince || (!S.term && !S.isBackground)) return
  if (now - Math.max(S.wokenAt, S.lastTurnAt ?? 0) < WOKEN_IDLE_MS) return
  if (await $.fs.exists(inboxDir(S.sid)) && (await $.fs.list(inboxDir(S.sid))).length) return
  S.wokenAt = undefined
  await writeEntry($, now)
  if (S.isBackground) await $.process.run(['claude', 'stop', S.sid.slice(0, 8)], { timeoutMs: 30000 })
  else await terminal($, 'close', S.term!.place)
}
