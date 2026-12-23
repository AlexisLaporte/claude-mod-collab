import { closeTyped, openTyped, reopenTyped } from './invite'
import { screenOf } from './vues'
import { PRIORITIES, S, T, ASK_TOOL, TASK_TOOL } from './state'
import type { Task, TaskList, TaskPriority, TaskStatus } from './state'
import { QUEUES, isClosed, normalize, place, purgeClosed, settle, tasksOf } from './queues'
import type { Queue } from './queues'
import { clip, cut, hhmm, key, plain, stableUuid, textBeforeTool, writeAtomic } from './util'
import { openThread } from './yah'
import { idleSince } from './registry'
import { idleMinutes, idleText } from './urgency'
import { forPerson } from './fils'
import { awaitedNames, viewsOf } from './threads'
import { threadHeaders } from './yah'

// La réponse gardée pour le bandeau, qui la montre en entier ou réduite.
const ANSWER_MAX = 6000
// Ce que la session a écrit avant une question, gardé pour la vue d'ensemble (Task.context).
const CONTEXT_MAX = 4000

// ---------- Tâches ----------
// La liste du poste, tenue par le mod (et non celle de Claude Code). Pour une session qui tient un
// rôle, les tâches sont des fils (outils.ts, vues.ts) : la liste ne garde que ce que la personne a tapé
// (chaque message de REQUEST_MIN caractères ou plus devient aussi une demande d'elle au rôle, invite.ts)
// et l'écran qui en découle (les réponses à relire). Une session sans rôle n'a que cette liste : elle y
// tient ses tâches, et ce qui attend la personne s'affiche au bandeau, où elle le ferme ou y répond.

export const MINE_SHOWN = 5
// Un message plus court (« ok », « go ») n'est pas une demande.
const REQUEST_MIN = 20
const TITLE_MAX = 120

// Le titre d'une demande tapée : la première ligne du texte de la personne, hors des blocs collés
// (<pasted_content …> … </pasted_content …>) ; un message fait seulement de texte collé prend la
// première ligne utile de ce texte.
const PASTED = /<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>/g
const PASTED_TAG = /^<\/?pasted_content\b[^>]*>$/
export function typedTitle(text: string): string {
  const firstLine = (part: string) => part.split('\n').map(line => line.trim()).find(line => line && !PASTED_TAG.test(line))
  const own = firstLine(text.replace(PASTED, '\n'))
  const line = own ?? firstLine([...text.matchAll(PASTED)].map(match => match[1]).join('\n')) ?? ''
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line
}
const TASK_STATE: Record<TaskStatus, string> = {
  pending: 'à faire', to_read: 'à lire', to_you: 'à toi', completed: 'fait', dropped: 'abandonné',
}
const QUEUE_NAME: Record<Queue, string> = { now: 'maintenant', later: 'plus tard' }

// Juste après un rechargement du mod, son état n'est pas encore relu : la liste
// d'une session sans rôle serait prise pour la sienne, d'où l'erreur.
// Ce qui attend la personne dans une liste du poste (une session sans rôle n'en pose plus) : hors de l'outil task.
const PERSON_HAS_IT: TaskStatus[] = ['to_you', 'to_read']

// La liste gardée sur ce poste sous un ancien nom du rôle.
export async function followTasks($: any, formerNames: string[]) {
  for (const former of formerNames) if (ownerOf(former, S.sid) !== taskOwner()) await moveTasksToRole($, ownerOf(former, S.sid))
}

export function taskOwner(role: string | undefined = S.role): string {
  if (!S.base || !S.sid || !S.isStarted) throw new Error('Le mod yah redémarre : réessaie dans quelques secondes.')
  return ownerOf(role, S.sid)
}

function ownerOf(role: string | undefined, sid: string) {
  return role ? `role-${key(role)}` : `sid-${sid}`
}

export function tasksPath(owner: string) {
  return `${S.base}/tasks/${encodeURIComponent(owner)}.json`
}

// Le fichier absent : aucune tâche. Illisible : une erreur, jamais une liste vide qui le masquerait.
export async function readTasks($: any, owner: string = taskOwner()): Promise<TaskList> {
  const path = tasksPath(owner)
  if (!(await $.fs.exists(path))) return emptyList()
  const data = JSON.parse(await $.fs.read(path))
  if (typeof data?.next !== 'number' || !Array.isArray(data?.tasks)) throw new Error(`${path} : il faut { "next": 1, "tasks": [] }`)
  return normalize(data)
}

export function emptyList(): TaskList {
  return { next: 1, tasks: [], now: [], later: [] }
}

// Chaque écriture applique la règle des files (queues.ts).
export async function writeTasks($: any, list: TaskList, owner: string = taskOwner()) {
  settle(list, await $.clock.now())
  const made = await $.process.run(['mkdir', '-p', `${S.base}/tasks`])
  if (made.exitCode !== 0) throw new Error(`${S.base}/tasks : ${made.stderr.trim()}`)
  await writeAtomic($, tasksPath(owner), `${JSON.stringify(list, null, 2)}\n`)
}

// resultMax : le texte d'une question ou d'une réponse coupé (le fichier envoyé à chaque changement
// de la liste) ; entier dans le bandeau et l'outil task (get).
// La priorité, l'échéance et le renvoi d'une tâche, à la suite de son sujet.
function marksOf(task: Task) {
  return [task.priority ?? '', task.owner ? `porteur ${task.owner}` : '', task.due ? `${task.owner ? 'attendue' : 'échéance'} ${task.due}` : '', task.ref ? `ref ${task.ref}` : '']
    .filter(Boolean).map(one => ` · ${one}`).join('')
}

// Le jour (AAAA-MM-JJ, heure du poste), pour les échéances.
export function dayOf(ms: number) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

// La file d'une tâche à faire, ou son porteur.
function placeOf(list: TaskList, task: Task) {
  if (task.owner) return `porteur ${task.owner}`
  const queue = QUEUES.find(one => list[one].includes(task.id))
  if (!queue) return TASK_STATE[task.status]
  return queue === 'now' && list.now[0] === task.id ? 'en cours' : `${QUEUE_NAME[queue]}, ${list[queue].indexOf(task.id) + 1}`
}

export function taskLine(task: Task, resultMax = Infinity, list?: TaskList) {
  const result = task.result && [...task.result].length > resultMax ? `${[...task.result].slice(0, resultMax).join('').trimEnd()}… (entier : ${TASK_TOOL} get ${task.id})` : task.result
  const notes = [task.isRequest ? `demande de ${task.by}, ${hhmm(task.createdAt)}` : '',
    result ? `${task.status === 'to_you' ? 'question' : 'réponse'} : ${result}` : ''].filter(Boolean).join(' ; ')
  const state = list && task.status === 'pending' ? placeOf(list, task) : TASK_STATE[task.status]
  return `#${task.id} [${state}] ${task.subject}${marksOf(task)}${notes ? ` (${notes})` : ''}`
}

// priority, due et ref de l'outil, vérifiés comme yah les vérifie ; une chaîne vide retire le champ
// (update), normal aussi pour la priorité.
function markFields(e: any, task: Task) {
  if (e.priority !== undefined) {
    const priority = String(e.priority)
    if (priority && !(PRIORITIES as readonly string[]).includes(priority)) throw new Error(`priority : ${PRIORITIES.join(', ')}.`)
    task.priority = priority ? priority as TaskPriority : undefined
  }
  if (e.due !== undefined) {
    const due = String(e.due)
    const date = /^\d{4}-\d{2}-\d{2}$/.test(due) ? new Date(`${due}T00:00:00Z`) : undefined
    if (due && !(date && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(due))) throw new Error('due : une date AAAA-MM-JJ.')
    task.due = due || undefined
  }
  if (e.ref !== undefined) {
    const ref = String(e.ref)
    if (ref && !(/^https:\/\/\S+$/.test(ref) && ref.length <= 500)) throw new Error('ref : une URL https (500 caractères au plus), vers la source de la tâche.')
    task.ref = ref || undefined
  }
  if (e.owner !== undefined) {
    const owner = String(e.owner).trim()
    if (owner.length > 80) throw new Error('owner : le nom de la personne qui porte la tâche, 80 caractères au plus.')
    task.owner = owner || undefined
  }
}

// La tâche en cours : la première de « maintenant » que la session a lue.
export function currentTask(): Task | undefined {
  return T.mine.find(one => !one.isToRead)
}

export async function refreshTasks($: any) {
  if (!S.isStarted) return
  const list = await readTasks($).catch(() => emptyList())
  // Une session qui tient un rôle : ses tâches et son bandeau viennent des fils (vues.ts) ; sa liste du
  // poste ne garde que les demandes tapées par la personne, pour l'écran (réponses à relire).
  const screen = await screenOf($).catch(() => undefined)
  // Affichées : les tâches que la session s'est données, dans ses mots ; les messages
  // de la personne restent notés pour la session, sans s'afficher comme tâches.
  const nextMine = screen ? screen.mine : tasksOf(list, 'now').filter(one => !one.isRequest)
  // Pour la liste dépliée : les trois autres files ; une session sans rôle n'a que son « plus tard ».
  const lists = screen ? { news: screen.news, later: screen.later, awaited: screen.awaited } : { news: [], later: tasksOf(list, 'later'), awaited: [] }
  const isListsChanged = JSON.stringify(lists) !== JSON.stringify({ news: T.news, later: T.later, awaited: T.awaited })
  Object.assign(T, lists)
  const isMineChanged = JSON.stringify(nextMine) !== JSON.stringify(T.mine)
  T.mine = nextMine
  // Le bandeau : les questions, puis ce que la session pousse elle-même (tell). Les demandes de la
  // personne à relire n'y sont qu'une ligne ; elles se lisent dans la vue d'ensemble (T.reread).
  const nextBand = screen ? screen.band : []
  const count = { toRead: nextBand.filter(one => one.status === 'to_read').length, toYou: nextBand.filter(one => one.status === 'to_you').length }
  const nextReread = list.tasks.filter(one => one.status === 'to_read' && one.isRequest)
  const isRereadChanged = JSON.stringify(nextReread) !== JSON.stringify(T.reread)
  T.reread = nextReread
  const isBandChanged = JSON.stringify(nextBand) !== JSON.stringify(T.band)
  if (isBandChanged) {
    const shown = T.band[T.bandAt]?.id
    // Une question ou une information nouvelle fait revenir le cadre masqué par « C. Annuler ».
    if (nextBand.some(one => !T.band.some(old => old.id === one.id))) T.isBandHidden = false
    T.band = nextBand
    T.bandAt = Math.max(0, T.band.findIndex(one => one.id === shown))
  }
  if (isBandChanged || isRereadChanged || isMineChanged || isListsChanged || count.toRead !== T.waiting.toRead || count.toYou !== T.waiting.toYou) {
    T.waiting = count
    $.ui.invalidate('ui.render')
  }
  const idle = await idleLineText($)
  if (idle !== T.idle) {
    T.idle = idle
    $.ui.invalidate('ui.render')
  }
}

// La session au repos (urgency.ts), sa tâche en cours encore ouverte : depuis quand, et qui son rôle attend ;
// undefined : rien à dire, ou c'est la personne qu'il attend.
async function idleLineText($: any): Promise<string | undefined> {
  const minutes = idleMinutes(await $.clock.now(), idleSince(), !!currentTask())
  if (minutes === undefined) return undefined
  if (!S.role) return idleText(minutes, [], false)
  if ((await forPerson($)).some(one => one.kind === 'demande')) return undefined
  const { waiting } = viewsOf(S.role, await threadHeaders($))
  return idleText(minutes, awaitedNames(S.role, waiting), waiting.some(one => one.blocking && one.owner === null))
}

// Les tâches d'une session sans rôle passent à son rôle quand elle en prend un, et celles gardées sous l'ancien
// nom d'un rôle à son nom actuel (from).
// Ses tâches ouvertes deviennent des demandes du rôle à lui-même, dans leur file (une clé stable : une
// reprise ne double rien) ; les demandes tapées par la personne restent sur le poste, pour l'écran. Une
// ouverture refusée ou yah injoignable : la liste d'avant reste, et le prochain passage reprend.
export async function moveTasksToRole($: any, from = `sid-${S.sid}`) {
  if (!S.role || !(await $.fs.exists(tasksPath(from)))) return
  const mine = await readTasks($, from)
  const list = await readTasks($)
  for (const one of mine.tasks) {
    if (one.isRequest) {
      // La demande du tour en cours change de numéro : la fin du tour doit la retrouver.
      if (one.id === T.turnRequest) T.turnRequest = list.next
      const id = list.next++
      list.tasks.push({ ...one, id })
      for (const queue of QUEUES) if (mine[queue].includes(one.id)) list[queue].push(id)
      continue
    }
    if (isClosed(one)) continue
    await openThread($, {
      kind: 'demande', to: { actor: S.role }, subject: clip(one.subject, 120), queue: mine.later.includes(one.id) ? 'later' : 'now',
      ...(one.description ? { text: one.description } : {}), ...(one.priority ? { priority: one.priority } : {}),
      ...(one.due ? { due: one.due } : {}), ...(one.ref ? { ref: one.ref } : {}), ...(one.owner ? { owner: one.owner } : {}),
    }, { idempotencyKey: stableUuid(`${S.sid}/${one.id}/${one.createdAt}`) })
  }
  await writeTasks($, list)
  await $.fs.remove(tasksPath(from))
}

// L'outil task sur une liste : rend sa réponse, et si la liste a changé (à écrire). La même pour la
// liste de la session et pour celle d'un rôle qu'écrit son manager (yah.ts, managedTasks).
// by : qui crée une tâche, vu de la session du rôle (toi : elle-même ; sinon le rôle de son manager).
export function applyTool(list: TaskList, e: any, now: number, by = 'toi'): { result: string; isChanged: boolean } {
  const action = String(e.action ?? 'list')
  const find = (): Task => {
    const task = list.tasks.find(one => one.id === Number(e.id))
    if (!task) throw new Error(`Pas de tâche #${e.id}.`)
    if (PERSON_HAS_IT.includes(task.status)) throw new Error(`#${task.id} attend la personne : outil ${ASK_TOOL}.`)
    return task
  }
  const queueOf = (): Queue | undefined => {
    if (e.queue === undefined) return undefined
    if (!(QUEUES as string[]).includes(String(e.queue))) throw new Error('queue : now ou later.')
    return e.queue as Queue
  }
  if (e.status === 'in_progress') throw new Error('in_progress n\'existe plus : la tâche en cours est la première de now (action move, queue now, at 1).')
  if (action === 'create') {
    if (!e.subject) throw new Error('Il faut subject : la tâche en une ligne, à l\'impératif.')
    if (e.status !== undefined) throw new Error('create : sans status ; elle est à faire, au bout de now, ou dans la file queue.')
    const task: Task = { id: list.next++, subject: String(e.subject), description: e.description ? String(e.description) : undefined,
      status: 'pending', by, createdAt: now, updatedAt: now }
    markFields(e, task)
    list.tasks.push(task)
    const queue = queueOf()
    if (task.owner && (queue || e.at !== undefined)) throw new Error('owner : une tâche portée par une personne n\'est dans aucune file ; sans queue ni at.')
    if (!task.owner) place(list, task.id, queue ?? 'now', e.at === undefined ? undefined : Number(e.at))
    return { result: `Tâche #${task.id} créée${task.owner ? `, portée par ${task.owner}` : ` en ${QUEUE_NAME[queue ?? 'now']}`}.`, isChanged: true }
  }
  if (action === 'update') {
    const task = find()
    if (e.queue !== undefined || e.at !== undefined) throw new Error('update : pour changer de file ou de place, action move.')
    if (e.status !== undefined) {
      const status = String(e.status)
      if (!['pending', 'completed', 'dropped'].includes(status)) throw new Error('status : pending, completed ou dropped.')
      task.status = status as TaskStatus
    }
    if (e.subject) task.subject = String(e.subject)
    if (e.description) task.description = String(e.description)
    if (e.result) task.result = String(e.result)
    markFields(e, task)
    task.updatedAt = now
    return { result: `Tâche #${task.id} : ${TASK_STATE[task.status]}.`, isChanged: true }
  }
  if (action === 'move') {
    const task = find()
    const queue = queueOf()
    if (!queue) throw new Error('move : queue (now ou later), et at pour une place (1 : en tête ; absent : au bout).')
    place(list, task.id, queue, e.at === undefined ? undefined : Number(e.at))
    task.updatedAt = now
    return { result: `Tâche #${task.id} : ${QUEUE_NAME[queue]}, ${list[queue].indexOf(task.id) + 1}${queue === 'now' && list.now[0] === task.id ? ' (en cours)' : ''}.`, isChanged: true }
  }
  if (action === 'list') {
    const open = [...tasksOf(list, 'now'), ...tasksOf(list, 'later'), ...list.tasks.filter(one => one.status === 'pending' && one.owner)]
    return { result: open.length ? open.map(one => taskLine(one, Infinity, list)).join('\n') : 'Aucune tâche ouverte.', isChanged: false }
  }
  if (action === 'get') {
    const task = find()
    return { result: `${taskLine(task, Infinity, list)}${task.description ? `\n\n${task.description}` : ''}`, isChanged: false }
  }
  throw new Error(`Action inconnue « ${action} » : create, update, move, list, get.`)
}

// Les tâches propres de la session.
export async function todoTool($: any, e: any): Promise<string> {
  const list = await readTasks($)
  const { result, isChanged } = applyTool(list, e, await $.clock.now())
  if (!isChanged) return result
  await writeTasks($, list)
  await refreshTasks($)
  return result
}

// Un message de la personne entre dans la liste comme demande s'il demande quelque chose,
// rattachée au tour de la personne en cours (turnAt : son début), celui pour lequel elle est tapée.
// Elle écrit : elle a vu l'écran. Les réponses qu'elle avait sous les yeux ne seront plus recouvertes
// (unseen), et ses demandes à relire sont lues ; ce que la session a poussé (tell) attend son « Lu ».
export async function personSays($: any, text: string, turnAt: number) {
  T.turnRequest = undefined
  T.liveTurnAt = turnAt
  const now = await $.clock.now()
  const list = await readTasks($)
  const reread = list.tasks.filter(one => one.status === 'to_read' && one.isRequest)
  for (const one of reread) {
    one.status = 'completed'
    one.updatedAt = now
  }
  const isSeen = !!list.unseen || reread.length > 0
  list.unseen = undefined
  const clean = text.trim()
  if (clean.length >= REQUEST_MIN) {
    const subject = typedTitle(clean)
    const task: Task = { id: list.next++, subject,
      description: clean !== subject ? clean.slice(0, 2000) : undefined, status: 'pending', by: 'la personne', isRequest: true,
      turnAt, createdAt: now, updatedAt: now }
    list.tasks.push(task)
    T.turnRequest = task.id
    openTyped($, task, clean, (taskId, thread) => noteThread($, taskId, thread))
  } else if (!isSeen) return
  await writeTasks($, list)
  await refreshTasks($)
}

// Ce que la session a écrit dans ce tour juste avant d'appeler ask, lu dans le transcript : la vue
// d'ensemble le montre sous la question (context), sans que la liste envoyée à la session le reprenne.
// Le début du tour inconnu (mod rechargé pendant le tour) ou rien d'écrit avant : rien n'est gardé,
// plutôt que le texte d'un autre tour.
export async function askedAfter($: any): Promise<string | undefined> {
  if (!T.turnStartAt) return undefined
  const text = plain(await textBeforeTool($, S.transcript, T.turnStartAt))
  return text ? cut(text, CONTEXT_MAX) : undefined
}

// La fin d'un tour de la personne : la demande que la session a laissée « à
// faire » a eu sa réponse ; elle passe à lire, avec le début de cette réponse.
export async function turnEnds($: any, answer: string) {
  const list = await readTasks($)
  const now = await $.clock.now()
  if (!T.isPersonTurn) {
    // Un autre tour recouvre les réponses que la personne n'a pas revues : elles repassent à lire.
    const buried = list.tasks.filter(one => list.unseen?.includes(one.id) && one.status === 'completed')
    // Les tâches fermées pendant ce tour quittent la liste ; yah les archive.
    if (!list.unseen?.length) {
      if (purgeClosed(list)) {
        await writeTasks($, list)
        await refreshTasks($)
      }
      return
    }
    for (const one of buried) {
      one.status = 'to_read'
      one.updatedAt = now
    }
    list.unseen = undefined
    purgeClosed(list)
    await writeTasks($, list)
    await refreshTasks($)
    return
  }
  // La fin du tour de la personne : les demandes rattachées à ce tour (tapées pour lui, ou pendant
  // qu'il tournait) ont eu leur réponse, à l'écran. Une demande plus ancienne, restée ouverte après
  // son propre tour, n'est pas à lui : elle garde son statut, sans réponse, même si la session la
  // ferme pendant ce tour-ci.
  const isThisTurn = (one: Task) => one.isRequest === true && one.turnAt === T.personTurnAt
  const closed = list.tasks.filter(one => isThisTurn(one) && one.status === 'completed')
  if (answer.trim()) {
    for (const task of list.tasks.filter(one => isThisTurn(one) && one.status === 'pending')) {
      task.status = 'completed'
      task.updatedAt = now
      closed.push(task)
    }
    // Ce que la personne a eu à l'écran : la réponse du tour, gardée pour le bandeau si
    // elle est recouverte (le result que la session écrit en fermant peut n'en rien dire).
    for (const task of closed) task.answer = cut(plain(answer), ANSWER_MAX)
    // Dans yah, chaque demande du tour est close avec le début de cette réponse.
    for (const task of closed) await closeTyped($, task, answer)
  }
  list.unseen = closed.length ? [...new Set(closed.map(one => one.id))] : undefined
  // Les tâches fermées pendant ce tour quittent la liste (sauf les demandes dont la réponse est à
  // l'écran : unseen) ; yah les archive.
  purgeClosed(list)
  await writeTasks($, list)
  await refreshTasks($)
}

// Le début d'un tour : une demande tapée pendant le tour d'avant (mise en file, prompt.submit
// est passé alors) a pu être fermée par la fin de ce tour-là, avec sa réponse à lui. Si ce tour-ci
// part de son texte, elle est à lui : elle repasse à faire, rattachée à ce tour (turnAt), et sa fin
// lui donnera sa vraie réponse. Restée à faire (le tour d'avant interrompu ou muet), elle lui est rattachée aussi.
export async function turnTakes($: any, text: string, turnAt: number): Promise<boolean> {
  if (text.trim().length < REQUEST_MIN) return false
  const subject = typedTitle(text)
  const now = await $.clock.now()
  const list = await readTasks($)
  const task = [...list.tasks].reverse().find(one => one.isRequest && one.subject === subject &&
    (one.status === 'completed' || one.status === 'to_read' || one.status === 'pending') && now - one.createdAt < REQUEST_TAKEN_MS)
  if (!task) return false
  if (task.status === 'pending' && task.turnAt === turnAt) return true
  task.status = 'pending'
  task.answer = undefined
  task.turnAt = turnAt
  task.updatedAt = now
  if (list.unseen) list.unseen = list.unseen.filter(id => id !== task.id)
  await writeTasks($, list)
  await refreshTasks($)
  await reopenTyped($, task)
  return true
}

// Une réponse à relire, lue par la personne dans la vue d'ensemble.
export async function rereadDone($: any, id: number) {
  const list = await readTasks($)
  const task = list.tasks.find(one => one.id === id && one.isRequest && one.status === 'to_read')
  if (!task) throw new Error(`La réponse #${id} n'est plus à relire.`)
  task.status = 'completed'
  task.updatedAt = await $.clock.now()
  list.unseen = undefined
  await writeTasks($, list)
  await refreshTasks($)
}

// Le numéro du fil d'une demande tapée, noté dans la liste du poste dès que yah l'a ouvert.
async function noteThread($: any, taskId: number, thread: number) {
  const list = await readTasks($)
  const task = list.tasks.find(one => one.id === taskId && one.isRequest)
  if (!task) return
  task.thread = thread
  await writeTasks($, list)
}
// Au-delà, un texte identique est une nouvelle demande, pas celle mise en file.
const REQUEST_TAKEN_MS = 15 * 60 * 1000

// Un tour fini alors qu'une question attend la personne : la commande du poste
// (SESSION_WAITING_CMD, par exemple la cloche de l'onglet kitty) le lui signale.
export async function signalWaiting($: any) {
  await refreshTasks($)
  if (!T.waiting.toYou) return
  const cmd = await $.env.get('SESSION_WAITING_CMD')
  if (!cmd) return
  const out = await $.process.run(['sh', '-c', cmd], { timeoutMs: 5000 })
  if (out.exitCode !== 0) throw new Error(`${cmd} : ${out.stderr.trim() || `code ${out.exitCode}`}`)
}

// Depuis le panneau « Tâches de la session » : le commentaire de la personne sur une tâche, gardé
// dans ses notes et envoyé à la session comme le fait bandAct ; la tâche reste ouverte.
export async function commentTask($: any, id: number, text: string) {
  const list = await readTasks($)
  const task = list.tasks.find(one => one.id === id)
  if (!task) throw new Error(`La tâche #${id} n'est plus dans la liste.`)
  const now = await $.clock.now()
  task.notes = [...(task.notes ?? []), { at: now, text }]
  task.updatedAt = now
  await writeTasks($, list)
  await refreshTasks($)
  $.clock.after(100, () => void $.prompt.submit({ text: `La personne commente ta tâche #${id} « ${task.subject} » : ${text}` })
    .catch((err: any) => $.ui.toast(`Commentaire non transmis : ${err?.message ?? err}`)))
}
