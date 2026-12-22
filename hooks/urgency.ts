// ---------- L'urgence d'une tâche, et la session à l'arrêt ----------
// Décision d'Alexis (n° 119880) : la couleur dit l'urgence. Rouge : une demande qui bloque son auteur,
// P1, ou une échéance du jour ou dépassée. Orange : P2, ou une échéance dans les 3 jours. Le reste en
// gris. La couleur n'est jamais seule à le dire : la priorité, « bloque » et l'échéance sont écrites.
// Une session au repos depuis 10 minutes au moins, dont la tâche en cours n'est pas close, est « à
// l'arrêt » : elle l'a peut-être oubliée. Pas quand elle attend : une demande de son rôle ouverte à la
// personne, ou une demande bloquante ouverte chez un autre (la règle de yah, GET /team).

export type Urgency = 'high' | 'medium' | 'low'
type Marked = { priority?: string; due?: string; blocking?: boolean; starred?: boolean }

const SOON_DAYS = 3
const DAY_MS = 24 * 60 * 60 * 1000
export const STALL_MS = 10 * 60 * 1000

// Les couleurs du thème du terminal ; le gris est dimColor.
export const URGENCY_COLOR: Record<Urgency, string | undefined> = { high: 'error', medium: 'warning', low: undefined }

// La date du jour de la machine, AAAA-MM-JJ (son fuseau horaire).
export function dayOf(now: number): string {
  const at = new Date(now)
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
}

// Les jours d'aujourd'hui à l'échéance : 0 le jour même, négatif une fois passée.
function daysLeft(due: string, today: string): number {
  return Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS)
}

export function urgencyOf(task: Marked, today: string): Urgency {
  const left = task.due ? daysLeft(task.due, today) : undefined
  if (task.blocking || task.priority === 'P1' || (left !== undefined && left <= 0)) return 'high'
  if (task.priority === 'P2' || (left !== undefined && left <= SOON_DAYS)) return 'medium'
  return 'low'
}

// L'échéance en clair : « échue le 20/12 », « échéance aujourd'hui », « échéance demain », « échéance le 30/12 ».
function dueText(due: string, today: string): string {
  const left = daysLeft(due, today)
  const day = `${due.slice(8, 10)}/${due.slice(5, 7)}`
  if (left < 0) return `échue le ${day}`
  if (left === 0) return 'échéance aujourd\'hui'
  if (left === 1) return 'échéance demain'
  return `échéance le ${day}`
}

// Ce qui la rend urgente, écrit : « ★ P1 · bloque · échéance demain » ; vide pour une tâche sans marque.
export function marksText(task: Marked, today: string): string {
  const marks = [task.priority, task.blocking ? 'bloque' : '', task.due ? dueText(task.due, today) : ''].filter(Boolean).join(' · ')
  return [task.starred ? '★' : '', marks].filter(Boolean).join(' ')
}

// Les minutes d'arrêt de la session, ou undefined : au repos depuis 10 minutes au moins (idleSince,
// le début du repos), avec une tâche en cours ouverte, sans rien attendre (isWaiting).
export function stalledMinutes(now: number, idleSince: number | undefined, hasCurrent: boolean, isWaiting = false): number | undefined {
  if (idleSince === undefined || !hasCurrent || isWaiting || now - idleSince < STALL_MS) return undefined
  return Math.floor((now - idleSince) / 60000)
}

export function stalledText(minutes: number): string {
  if (minutes < 60) return `À l'arrêt depuis ${minutes} min`
  const hours = Math.floor(minutes / 60)
  return `À l'arrêt depuis ${hours} h${minutes % 60 ? ` ${String(minutes % 60).padStart(2, '0')}` : ''}`
}
