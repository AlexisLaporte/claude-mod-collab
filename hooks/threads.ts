import type { Urgency } from './urgency'
import { NAME_MAX, key, oneLine } from './util'

// L'acteur de la personne dans yah.
export const PERSON = 'personne'

// ---------- Les fils (yah, docs/modele.md, « Le fil ») ----------
// Un seul objet pour les messages et les tâches. La session du bail relève les en-têtes de toute la
// machine (GET /threads?since) ; chaque session calcule ici ses quatre vues, comme yah les calcule
// (yah/threads.py, views), sans appel par rôle. Les corps ne se lisent qu'à la demande (outil read).

export type ThreadKind = 'info' | 'demande'
export type ThreadStatus = 'ouverte' | 'faite' | 'abandonnee'
export type Queue = 'now' | 'later'
export type Priority = 'P1' | 'P2' | 'P3'
export type Channel = 'session' | 'page' | 'bandeau' | 'connecteur' | 'invite' | 'conversion' | 'rappel'
export type MessageKind = 'message' | 'passee' | 'rangee' | 'faite' | 'abandonnee' | 'rouverte'
export type To = { actor: string } | { group: string } | { all: true }

// Le dernier message d'un fil, et pour chaque participant son dernier lu et ce qui reste à lire.
export type Last = { id: number; kind: MessageKind; author: string | null; channel: Channel; at: number }
export type Reader = { actor: string; upTo: number; unread: number }

// Un fil sans ses corps, tel que yah le rend (yah/threads.py, header). Une info n'a ni porteur ni statut.
export type Header = {
  id: number; seq: number; version: number; kind: ThreadKind; subject: string
  author: string | null; channel: Channel; to: To | null
  assignee: string | null; status: ThreadStatus | null; queue: Queue | null; rank: number | null
  priority: Priority | null; blocking: boolean; due: string | null; ref: string | null; owner: string | null
  options: string[] | null; about: string | null
  // Une priorité de la personne (l'étoile ★), qu'elle seule retire, sur le site ; un yah plus ancien ne la
  // rend pas : absente vaut faux.
  starred?: boolean
  // Ses rappels (des jours, triés), le jour où elle revient seule en tête de « maintenant », et ce qui
  // presse : yah les calcule (yah/agenda.py), le mod les montre sans les recalculer. Absents d'un en-tête
  // gardé d'un yah plus ancien : la relève complète qui suit la mise à jour du mod les apporte (yah.ts,
  // THREADS_SHAPE).
  reminders?: string[]; returnsOn?: string | null; urgency?: Urgency
  // L'ancienne tâche dont le fil vient (conversion) : le mod rejoue les écarts d'une liste restée ici.
  task: { role: string; id: number } | null
  at: number; changedAt: number; closedAt: number | null
  last: Last | null; readers: Reader[]
}

export type Message = {
  id: number; kind: MessageKind; author: string | null; channel: Channel; machine: string | null; session: string | null
  text: string | null; choice: number | null; detail: unknown; at: number
}
export type Thread = Header & { messages: Message[] }

export type Views = { news: Header[]; now: Header[]; later: Header[]; waiting: Header[] }

function same(name: string | null | undefined, actor: string) {
  return !!name && key(name) === actor
}

// Ce qui reste à lire de ce fil pour cet acteur (yah le compte : messages d'un autre après son dernier lu).
export function unreadBy(header: Header, actor: string): number {
  return readerOf(header, actor)?.unread ?? 0
}

export function readerOf(header: Header, actor: string): Reader | undefined {
  const wanted = key(actor)
  return header.readers.find(one => same(one.actor, wanted))
}

// Une demande ouverte que cet acteur porte et n'a jamais lue, pas même son premier message (son numéro est
// celui du fil) : elle est à lire, jamais « en cours ». Un message arrivé après sa lecture ne la rend pas telle.
export function isToRead(header: Header, actor: string): boolean {
  const reader = readerOf(header, actor)
  return header.status === 'ouverte' && same(header.assignee, key(actor)) && !!reader && reader.unread > 0 && reader.upTo < header.id
}

// Une demande sans file : yah la met en « maintenant » dès l'arrivée ; un yah plus ancien attend que son
// porteur la range.
function isUnsorted(header: Header) {
  return header.status === 'ouverte' && header.queue === null && header.owner === null
}

function byRank(a: Header, b: Header) {
  return (a.rank ?? 0) - (b.rank ?? 0) || a.id - b.id
}

// « Maintenant » : les étoilées d'abord, puis par rang, comme yah.
function nowOrder(a: Header, b: Header) {
  return Number(!!b.starred) - Number(!!a.starred) || byRank(a, b)
}

// « Plus tard » : les datées d'abord (returnsOn), du jour le plus proche au plus loin, puis les autres par rang.
function laterOrder(a: Header, b: Header) {
  if (!!a.returnsOn !== !!b.returnsOn) return a.returnsOn ? -1 : 1
  if (a.returnsOn && b.returnsOn && a.returnsOn !== b.returnsOn) return a.returnsOn < b.returnsOn ? -1 : 1
  return byRank(a, b)
}

// Le dernier mouvement d'un fil est un rappel venu à son jour : un « rangée » de yah lui-même (sans
// auteur), canal rappel (yah/recall.py).
export function isRecall(one: Header): boolean {
  return one.last?.kind === 'rangee' && one.last.author === null && one.last.channel === 'rappel'
}

// L'auteur du dernier mouvement d'un fil : null pour yah lui-même (un rappel, une conversion).
export function lastAuthor(one: Header): string | null {
  return one.last ? one.last.author : one.author
}

// Ce qui est nouveau pour un acteur, à lui annoncer (fils.ts) : les fils où un message d'un autre n'est pas
// lu, et les demandes qu'il porte sans file.
export function newsOf(actor: string, headers: Iterable<Header>): Header[] {
  const wanted = key(actor)
  return [...headers].filter(one => (same(one.assignee, wanted) && isUnsorted(one)) || unreadBy(one, wanted) > 0).sort((a, b) => a.id - b.id)
}

// Les quatre vues d'un acteur, pour l'écran et le rappel. Nouvelles : ce qui est nouveau (newsOf), sauf une
// demande jamais lue qui a sa file : elle n'est montrée et comptée que là, « à lire ». Un message non lu sur
// une demande déjà lue y paraît, sans la changer de file.
// Maintenant, Plus tard : ses demandes, dans leur ordre. J'attends : ses demandes ouvertes chez
// un autre, et celles qu'il porte pour une personne extérieure (owner).
export function viewsOf(actor: string, headers: Iterable<Header>): Views {
  const wanted = key(actor)
  const all = [...headers]
  const views: Views = { news: newsOf(actor, all).filter(one => one.queue === null || !isToRead(one, wanted)), now: [], later: [], waiting: [] }
  for (const one of all) {
    const isCarrier = same(one.assignee, wanted)
    if (isCarrier && one.queue === 'now') views.now.push(one)
    if (isCarrier && one.queue === 'later') views.later.push(one)
    if (one.status === 'ouverte' && ((same(one.author, wanted) && !isCarrier) || (isCarrier && one.owner !== null))) views.waiting.push(one)
  }
  views.now.sort(nowOrder)
  views.later.sort(laterOrder)
  views.waiting.sort((a, b) => a.id - b.id)
  return views
}

// Ceux que cet acteur attend, la personne à part : le porteur de chacune de ses demandes ouvertes, ou la personne
// extérieure de celles qu'il porte pour elle. Les bloquantes d'abord, puis par numéro ; chaque nom une fois.
export function awaitedNames(actor: string, waiting: Header[]): string[] {
  const names = new Map<string, string>()
  for (const one of [...waiting].sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.id - b.id)) {
    const name = same(one.assignee, key(actor)) ? one.owner : one.assignee
    if (name && name !== PERSON && !names.has(key(name))) names.set(key(name), oneLine(name, NAME_MAX))
  }
  return [...names.values()]
}

// Ce que la relève garde sur le poste : ce qui vit encore (demande ouverte, ou un participant qui n'a
// pas tout lu), comme la relève complète de yah (since=0).
export function isLive(header: Header): boolean {
  return header.status === 'ouverte' || header.readers.some(one => one.unread > 0)
}

// L'ordre des réveils quand plusieurs attendent (yah, « Remise et réveil ») : les demandes qui
// bloquent leur auteur, puis P1, P2, P3 (sans priorité : après P3), puis les plus anciennes.
const RANK: Record<string, number> = { P1: 1, P2: 2, P3: 3 }
export function wakeOrder(a: Header, b: Header): number {
  return Number(b.blocking) - Number(a.blocking) || (RANK[a.priority ?? ''] ?? 4) - (RANK[b.priority ?? ''] ?? 4) || a.at - b.at || a.id - b.id
}

// Ce qui rouvre une session arrêtée de cet acteur : du non-lu sur une demande ouverte qu'il porte, hors de
// « plus tard » (elle vient d'arriver, est passée, rouverte, précisée, ou son rappel est venu à son jour), une
// demande sans file (un yah plus ancien), ou un message (ou une clôture) non lu sur l'une de ses demandes
// chez un autre (J'attends) ; jamais une info. Rend le fil qui passe en tête, ou undefined.
export function wakeCause(actor: string, headers: Iterable<Header>): Header | undefined {
  const wanted = key(actor)
  const causes: Header[] = []
  for (const one of headers) {
    if (one.kind !== 'demande') continue
    const isCarrier = same(one.assignee, wanted)
    const isUnreadHere = one.status === 'ouverte' && one.queue !== 'later' && unreadBy(one, wanted) > 0
    if (isCarrier && (isUnsorted(one) || isUnreadHere)) causes.push(one)
    else if (same(one.author, wanted) && !isCarrier && unreadBy(one, wanted) > 0) causes.push(one)
  }
  return causes.sort(wakeOrder)[0]
}

// Où le bandeau vaut la personne sur ce fil : sur la machine qui a ouvert le fil (machine), si aucune autre ne
// lui a passé la demande (passedBy : la première qui l'a fait) ; ailleurs, la page /boite. Plus stricte que la
// règle d'avant de yah (la machine de la dernière session qui lui a passé la demande, sinon celle qui a ouvert
// le fil) : ce qu'elle admet, les deux règles l'admettent. Un passage dont on ne sait pas à qui il est allé
// compte comme passé à la personne.
export type BandPlace = { machine: string | null; passedBy?: string }

export function bandPlace(thread: Thread): BandPlace {
  const machine = thread.messages.find(one => one.id === thread.id)?.machine ?? null
  const passer = thread.messages.find(one => one.kind === 'passee' && one.machine !== machine && isPassedToPerson(one, thread))
  return passer ? { machine, passedBy: passer.machine ?? '?' } : { machine }
}

function isPassedToPerson(message: Message, thread: Thread): boolean {
  const to = (message.detail as { to?: unknown } | null)?.to
  return typeof to === 'string' ? key(to) === PERSON : thread.assignee === PERSON
}
