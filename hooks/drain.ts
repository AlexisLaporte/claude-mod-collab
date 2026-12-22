import { S } from './state'
import type { Task, TaskList } from './state'
import { bandMachine } from './threads'
import type { Header } from './threads'
import { readTasks, writeTasks } from './tasks'
import { clip, key, readJson, stableUuid, writeAtomic } from './util'
import {
  PERSON, ThreadRefused, alert, changeThread, isUnreachable, closeThread, forgetKept, forgetLetter, keptItems, logOnce, openThread, threadHeaders,
  writeThread, yahThreadRead, yahThreads,
} from './yah'
import type { Kept, Opening, Queued } from './yah'

// ---------- Le vidage de ce que le mod d'attente a gardé ----------
// Pendant la bascule, le mod d'attente a gardé dans l'état de la session ce que yah refusait : ses
// lettres (file), les réponses et fermetures de la personne dans le bandeau, ses gestes sur un message
// (kept), et la liste de son rôle avec sa base. Chaque session vide les siens, une fois, sur les fils :
// sous la clé d'idempotence d'origine (ou une clé stable), pour qu'un vidage repris ne double rien.
// Un refus définitif de yah est dit et l'objet retiré ; un refus qui tient à la requête (version,
// précondition, forme : KEEP_STATUSES) est dit et l'objet gardé ; yah injoignable, la suite au
// battement suivant.

class Pause extends Error {}
// L'objet reste sur le poste, dit : le vidage passe au suivant, et le reprendra à la prochaine session.
class Keep extends Error {}
// Des refus qui ne disent rien de l'objet, seulement de la requête : il ne se perd pas sur eux.
const KEEP_STATUSES = [412, 422, 428]

// Un geste du vidage : fait, refusé (dit, puis oublié, ou gardé : Keep), ou remis (yah injoignable : Pause).
async function attempt($: any, what: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work()
  } catch (err: any) {
    if (err instanceof ThreadRefused && KEEP_STATUSES.includes(err.status)) {
      await alert($, `${what} : refusé par yah au vidage (${clip(err.message, 300)}) ; gardé sur le poste, rien n'est perdu.`)
      throw new Keep()
    }
    if (err instanceof ThreadRefused) {
      await alert($, `${what} : refusé par yah au vidage (${clip(err.message, 300)}) ; retiré du poste.`)
      return
    }
    if (isUnreachable(err)) throw new Pause()
    throw err
  }
}

// Une adresse d'avant (rôle, « rôle@machine », identifiant de session) : le rôle. yah résout la machine.
function actorOf(to: string | undefined): string {
  return String(to ?? '').trim().replace(/^@/, '').replace(/@[^@]*$/, '')
}

// Une lettre gardée, sur les fils : une réponse devient un message de son fil, le reste ouvre un fil
// (tache : demande ; bloque : demande bloquante ; question : demande à la personne ; fait, info : info).
async function drainLetter($: any, one: Queued) {
  const body = one.body
  const what = `message pour ${one.where} (« ${clip(body.subject, 120)} »)`
  await attempt($, what, async () => {
    if (body.kind === 'reponse') {
      await writeThread($, body.replyTo!, { text: body.text ?? '' }, { idempotencyKey: one.key })
      return
    }
    const to = { actor: actorOf(body.to) }
    const opening: Opening = body.kind === 'fait' || body.kind === 'info'
      ? { kind: 'info', to, subject: body.subject, text: body.text }
      : { kind: 'demande', to, subject: body.subject, text: body.text, ...(body.kind === 'bloque' ? { blocking: true } : {}),
          ...(body.options ? { options: body.options } : {}), ...(body.about ? { about: body.about } : {}) }
    await openThread($, opening, { idempotencyKey: one.key })
  })
  await forgetLetter($, one)
}

// Le fil d'un message, tel que yah le montre à cette session ; undefined s'il ne le montre pas.
async function threadOf($: any, id: number) {
  return (await yahThreads($, [id]))[0]
}

// Une réponse ou une fermeture de la personne, gardée sans avoir été vérifiée : elle ne part en son nom
// que si la question est encore ouverte, adressée à la personne par ce rôle, et posée depuis ce poste.
// Elle couvre la lettre à laquelle elle répond (upTo) : un message écrit depuis par un autre la fait
// refuser par yah, et la question reste ouverte au bandeau.
async function drainPerson($: any, one: Kept & { channel: 'bandeau' }) {
  const id = one.kind === 'answer' ? one.body.replyTo! : one.id
  const thread = await threadOf($, id)
  const isMine = !!thread && !!S.role && key(thread.author ?? '') === key(S.role) && bandMachine(thread) === S.machine
  if (!thread || !isMine) {
    await logOnce($, `yah : réponse de la personne au n° ${id} non transmise au vidage : ce n'est pas une question de « ${S.role ?? '?'} » posée d'ici`)
    return
  }
  const isQuestion = thread.kind === 'demande' && thread.assignee === PERSON
  if (isQuestion && thread.status !== 'ouverte') {
    await logOnce($, `yah : réponse de la personne au n° ${thread.id} non transmise : la question est déjà close`)
    return
  }
  const what = `réponse de la personne au n° ${thread.id}`
  await attempt($, what, async () => {
    if (one.kind === 'gesture') {
      // Lu (une info) ou écartée (une question).
      if (!isQuestion) await yahThreadRead($, thread.id, thread.messages.at(-1)!.id, 'bandeau')
      else await closeThread($, thread.id, 'abandonnee', 'écartée sans réponse', { channel: 'bandeau', version: thread.version, idempotencyKey: one.key, upTo: id })
      return
    }
    const choice = one.body.choice
    // Un choix clôt la demande côté yah : le message ne porte que lui.
    if (choice !== undefined && choice !== null) await writeThread($, thread.id, { choice, upTo: id }, { channel: 'bandeau', idempotencyKey: one.key })
    else await closeThread($, thread.id, 'faite', one.body.text || 'répondu', { channel: 'bandeau', version: thread.version, idempotencyKey: one.key, upTo: id })
  })
}

// Un geste de la session sur un message : lu ; fermé par sa destinataire (sans objet) ; retiré par son auteur.
async function drainGesture($: any, one: Kept & { kind: 'gesture' }) {
  const what = `geste « ${one.gesture} » sur le message ${one.id}`
  await attempt($, what, async () => {
    if (one.gesture === 'read') return yahThreadRead($, one.id, one.id)
    const thread = await threadOf($, one.id)
    if (!thread) return
    const isCarrier = !!S.role && key(thread.assignee ?? '') === key(S.role)
    if (one.gesture === 'withdraw' && thread.status === 'ouverte') {
      await closeThread($, thread.id, 'abandonnee', 'retirée par son auteur', { version: thread.version, idempotencyKey: one.key })
    } else if (one.gesture === 'close' && thread.status === 'ouverte' && isCarrier) {
      await closeThread($, thread.id, 'abandonnee', 'sans objet', { version: thread.version, idempotencyKey: one.key })
    } else if (thread.messages.length) {
      await yahThreadRead($, thread.id, thread.messages.at(-1)!.id)
    }
  })
}

// ---------- La liste du rôle ----------
// Restée sur le poste avec sa base (la dernière liste acceptée par yah, celle que la conversion a
// reprise) : l'écart entre les deux est rejoué en gestes sur les fils. Une tâche ouverte à la
// conversion est un fil vivant, retrouvé par son ancien couple (rôle, numéro).

function queueOf(list: TaskList, id: number): 'now' | 'later' | undefined {
  return list.now.includes(id) ? 'now' : list.later.includes(id) ? 'later' : undefined
}

async function replayTask($: any, role: string, task: Task, base: TaskList | undefined, local: TaskList, byTask: Map<number, Header>) {
  const before = base?.tasks.find(one => one.id === task.id && one.createdAt === task.createdAt)
  const isClosed = task.status === 'completed' || task.status === 'dropped'
  const keyOf = (gesture: string) => stableUuid(`${role}/${task.id}/${task.createdAt}/${gesture}`)
  // Une demande tapée qui a déjà son fil, ou répondue et à relire par la personne : elle vit dans yah,
  // rien à rejouer.
  if (task.thread !== undefined || task.status === 'to_read') return
  if (!before) {
    // Née sur le poste pendant la bascule : un fil neuf, à soi (une demande de la personne : par l'invite).
    if (isClosed) return
    const queue = queueOf(local, task.id) ?? 'now'
    const opening: Opening = { kind: 'demande', to: { actor: role }, subject: clip(task.subject, 120), queue,
      ...(task.description ? { text: task.description } : {}), ...(task.priority ? { priority: task.priority } : {}),
      ...(task.due ? { due: task.due } : {}), ...(task.ref ? { ref: task.ref } : {}) }
    await attempt($, `tâche « ${clip(task.subject, 80)} »`, () => openThread($, opening, { idempotencyKey: keyOf('open'), ...(task.isRequest ? { channel: 'invite' as const } : {}) }))
    return
  }
  const header = byTask.get(task.id)
  if (!header || header.status !== 'ouverte') return
  const what = `tâche n° ${task.id} « ${clip(task.subject, 80)} »`
  if (isClosed) {
    const status = task.status === 'completed' ? 'faite' : 'abandonnee'
    await attempt($, what, () => closeThread($, header.id, status, task.result || (status === 'faite' ? 'faite' : 'abandonnée'), { version: header.version, idempotencyKey: keyOf('close') }))
    return
  }
  const queue = queueOf(local, task.id)
  const change = {
    ...(queue && queue !== queueOf(base!, task.id) ? { queue } : {}),
    ...(task.priority !== before.priority ? { priority: task.priority ?? null } : {}),
    ...(task.due !== before.due ? { due: task.due ?? null } : {}),
    ...(task.ref !== before.ref ? { ref: task.ref ?? null } : {}),
  }
  if (Object.keys(change).length) await attempt($, what, () => changeThread($, header.id, change, header.version))
}

// Une liste du rôle restée de la bascule : sa base existe encore (la 0.78 n'en écrit plus), et ce poste
// ne l'a pas déjà vidée (marqueur). Sinon, la liste est la liste courante du rôle (ses demandes tapées) :
// rien à vider.
function drainedMark(role: string) {
  return `${S.base}/yah/vidages/${encodeURIComponent(key(role))}`
}

export async function leftoverList($: any, role: string, list: string, base: string): Promise<{ list: string; base: string } | undefined> {
  if (await $.fs.exists(drainedMark(role))) return undefined
  return (await $.fs.exists(base)) ? { list, base } : undefined
}

// La liste du rôle restée de la bascule, rejouée sur les fils, une fois. La liste courante n'est jamais
// retirée : elle est réécrite sans ce qui vient d'être rejoué (ses demandes tapées, qui ont leur fil,
// restent) ; la base est retirée et le vidage noté.
async function drainList($: any, paths: { list: string; base: string }) {
  const role = S.role
  if (!role) return
  const local: TaskList | undefined = await readJson($, paths.list)
  if (!local) return
  const known = await readJson($, paths.base)
  const base: TaskList | undefined = known?.base
  // Sans base, rien ne dit ce qui a changé : chaque tâche passerait pour neuve et serait recréée.
  if (!base) return
  const byTask = new Map((await threadHeaders($)).filter(one => one.task && key(one.task.role) === key(role)).map(one => [one.task!.id, one]))
  let isKept = false
  for (const task of local.tasks) {
    try {
      await replayTask($, role, task, base, local, byTask)
    } catch (err) {
      if (!(err instanceof Keep)) throw err
      isKept = true
    }
  }
  // Ouverte dans la base, absente de la liste : close sur le poste pendant que yah refusait de la retirer,
  // donc encore ouverte dans yah. Jamais close à l'aveugle (ni comment, ni avec quel résultat) : dite, sa
  // session la clôt.
  const left = (base?.tasks ?? []).filter(one => !local.tasks.some(mine => mine.id === one.id) && byTask.get(one.id)?.status === 'ouverte')
  if (left.length) {
    const said = left.map(one => `n° ${byTask.get(one.id)!.id} « ${clip(one.subject, 80)} »`).join(', ')
    await alert($, `« ${role} » : ${left.length > 1 ? 'des tâches closes' : 'une tâche close'} sur le poste pendant la bascule, encore ouverte${left.length > 1 ? 's' : ''} dans yah : ${said}. Sa session les clôt (outil task, action update) si elles sont finies.`)
  }
  // Une tâche gardée garde la liste et sa base : la reprise rejoue le reste sous les mêmes clés, sans doublon.
  if (isKept) return
  // Relue juste avant d'écrire : une demande tapée entre-temps reste.
  const owner = decodeURIComponent(paths.list.slice(paths.list.lastIndexOf('/') + 1).replace(/\.json$/, ''))
  const current = await readTasks($, owner)
  const kept = current.tasks.filter(one => one.thread !== undefined)
  const ids = new Set(kept.map(one => one.id))
  await writeTasks($, { ...current, tasks: kept, now: current.now.filter(id => ids.has(id)), later: current.later.filter(id => ids.has(id)) }, owner)
  await $.fs.remove(paths.base)
  await $.process.run(['mkdir', '-p', `${S.base}/yah/vidages`])
  await writeAtomic($, drainedMark(role), String(await $.clock.now()))
}

// Un passage du vidage, au battement : tout ce que la session a gardé, dans l'ordre où elle l'a écrit,
// puis la liste de son rôle. yah injoignable : la suite au passage suivant.
// Rend true quand tout est parti (ou dit), false si yah injoignable a remis la suite.
export async function drainWaiting($: any, listPaths?: { list: string; base: string }): Promise<boolean> {
  if (S.isOneShot || !S.isStarted) return false
  try {
    const { letters, kept } = await keptItems($)
    const all = [...letters.map(one => ({ at: one.at, letter: one })), ...kept.map(one => ({ at: one.at, kept: one }))].sort((a, b) => a.at - b.at)
    for (const one of all) {
      if ('letter' in one && one.letter) {
        await drainLetter($, one.letter).catch(err => { if (!(err instanceof Keep)) throw err })
        continue
      }
      const item = (one as { kept: Kept }).kept
      try {
        if (item.channel === 'bandeau') await drainPerson($, item as Kept & { channel: 'bandeau' })
        else if (item.kind === 'gesture') await drainGesture($, item)
      } catch (err) {
        if (err instanceof Keep) continue
        throw err
      }
      await forgetKept($, item)
    }
    if (listPaths) await drainList($, listPaths)
    return true
  } catch (err) {
    if (err instanceof Pause) return false
    throw err
  }
}
