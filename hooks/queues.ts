import type { Task, TaskList, TaskPriority } from './state'

// ---------- Files des tâches ----------
// Décision d'Alexis du 21/12 : les tâches à faire d'un rôle sont rangées dans deux files ordonnées,
// now (se fait dans l'ordre ; la première est en cours) et later (attend un geste explicite de la
// session, de son manager ou de la personne). Rien ne bascule de soi-même. Une tâche portée par une
// personne (owner) n'est dans aucune file. Une tâche fermée quitte la liste à la fin du tour qui la
// ferme, et yah l'archive. Fonctions pures : la même règle pour la session, ses managers et la fusion.

export type Queue = 'now' | 'later'
export const QUEUES: Queue[] = ['now', 'later']
const OLD_PRIORITY: Record<string, TaskPriority | undefined> = { urgent: 'P1', high: 'P1', normal: 'P2', low: 'P3' }

export function isClosed(task: Task) {
  return task.status === 'completed' || task.status === 'dropped'
}

function isQueued(task: Task) {
  return task.status === 'pending' && !task.owner
}

// L'ordre d'avant les files (mod 0.74 et plus ancien) : en cours, puis priorité, échéance, ancienneté.
function oldOrder(a: any, b: any) {
  const rank = (task: any) => ['urgent', 'high', 'normal', 'low'].indexOf(task.priority ?? 'normal')
  const due = (task: any) => task.due ?? '9999-99-99'
  return Number(b.status === 'in_progress') - Number(a.status === 'in_progress') || rank(a) - rank(b) || due(a).localeCompare(due(b)) || a.id - b.id
}

// Une liste lue (fichier, yah) dans la forme d'aujourd'hui. Celle d'un mod plus ancien n'a pas de
// files : ses tâches en cours puis à faire vont dans now, dans son ordre ; later reste vide.
// Les anciennes priorités deviennent P1 à P3, in_progress devient pending.
export function normalize(raw: any): TaskList {
  const tasks: Task[] = (raw.tasks as any[]).map(one => {
    const task = { ...one }
    if (task.status === 'in_progress') task.status = 'pending'
    if (task.priority !== undefined && !['P1', 'P2', 'P3'].includes(task.priority)) task.priority = OLD_PRIORITY[task.priority]
    if (task.priority === undefined) delete task.priority
    return task as Task
  })
  const hasQueues = Array.isArray(raw.now) || Array.isArray(raw.later)
  const now = hasQueues ? [...(raw.now ?? [])] : (raw.tasks as any[]).filter(one => ['pending', 'in_progress'].includes(one.status)).sort(oldOrder).map(one => one.id)
  const list: TaskList = { next: raw.next, tasks, now, later: hasQueues ? [...(raw.later ?? [])] : [], ...(Array.isArray(raw.unseen) ? { unseen: raw.unseen } : {}) }
  return list
}

// La règle des files, appliquée à chaque écriture : une file ne nomme qu'une tâche à faire sans porteur,
// une fois ; une telle tâche absente des files (créée, rouverte, porteur retiré) va au bout de now ;
// une tâche fermée reçoit closedAt.
export function settle(list: TaskList, now: number): TaskList {
  const byId = new Map(list.tasks.map(task => [task.id, task]))
  const seen = new Set<number>()
  const keep = (ids: number[]) => ids.filter(id => {
    const task = byId.get(id)
    if (!task || !isQueued(task) || seen.has(id)) return false
    seen.add(id)
    return true
  })
  list.now = keep(list.now)
  list.later = keep(list.later)
  for (const task of list.tasks) {
    if (isQueued(task) && !seen.has(task.id)) list.now.push(task.id)
    if (isClosed(task) && task.closedAt === undefined) task.closedAt = now
    if (!isClosed(task) && task.closedAt !== undefined) delete task.closedAt
  }
  return list
}

// Place une tâche dans une file : au bout, ou à la place at (1 : en tête).
export function place(list: TaskList, id: number, queue: Queue, at?: number) {
  const task = list.tasks.find(one => one.id === id)
  if (!task) throw new Error(`Pas de tâche #${id}.`)
  if (!isQueued(task)) throw new Error(`#${id} n'est pas une tâche à faire sans porteur : elle n'entre dans aucune file.`)
  list.now = list.now.filter(one => one !== id)
  list.later = list.later.filter(one => one !== id)
  const target = list[queue]
  if (at !== undefined && (!Number.isInteger(at) || at < 1)) throw new Error('at : une place, 1 pour la tête de la file.')
  target.splice(at === undefined ? target.length : Math.min(at - 1, target.length), 0, id)
}

// Les tâches fermées quittent la liste, sauf celles que la personne n'a pas encore vues (unseen).
export function purgeClosed(list: TaskList): boolean {
  const kept = list.tasks.filter(task => !isClosed(task) || list.unseen?.includes(task.id))
  if (kept.length === list.tasks.length) return false
  list.tasks = kept
  return true
}

export function tasksOf(list: TaskList, queue: Queue): Task[] {
  const byId = new Map(list.tasks.map(task => [task.id, task]))
  return list[queue].map(id => byId.get(id)).filter((task): task is Task => !!task)
}

