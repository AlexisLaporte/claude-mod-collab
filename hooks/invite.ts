import { S } from './state'
import type { Task } from './state'
import { clip, key, plainText } from './util'
import { ThreadRefused, closeThread, logOnce, openThread, reopenThread, threadHeaders } from './yah'

// ---------- Ce que la personne tape à l'invite (canal invite) ----------
// Une demande tapée par la personne (tasks.ts, personSays) reste sur le poste, rattachée à son tour,
// pour l'écran (réponse à relire si un autre tour la recouvre). Dans une session qui tient un rôle, elle
// est aussi une demande de la personne à ce rôle dans yah, rangée en « maintenant » (yah, étape 3,
// « Tours tapés par la personne ») : elle n'est jamais oubliée, et yah la donne déjà lue par le rôle.
// Le mod la clôt à la fin du tour qui y répond, avec le début de la réponse ; sa clôture n'entre pas
// dans les Nouvelles de la personne, et elle ne vaut jamais accord auprès d'une autre session.

const TEXT_MAX = 4000
const RESULT_MAX = 500

// Les ouvertures en cours, par demande locale : la fin du tour peut venir avant la réponse de yah.
const opening = new Map<number, Promise<number | undefined>>()

// Ouvre le fil de la demande, sans retenir le tour ; note son numéro dans la demande locale.
export function openTyped($: any, task: Task, text: string, note: (taskId: number, thread: number) => Promise<void>) {
  if (!S.role) return
  const promise = (async () => {
    // yah veut un sujet d'une ligne, sans caractère de contrôle (une tabulation tapée le ferait refuser).
    const subject = clip(plainText(task.subject).replace(/\s+/g, ' ').trim(), 120) || 'Demande tapée à l\'invite'
    const header = await openThread($, { kind: 'demande', to: { actor: S.role! }, subject, text: text.trim().slice(0, TEXT_MAX), queue: 'now' },
      { channel: 'invite', idempotencyKey: crypto.randomUUID() })
    await note(task.id, header.id)
    return header.id
  })().catch(async (err: any) => {
    await logOnce($, `yah : la demande tapée « ${clip(task.subject, 80)} » n'a pas été ouverte (${clip(String(err?.message ?? err), 300)})`)
    return undefined
  })
  opening.set(task.id, promise)
  void promise.finally(() => opening.delete(task.id))
}

async function threadOf(task: Task): Promise<number | undefined> {
  return task.thread ?? (await opening.get(task.id))
}

// La demande a eu sa réponse : son fil est clos, avec le début de la réponse, si la session ne l'a ni
// rangée en « plus tard », ni passée, ni close elle-même.
export async function closeTyped($: any, task: Task, answer: string) {
  const id = await threadOf(task)
  if (id === undefined || !S.role) return
  const header = (await threadHeaders($)).find(one => one.id === id)
  if (!header || header.status !== 'ouverte' || header.queue !== 'now' || key(header.assignee ?? '') !== key(S.role)) return
  const result = clip(answer.replace(/\s+/g, ' ').trim(), RESULT_MAX) || 'Répondu dans la session.'
  await closeThread($, id, 'faite', result, { version: header.version, idempotencyKey: crypto.randomUUID() }).catch(async (err: any) => {
    // Changée entre-temps (412) : quelqu'un l'a touchée, elle reste comme elle est.
    if (err instanceof ThreadRefused && err.status === 412) return
    await logOnce($, `yah : la demande tapée n° ${id} n'a pas été close (${clip(String(err?.message ?? err), 300)})`)
  })
}

// Un tour reprend une demande close par la fin du tour d'avant (tapée pendant qu'il tournait) : son fil
// est rouvert, et la fin de ce tour-ci lui donnera sa vraie réponse.
export async function reopenTyped($: any, task: Task) {
  const id = await threadOf(task)
  if (id === undefined) return
  const header = (await threadHeaders($)).find(one => one.id === id)
  if (header?.status === 'ouverte') return
  await reopenThread($, id, 'reprise par le tour suivant', { idempotencyKey: crypto.randomUUID() })
    .catch((err: any) => logOnce($, `yah : la demande tapée n° ${id} n'a pas été rouverte (${clip(String(err?.message ?? err), 300)})`))
}
