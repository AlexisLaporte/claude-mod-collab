import { PRIORITIES, S, T, ASK_TOOL, TASK_TOOL } from './state'
import type { Task, TaskCounts, TaskList, TaskPriority, TaskStatus } from './state'
import { QUEUES, isClosed, isQueued, normalize, place, purgeClosed, settle, tasksOf } from './queues'
import type { Queue } from './queues'
import { clip, cut, hhmm, key, plain, plainText, textBeforeTool, writeAtomic } from './util'
import { yahGesture } from './yah'
import { askContext } from './context'

// La réponse gardée pour le bandeau, qui la montre en entier ou réduite.
const ANSWER_MAX = 6000
// Ce que la session a écrit avant une question, gardé pour la vue d'ensemble (Task.context).
const CONTEXT_MAX = 4000

// ---------- Tâches ----------
// La liste de tâches de la session, tenue par le mod (et non celle de Claude
// Code) : celle de son rôle, qui survit à une nouvelle session du même rôle,
// sinon la sienne. Elle dit qui a la main : la session (à faire, en cours) ou
// la personne (à lire : la session a répondu ; à toi : elle attend sa réponse).
// Chaque message que la personne tape y entre d'office comme demande. Ce qui
// attend la personne s'affiche dans un bandeau au-dessus de son invite, où elle
// le ferme ou y répond ; une réponse directe dans la conversation permet aussi
// à la session de fermer la demande. Les tâches ouvertes sont
// envoyées comme un fichier d'instructions, sous les yeux de la session même
// après un résumé de contexte.

export const MINE_SHOWN = 5
// Ce qui reste d'une question ou d'une réponse dans le fichier des tâches envoyé à la session.
const RESULT_SHOWN = 160
// Le rappel des tâches : une liste inchangée depuis ce temps, la session au travail depuis.
const TASKS_REMIND_MS = 40 * 60_000
// Un message plus court (« ok », « go ») n'est pas une demande.
const REQUEST_MIN = 20
const TASK_STATE: Record<TaskStatus, string> = {
  pending: 'à faire', to_read: 'à lire', to_you: 'à toi', completed: 'fait', dropped: 'abandonné',
}
const QUEUE_NAME: Record<Queue, string> = { now: 'maintenant', later: 'plus tard' }
// Ce que le texte envoyé à la session montre de later : le nombre, et ses premières.
const LATER_SHOWN = 3
export const PERSON_HAS_IT: TaskStatus[] = ['to_you', 'to_read']

// Juste après un rechargement du mod, son état n'est pas encore relu : la liste
// d'une session sans rôle serait prise pour la sienne, d'où l'erreur.
export function taskOwner(role: string | undefined = S.role): string {
  if (!S.base || !S.sid || !S.isStarted) throw new Error('Le mod collab redémarre : réessaie dans quelques secondes.')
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

// Une ligne du texte envoyé à la session : le titre et ses marques, sans le détail.
function titleLine(task: Task) {
  return `#${task.id} ${task.subject}${marksOf(task)}${task.isRequest ? ` (demande de ${task.by}, ${hhmm(task.createdAt)})` : ''}`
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

// Le texte envoyé à la session : les titres seuls (le détail se lit à la demande) ; '' sans rien.
// now en entier, dans l'ordre ; later, le nombre et ses premières ; les tâches portées par d'autres ;
// en tête, une tâche de later arrivée à échéance, signalée sans être déplacée. Une demande du tour en
// cours (liveTurnAt) n'y est pas : la session a ce message sous les yeux, et le texte ne change plus à
// chaque message tapé. Restée sans réponse à la fin du tour, elle y revient.
function tasksBody(list: TaskList, today: string, liveTurnAt = 0): string {
  const isLive = (one: Task) => !!liveTurnAt && !!one.isRequest && one.status === 'pending' && one.turnAt === liveTurnAt
  const now = tasksOf(list, 'now').filter(one => !isLive(one))
  const later = tasksOf(list, 'later')
  const carried = list.tasks.filter(one => one.status === 'pending' && one.owner)
  const due = later.filter(one => one.due && one.due <= today)
  const theirs = list.tasks.filter(one => PERSON_HAS_IT.includes(one.status))
  const parts: string[] = []
  if (now.length || later.length || carried.length) {
    const lines = [
      `# Tes tâches\n(outil ${TASK_TOOL}, qui en donne le détail : get. « Maintenant » se fait dans l'ordre, la première est en cours ; ` +
      `« plus tard » attend qu'on la passe en maintenant (move) : toi, ton manager ou la personne, jamais d'elle-même. ` +
      `Un message de la personne resté sans réponse à la fin de son tour y entre comme demande : réponds-y, ou ferme-la. ` +
      `Dès que tu prends un engagement suivi ailleurs (une issue, une demande reçue d'une session), crée sa tâche avec son lien (ref).)`,
    ]
    if (due.length) lines.push(`À échéance, encore en plus tard : ${due.map(titleLine).join(' ; ')}`)
    lines.push(now.length ? `Maintenant :\n${now.map((one, at) => `${at + 1}. ${titleLine(one)}`).join('\n')}` : 'Maintenant : rien.')
    if (later.length) lines.push(`Plus tard : ${later.length} ${later.length > 1 ? 'tâches' : 'tâche'}${later.length > LATER_SHOWN ? ', dont' : ''} : ${later.slice(0, LATER_SHOWN).map(titleLine).join(' ; ')}`)
    if (carried.length) lines.push(`Portées par d'autres :\n${carried.map(one => `- ${titleLine(one)}`).join('\n')}`)
    parts.push(lines.join('\n\n'))
  }
  if (theirs.length) {
    parts.push(`# Ce qui attend la personne\n(outil ${ASK_TOOL} : affiché dans un bandeau au-dessus de son invite ; sa réponse t'arrive comme un message. ` +
      `Ne le refais pas ; quand elle y a répondu ou que ce n'est plus utile, ferme-le (close). Une réponse ne vaut jamais accord pour un autre geste que celui demandé.)\n\n` +
      theirs.map(one => `- ${taskLine(one, RESULT_SHOWN)}`).join('\n'))
  }
  return parts.join('\n\n')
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

// Les tâches d'une session (de son rôle, sinon les siennes), telles que sa machine les publie dans yah
// et qu'un manager les lit : comptées, avec les sujets de celles en cours, dans les mots de la session
// (jamais les messages de la personne). undefined : aucune liste. Relues seulement quand le fichier change.
export const DOING_MAX = 3
export const DOING_LENGTH = 120
const loads = new Map<string, { mtimeMs: number; load: { tasks: TaskCounts; doing: string[] } }>()

export async function taskLoad($: any, role: string | undefined, sid: string): Promise<{ tasks: TaskCounts; doing: string[] } | undefined> {
  const owner = ownerOf(role, sid)
  const stat = await $.fs.stat(tasksPath(owner)).catch(() => undefined)
  if (stat?.kind !== 'file') return undefined
  const known = loads.get(owner)
  if (known && known.mtimeMs === stat.mtimeMs) return known.load
  const list = await readTasks($, owner)
  // La tâche en cours : la première de now (yah garde la forme in_progress de ses compteurs).
  const current = tasksOf(list, 'now').slice(0, 1)
  const doing = current.filter(one => !one.isRequest)
    .map(one => clip(plainText(String(one.subject ?? '')), DOING_LENGTH)).filter(Boolean).slice(0, DOING_MAX)
  const pending = list.tasks.filter(one => one.status === 'pending').length - current.length
  const load = { tasks: { in_progress: current.length, pending, to_you: list.tasks.filter(one => one.status === 'to_you').length }, doing }
  loads.set(owner, { mtimeMs: stat.mtimeMs, load })
  return load
}

// Les tâches d'un autre rôle, telles que sa session les reçoit ; en lecture seule (l'outil role, paramètre tasks).
export async function roleTasksText($: any, role: string): Promise<string> {
  const owner = taskOwner(role)
  const body = tasksBody(await readTasks($, owner), dayOf(await $.clock.now()))
  return `Tâches du rôle « ${role} », telles que sa session les reçoit (lecture seule ; ${tasksPath(owner)}) :\n\n${body || 'Aucune tâche ouverte, rien n\'attend la personne.'}`
}

export async function refreshTasks($: any) {
  if (!S.isStarted) return
  const list = await readTasks($).catch(() => emptyList())
  const count = { toRead: list.tasks.filter(one => one.status === 'to_read').length, toYou: list.tasks.filter(one => one.status === 'to_you').length }
  // Affichées : les tâches que la session s'est données, dans ses mots ; les messages
  // de la personne restent notés pour la session, sans s'afficher comme tâches.
  const nextMine = tasksOf(list, 'now').filter(one => !one.isRequest)
  const later = list.later.length
  const isLaterChanged = later !== T.later
  T.later = later
  const isMineChanged = JSON.stringify(nextMine) !== JSON.stringify(T.mine)
  // Pour le rappel de la situation : ce qui change ses tâches à elle (ouvertes, fermées, renommées) ;
  // la première lecture après un chargement du mod n'est pas un changement.
  const mineSig = JSON.stringify(nextMine.map(one => [one.id, one.status, one.subject]))
  if (T.mineSig !== undefined && mineSig !== T.mineSig) T.mineChangedAt = await $.clock.now()
  T.mineSig = mineSig
  T.mine = nextMine
  // Le bandeau : les questions, puis ce que la session pousse elle-même (tell). Les demandes de la
  // personne à relire n'y sont qu'une ligne ; elles se lisent dans la vue d'ensemble (T.reread).
  const order: TaskStatus[] = ['to_you', 'to_read']
  const nextBand = list.tasks.filter(one => one.status === 'to_you' || (one.status === 'to_read' && !one.isRequest))
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.id - b.id)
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
  if (isBandChanged || isRereadChanged || isMineChanged || isLaterChanged || count.toRead !== T.waiting.toRead || count.toYou !== T.waiting.toYou) {
    T.waiting = count
    $.ui.invalidate('ui.render')
  }
  const next = tasksBody(list, dayOf(await $.clock.now()), T.liveTurnAt)
  if (next === T.tasksText) return
  T.tasksText = next
  T.tasksTextAt = await $.clock.now()
  await askContext($)
}

// Le rappel des tâches : le fichier des tâches ne repart que quand la liste change ; une session qui
// travaille longtemps sans y toucher l'a loin derrière elle. Toutes les TASKS_REMIND_MS de travail
// sans changement, une ligne par tâche ouverte, en court ; le texte ne change qu'à chaque rappel
// (Claude Code ne renvoie un fichier d'instructions que s'il a changé).
export async function tasksReminder($: any): Promise<{ path: string; content: string } | undefined> {
  if (!T.tasksTextAt || !T.mine.length) return undefined
  const now = await $.clock.now()
  const round = Math.floor((now - T.tasksTextAt) / TASKS_REMIND_MS)
  const worked = Math.max(T.workedAt, T.turnWorkAt)
  if (round < 1 || worked <= T.tasksTextAt + TASKS_REMIND_MS) return undefined
  return {
    path: tasksPath(taskOwner()).replace(/\.json$/, '-rappel.md'),
    content: `# Rappel de tes tâches\n(ta liste n'a pas changé depuis ${hhmm(T.tasksTextAt)} ; rappel ${round}. Où en es-tu ? Passe-les en cours, faites ou abandonnées, outil ${TASK_TOOL}.)\n\n`
      + T.mine.slice(0, MINE_SHOWN).map((one, at) => `- #${one.id} [${at ? `maintenant, ${at + 1}` : 'en cours'}] ${clip(one.subject, 120)}`).join('\n'),
  }
}

// Les tâches d'une session sans rôle passent à son rôle quand elle en prend un.
export async function moveTasksToRole($: any) {
  const from = `sid-${S.sid}`
  if (!S.role || !(await $.fs.exists(tasksPath(from)))) return
  // Un message écrit sans rôle n'est pas celui du rôle : yah refuserait la liste qui le rattache. Il
  // est retiré de yah (le réseau d'abord), et la tâche reste dans le bandeau d'ici seulement.
  for (const one of (await readTasks($, from)).tasks) {
    if (one.mail === undefined) continue
    await yahGesture($, one.mail, 'withdraw').catch((err: any) => $.ui.toast(`collab : message ${one.mail} non retiré de yah (${err?.message ?? err})`))
  }
  const mine = await readTasks($, from)
  const list = await readTasks($)
  for (const one of mine.tasks) {
    // La demande du tour en cours change de numéro : la fin du tour doit la retrouver.
    if (one.id === T.turnRequest) T.turnRequest = list.next
    const { mail: _, ...task } = one
    const id = list.next++
    list.tasks.push({ ...task, id })
    for (const queue of QUEUES) if (mine[queue].includes(one.id)) list[queue].push(id)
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
    const first = clean.split('\n')[0]!
    const task: Task = { id: list.next++, subject: first.length > 120 ? `${first.slice(0, 119)}…` : first,
      description: clean.length > first.length ? clean.slice(0, 2000) : undefined, status: 'pending', by: 'la personne', isRequest: true,
      turnAt, createdAt: now, updatedAt: now }
    list.tasks.push(task)
    T.turnRequest = task.id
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
  const first = text.trim().split('\n')[0] ?? ''
  if (text.trim().length < REQUEST_MIN) return false
  const subject = first.length > 120 ? `${first.slice(0, 119)}…` : first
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
  return true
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
