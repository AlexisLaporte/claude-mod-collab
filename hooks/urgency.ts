// ---------- L'urgence d'une tâche, et la session au repos ----------
// La couleur dit l'urgence : rouge (high), orange (medium), sinon gris.
// yah la calcule (urgency de chaque en-tête, yah/agenda.py) et le mod la montre telle quelle, sans la
// recalculer : la règle vit dans yah seul. La couleur n'est
// jamais seule à le dire : la priorité, « bloque », l'échéance et le jour où elle revient sont écrits.
// Une session au repos depuis 10 minutes au moins, dont la tâche en cours n'est pas close, le dit, avec
// ceux qu'elle attend. Rien quand son rôle a une demande ouverte à la personne : le bandeau la montre.

export type Urgency = 'high' | 'medium' | 'low'
type Marked = { priority?: string | null; due?: string | null; blocking?: boolean; starred?: boolean; isToRead?: boolean; reminders?: string[]; returnsOn?: string | null }

const DAY_MS = 24 * 60 * 60 * 1000
export const IDLE_MS = 10 * 60 * 1000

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

// Les minutes de repos de la session, ou undefined : au moins 10 depuis idleSince, avec une tâche en cours ouverte.
export function idleMinutes(now: number, idleSince: number | undefined, hasCurrent: boolean): number | undefined {
  if (idleSince === undefined || !hasCurrent || now - idleSince < IDLE_MS) return undefined
  return Math.floor((now - idleSince) / 60000)
}

// « Au repos depuis 1 h 05 · attend ops et relecture » ; isBlocked (une de ses demandes la bloque) : « Attend ops » seul.
export function idleText(minutes: number, awaited: string[], isBlocked: boolean): string {
  const names = namesText(awaited)
  if (isBlocked) return `Attend ${names}`
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  const since = hours ? `${hours} h${rest ? ` ${String(rest).padStart(2, '0')}` : ''}` : `${minutes} min`
  return `Au repos depuis ${since}${names ? ` · attend ${names}` : ''}`
}

// Deux noms au plus, puis le nombre des autres : « ops », « ops et relecture », « ops, relecture et 2 autres ».
function namesText(names: string[]): string {
  const more = names.length - 2
  if (more > 0) return `${names.slice(0, 2).join(', ')} et ${more} autre${more > 1 ? 's' : ''}`
  return names.join(' et ')
}
