// ---------- L'urgence d'une tâche, et la session à l'arrêt ----------
// La couleur dit l'urgence : rouge (high), orange (medium), sinon gris.
// yah la calcule (urgency de chaque en-tête, yah/agenda.py) et le mod la montre telle quelle, sans la
// recalculer : la règle vit dans yah seul. La couleur n'est
// jamais seule à le dire : la priorité, « bloque », l'échéance et le jour où elle revient sont écrits.
// Une session au repos depuis 10 minutes au moins, dont la tâche en cours n'est pas close, est « à
// l'arrêt » : elle l'a peut-être oubliée. Pas quand elle attend : une demande de son rôle ouverte à la
// personne, ou une demande bloquante ouverte chez un autre (la règle de yah, GET /team).

export type Urgency = 'high' | 'medium' | 'low'
type Marked = { priority?: string | null; due?: string | null; blocking?: boolean; starred?: boolean; isToRead?: boolean; reminders?: string[]; returnsOn?: string | null }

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

// Un jour AAAA-MM-JJ, court : « 27/12 ».
export function shortDay(day: string): string {
  return `${day.slice(8, 10)}/${day.slice(5, 7)}`
}

// L'échéance en clair : « échue le 20/12 », « échéance aujourd'hui », « échéance demain », « échéance le 30/12 ».
function dueText(due: string, today: string): string {
  const left = daysLeft(due, today)
  const day = shortDay(due)
  if (left < 0) return `échue le ${day}`
  if (left === 0) return 'échéance aujourd\'hui'
  if (left === 1) return 'échéance demain'
  return `échéance le ${day}`
}

// Le jour où elle revient seule en tête de « maintenant » (returnsOn, de yah) : « rappel 27/12 » quand elle
// a des rappels, sinon « revient le 02/01 » (tiré de son échéance) ; vide si rien ne la ramène.
export function returnsText(task: Marked): string {
  if (!task.returnsOn) return ''
  return task.reminders?.length ? `rappel ${shortDay(task.returnsOn)}` : `revient le ${shortDay(task.returnsOn)}`
}

// Ce qui la rend urgente, et « à lire », écrits : « ★ P1 · à lire · bloque · échéance demain · rappel 27/12 » ; vide pour une tâche sans marque.
export function marksText(task: Marked, today: string): string {
  const marks = [task.priority, task.isToRead ? 'à lire' : '', task.blocking ? 'bloque' : '', task.due ? dueText(task.due, today) : '', returnsText(task)].filter(Boolean).join(' · ')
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
