import { forPerson, lineOf, readThreads } from './fils'
import { historyText } from './historique'
import { askedAfter } from './tasks'
import { noteAskedContext } from './vues'
import { managedRole } from './roles'
import { entries } from './registry'
import { ASK_TOOL, S } from './state'
import { viewsOf } from './threads'
import type { Header, Priority, Queue } from './threads'
import { returnsText } from './urgency'
import { clip, key, plainText, since } from './util'
import {
  PERSON, ThreadRefused, changeThread, closeThread, isMaybeDone, isUnreachable, openThread, reopenThread, threadHeaders, writeThread, yahRemoteEntries, yahThreads,
} from './yah'
import type { Change, Opening } from './yah'

// ---------- Les outils send, task et ask, sur les fils ----------
// Un seul objet, le fil : une info, ou une demande qui a un porteur et un statut. send écrit à un autre
// rôle (ouvre un fil, ou écrit dans un fil avec reply_to) et lit (read) ; task tient les demandes que le
// rôle porte (ses quatre vues, ranger, passer, clore) ; ask est le raccourci d'une demande ou d'une info
// à la personne. Chaque geste part à yah sur le moment, avec une clé d'idempotence : yah injoignable,
// rien n'est parti, et l'outil le dit.

const ABOUT = /^[a-z0-9][a-z0-9.-]{0,39}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const SUBJECT_MAX = 120
const PRIORITIES = ['P1', 'P2', 'P3']

// Les anciennes sortes de message : une erreur qui nomme la bonne forme, sans correspondance cachée.
const OLD_KINDS: Record<string, string> = {
  tache: 'kind « tache » n\'existe plus : kind « demande » (elle a un porteur, qui la range puis la clôt).',
  bloque: 'kind « bloque » n\'existe plus : kind « demande » avec blocking: true (tu ne peux plus avancer sans elle).',
  fait: 'kind « fait » n\'existe plus : un travail fini clôt sa demande (outil task, action update, status completed, result : ce qui est fait, avec le commit ou le lien) ; sinon kind « info ».',
  reponse: 'kind « reponse » n\'existe plus : écris dans le fil, avec reply_to (son numéro) et message, sans kind ni to.',
  question: 'Une question à la personne : outil ask.',
}

function need(isOk: boolean, text: string) {
  if (!isOk) throw new Error(text)
}

// Seulement ces paramètres pour cette action.
function only(e: any, action: string, allowed: string[]) {
  const extra = Object.keys(e).filter(name => e[name] !== undefined && name !== 'action' && !allowed.includes(name))
  need(!extra.length, `${extra.join(', ')} : pas pour l'action ${action}${allowed.length ? ` (elle prend ${allowed.join(', ')})` : ''}.`)
}

function subjectOf(raw: unknown): string {
  const subject = plainText(String(raw ?? '')).replace(/\s+/g, ' ').trim()
  need(!!subject, 'Il faut subject : le sujet, en une ligne, lisible sans le message.')
  need(subject.length <= SUBJECT_MAX, `subject : ${SUBJECT_MAX} caractères au plus (il en a ${subject.length}).`)
  return subject
}

function idOf(raw: unknown, field = 'id'): number {
  const id = Number(raw)
  need(Number.isSafeInteger(id) && id > 0, `${field} : le numéro d'un fil.`)
  return id
}

// Les demandes ouvertes de role (portées par lui, ou attendues par lui) dont le numéro finit par ces
// chiffres, complétés de zéros à gauche : la personne désigne une tâche par les trois derniers chiffres
// de son numéro (« termine 718 »), que l'écran montre en gras.
export function suffixMatches(headers: Iterable<Header>, role: string, digits: string): Header[] {
  const tail = digits.padStart(3, '0')
  const wanted = key(role)
  return [...headers].filter(one => one.kind === 'demande' && (one.status === 'ouverte' || one.status === null)
    && (key(one.assignee ?? '') === wanted || key(one.author ?? '') === wanted) && String(one.id).endsWith(tail))
}

// Le numéro d'un fil donné à un outil : un à trois chiffres désignent la demande ouverte de role qui
// finit ainsi (suffixMatches) ; aucune, le numéro tel quel (yah dira qu'il ne le montre pas) ; plusieurs,
// refusé en les nommant, jamais un choix au hasard. Sans rôle, le numéro tel quel.
async function idIn($: any, raw: unknown, role: string | undefined, field = 'id'): Promise<number> {
  const digits = String(raw ?? '').trim()
  if (!role || !/^\d{1,3}$/.test(digits)) return idOf(raw, field)
  const found = suffixMatches(await threadHeaders($), role, digits)
  need(found.length < 2, `${field} ${digits} : ${found.length} demandes ouvertes de « ${role} » finissent ainsi : ${found.map(named).join(', ')} ; donne le numéro entier.`)
  return found[0]?.id ?? idOf(raw, field)
}

// Une demande, pour une réponse d'outil : son numéro entier et son sujet, pour qu'une erreur de numéro se voie.
function named(one: Header) {
  return `n° ${one.id} « ${clip(plainText(one.subject), 80)} »`
}

function priorityOf(raw: unknown): Priority | null {
  if (raw === '') return null
  need(PRIORITIES.includes(String(raw)), 'priority : P1, P2, P3, ou vide pour la retirer.')
  return String(raw) as Priority
}

function dueOf(raw: unknown): string | null {
  if (raw === '') return null
  need(DAY.test(String(raw)), 'due : une date AAAA-MM-JJ, ou vide pour la retirer.')
  return String(raw)
}

// Les jours où la demande revient en tête de « maintenant » ; [] les retire. yah contrôle les dates et dit
// lui-même ce qu'il refuse (422) : le refus revient tel quel.
function remindersOf(raw: unknown): string[] {
  need(Array.isArray(raw) && raw.every(one => typeof one === 'string'), 'reminders : une liste de jours AAAA-MM-JJ ([] les retire).')
  return raw as string[]
}

function refOf(raw: unknown): string | null {
  if (raw === '') return null
  need(/^https:\/\/\S+$/.test(String(raw)), 'ref : une URL https (une issue GitHub, une page de documentation), ou vide pour la retirer.')
  return String(raw)
}

// Le destinataire : un rôle (« rôle@machine » ou un identifiant de session ne valent plus : yah trouve sa
// machine), ou un groupe ; tout le monde, pour une info.
function destination(e: any): Opening['to'] {
  const given = ['to', 'to_group', 'to_all'].filter(name => e[name] !== undefined && e[name] !== false)
  need(given.length === 1, 'Il faut un destinataire : to (un rôle), to_group (un groupe : sa demande va à son manager) ou to_all (une info pour tous).')
  if (e.to_all !== undefined) return { all: true }
  if (e.to_group !== undefined) return { group: String(e.to_group).trim() }
  const to = String(e.to).trim().replace(/^@/, '')
  need(!to.includes('@'), `to : le rôle seul (« ${to.replace(/@.*$/, '')} »), sans machine : yah la trouve.`)
  need(key(to) !== key(PERSON), 'Pour la personne : outil ask.')
  need(!/^[0-9a-f]{8}$/.test(to), 'to : une session sans rôle ne reçoit pas de fil ; écris à un rôle (outil role, search).')
  return { actor: to }
}

// Un refus de yah, dit à la session ; yah injoignable : rien n'est parti.
function refusal(err: unknown, gesture: string): never {
  if (err instanceof ThreadRefused) {
    if (err.code === 'role_required') throw new Error(`${gesture} : cette session n'a pas de rôle ; /role <nom> d'abord.`)
    if (err.code === 'role_unknown') throw new Error(`${gesture} : rôle inconnu (outil role, search, pour le trouver).`)
    if (err.code === 'about_open') throw new Error(`${gesture} : une demande ouverte de toi sur ce sujet (about) existe déjà ; écris dans son fil (reply_to).`)
    if (err.status === 412) throw new Error(`${gesture} : le fil a changé entre-temps ; relis-le (outil task, action get) et refais le geste.`)
    throw new Error(`${gesture} : ${err.message}`)
  }
  if (isMaybeDone(err)) throw new Error(`${gesture} : yah n'a pas répondu, même après trois envois ; le geste est peut-être parti. Vérifie (outil task, action list ou get) avant de le refaire.`)
  if (isUnreachable(err)) throw new Error(`${gesture} : yah ne répond pas, rien n'est parti ; refais le geste dans un moment.`)
  throw err
}

function who(name: string | null) {
  return name === PERSON ? 'la personne' : `« ${name ?? '?'} »`
}

// ---------- send ----------

export async function sendTool($: any, e: any): Promise<string> {
  const action = String(e.action ?? 'send')
  if (action === 'read') {
    only(e, 'read', ['id', 'ids', 'full'])
    const raws: unknown[] = e.ids !== undefined ? (Array.isArray(e.ids) ? e.ids : String(e.ids).split(',')) : [e.id]
    const ids: number[] = []
    for (const one of raws) ids.push(await idIn($, one, S.role, e.ids !== undefined ? 'ids' : 'id'))
    need(ids.length >= 1 && ids.length <= 50, 'ids : 1 à 50 numéros.')
    need(e.full === undefined || typeof e.full === 'boolean', 'full : true ou false.')
    return readThreads($, ids, e.full === true)
  }
  need(action === 'send', `Action inconnue « ${action} » : send, read. Clore ou ranger une demande : outil task ; retirer la tienne : outil task, action update, status dropped.`)
  need(!!S.role, 'Cette session n\'a pas de rôle : elle n\'écrit ni ne reçoit de fil ; /role <nom> d\'abord.')
  if (e.kind !== undefined && OLD_KINDS[String(e.kind)]) throw new Error(OLD_KINDS[String(e.kind)])
  const text = e.message === undefined ? undefined : String(e.message)
  if (e.reply_to !== undefined) {
    only(e, 'send avec reply_to', ['reply_to', 'message'])
    need(!!text?.trim(), 'Il faut message : ce que tu écris dans le fil.')
    const id = await idIn($, e.reply_to, S.role, 'reply_to')
    const header = await writeThread($, id, { text }, { idempotencyKey: crypto.randomUUID() }).catch(err => refusal(err, `fil n° ${id}`))
    return `Écrit dans le fil n° ${header.id} « ${clip(header.subject, 80)} » : ses participants l'ont en Nouvelles.`
  }
  only(e, 'send', ['to', 'to_group', 'to_all', 'kind', 'subject', 'message', 'blocking', 'priority', 'about', 'due', 'ref'])
  need(e.kind === 'info' || e.kind === 'demande', 'kind : info (à lire) ou demande (un travail, que son porteur range puis clôt).')
  const to = destination(e)
  const subject = subjectOf(e.subject)
  need(!!text?.trim(), 'Il faut message : lisible sans le contexte de cette session.')
  const extras = ['blocking', 'priority', 'about', 'due', 'ref'].filter(name => e[name] !== undefined)
  need(e.kind === 'demande' || !extras.length, `${extras.join(', ')} : seulement pour une demande ; une info n'a que to, subject et message.`)
  need(!('all' in to) || e.kind === 'info', 'to_all : une info seulement ; une demande va à un rôle ou à un groupe.')
  if (e.about !== undefined) need(ABOUT.test(String(e.about)), 'about : une clé courte et stable du sujet (minuscules, chiffres, « . » et « - », 40 au plus).')
  const opening: Opening = {
    kind: e.kind, to, subject, text,
    ...(e.blocking === true ? { blocking: true } : {}),
    ...(e.priority !== undefined && e.priority !== '' ? { priority: priorityOf(e.priority)! } : {}),
    ...(e.about !== undefined ? { about: String(e.about) } : {}),
    ...(e.due !== undefined && e.due !== '' ? { due: dueOf(e.due)! } : {}),
    ...(e.ref !== undefined && e.ref !== '' ? { ref: refOf(e.ref)! } : {}),
  }
  const header = await openThread($, opening, { idempotencyKey: crypto.randomUUID() }).catch(err => refusal(err, 'envoi'))
  const dest = header.assignee ? who(header.assignee) : 'actor' in to ? who(to.actor) : 'group' in to ? `le groupe « ${to.group} »` : 'tous'
  if (header.kind === 'info') return `Info n° ${header.id} envoyée à ${dest} : elle l'a en Nouvelles.`
  return `Demande n° ${header.id} ouverte chez ${dest} : elle l'a en Nouvelles${header.assignee ? await wakeSaid($, header.assignee) : ''}. `
    + 'Elle est dans ta vue J\'attends ; sa réponse ou sa clôture t\'arrive par une ligne.'
}

// Ce que le réveil fera pour le porteur : rouvrir sa dernière session, s'il en a une connue sur une des
// machines ; sinon, rien ne la rouvrira. La liste de l'autre machine illisible : rien n'est promis.
async function wakeSaid($: any, role: string): Promise<string> {
  const remote = await yahRemoteEntries($).catch(() => undefined)
  const known = [...await entries($), ...(remote ?? [])].some(one => !!one.role && key(one.role) === key(role))
  if (known) return ', et sa machine la rouvre si elle est fermée'
  return remote ? ' ; aucune session de ce rôle n\'est connue sur les machines : rien ne la rouvrira tant qu\'une session ne prend pas ce rôle' : ''
}

// ---------- task ----------

function ageOf(one: Header, now: number) {
  return since(one.changedAt || one.at, now)
}

function marksOf(one: Header) {
  return [one.starred ? '★ priorité de la personne' : '', one.priority, one.blocking ? 'bloquante' : '', one.due ? `échéance ${one.due}` : '', returnsText(one)].filter(Boolean).join(', ')
}

function taskLine(one: Header, role: string, now: number, position?: number) {
  const marks = marksOf(one)
  const from = one.author && key(one.author) !== key(role) ? `, de ${who(one.author)}` : ''
  const ref = one.ref ? ` — ${one.ref}` : ''
  return `${position !== undefined ? `${position}. ` : ''}n° ${one.id}${marks ? ` (${marks})` : ''} « ${clip(plainText(one.subject), SUBJECT_MAX)} »${from}${ref}`
    + `${one.channel === 'invite' ? ' [tapée par la personne]' : ''} — ${ageOf(one, now)}`
}

function waitingLine(one: Header, role: string, now: number) {
  const where = one.owner ? `pour ${one.owner} (personne extérieure)` : `chez ${who(one.assignee)}`
  const unread = one.readers.find(r => key(r.actor) === key(role))?.unread ?? 0
  return `n° ${one.id}${marksOf(one) ? ` (${marksOf(one)})` : ''} « ${clip(plainText(one.subject), SUBJECT_MAX)} » ${where}, depuis ${since(one.at, now)}`
    + `${unread ? ` — ${unread} message(s) non lu(s)` : ''}`
}

// Les quatre vues d'un rôle, depuis les en-têtes relevés sur le poste.
export async function viewsText($: any, role: string): Promise<string> {
  const views = viewsOf(role, await threadHeaders($))
  const now = await $.clock.now()
  const parts: string[] = []
  if (views.news.length) parts.push(`Nouvelles (${views.news.length}) — les lire : outil send, action read ; les ranger : action move :\n${views.news.map(one => `— ${lineOf(one, role)}`).join('\n')}`)
  parts.push(views.now.length ? `Maintenant (dans l'ordre, la première en cours) :\n${views.now.map((one, i) => taskLine(one, role, now, i + 1)).join('\n')}` : 'Maintenant : rien.')
  if (views.later.length) parts.push(`Plus tard :\n${views.later.map((one, i) => taskLine(one, role, now, i + 1)).join('\n')}`)
  if (views.waiting.length) parts.push(`J'attends :\n${views.waiting.map(one => waitingLine(one, role, now)).join('\n')}`)
  return parts.join('\n\n')
}

// Le fil qui précède la place voulue dans une file (1 : la tête) ; undefined : au bout.
function afterOf(queue: Header[], at: unknown, movedId?: number): number | null | undefined {
  if (at === undefined) return undefined
  const position = Number(at)
  need(Number.isSafeInteger(position) && position >= 1, 'at : la place dans la file, 1 pour la tête.')
  const others = queue.filter(one => one.id !== movedId)
  if (position === 1) return null
  return (others[Math.min(position, others.length + 1) - 2] ?? others.at(-1))?.id ?? null
}

// Le rôle dont on lit ou range les demandes : le sien, ou celui d'un rôle sous soi (yah vérifie).
// Le rôle dont on lit la liste : le sien, ou, pour un manager, celui d'un rôle sous lui.
async function roleOf($: any, e: any): Promise<string> {
  need(!!S.role, 'Cette session n\'a pas de rôle.')
  if (e.role === undefined || String(e.role).trim() === S.role) return S.role!
  return managedRole($, String(e.role), 'Lecture', 'role')
}

// Le fil d'un numéro, pour agir dessus avec sa version : le cache du poste, sinon yah (la relève peut être
// en retard, ou suivre un rechargement). Refusé si yah ne le montre pas, ou s'il est clos (sauf pour le
// rouvrir : isClosedOk), en disant lequel des deux.
async function headerOf($: any, id: number, isClosedOk = false): Promise<Header> {
  let found: Header | undefined = (await threadHeaders($)).find(one => one.id === id)
  if (!found) {
    found = (await yahThreads($, [id]).catch(err => refusal(err, `n° ${id}`)))[0]
    need(!!found, `n° ${id} : yah ne montre pas ce fil à « ${S.role} » ; vérifie le numéro (outil task, action list).`)
  }
  const isOpen = found!.status === 'ouverte' || found!.status === null
  need(isOpen || isClosedOk, `n° ${id} est déjà ${found!.status === 'faite' ? 'faite' : 'abandonnée'} : rien à y changer (pour la rouvrir : status pending).`)
  return found!
}

export async function taskTool($: any, e: any): Promise<string> {
  const action = String(e.action ?? 'list')
  if (action === 'situation') throw new Error('L\'action situation est retirée : ta situation se lit dans tes fils (outil role, etat). Un résultat de clôture dit ce qui est fait, avec le commit ou le lien.')
  const role = await roleOf($, e)
  if (action === 'list') {
    only(e, 'list', ['role'])
    return viewsText($, role)
  }
  if (action === 'get') {
    only(e, 'get', ['id'])
    return readThreads($, [await idIn($, e.id, role)], true)
  }
  // archive : l'historique où role a pris part (historyText), cherché par mots (q), entre deux jours,
  // page par page (before, le repère que donne la page d'avant).
  if (action === 'archive') {
    only(e, 'archive', ['role', 'since', 'until', 'q', 'before'])
    const day = (raw: unknown, field: string) => {
      need(DAY.test(String(raw)), `${field} : une date AAAA-MM-JJ.`)
      return Date.parse(`${raw}T00:00:00`)
    }
    const ask = {
      q: e.q === undefined ? undefined : String(e.q).trim() || undefined,
      since: e.since === undefined ? undefined : day(e.since, 'since'),
      until: e.until === undefined ? undefined : day(e.until, 'until') + 86400000,
      before: e.before === undefined ? undefined : String(e.before),
    }
    return historyText($, role, ask).catch(err => refusal(err, 'archive'))
  }
  const views = viewsOf(role, await threadHeaders($))
  if (action === 'create') {
    only(e, 'create', ['role', 'subject', 'description', 'queue', 'at', 'priority', 'due', 'reminders', 'ref', 'owner'])
    need(e.role === undefined || key(String(e.role)) === key(S.role!), 'create : une demande à un autre rôle part par l\'outil send, kind « demande ».')
    const queue: Queue = e.queue === undefined ? 'now' : String(e.queue) as Queue
    need(queue === 'now' || queue === 'later', 'queue : now ou later.')
    const after = afterOf(queue === 'now' ? views.now : views.later, e.at)
    const opening: Opening = {
      kind: 'demande', to: { actor: S.role! }, subject: subjectOf(e.subject), queue,
      ...(e.description ? { text: String(e.description) } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(e.priority !== undefined && e.priority !== '' ? { priority: priorityOf(e.priority)! } : {}),
      ...(e.due !== undefined && e.due !== '' ? { due: dueOf(e.due)! } : {}),
      ...(e.reminders !== undefined ? { reminders: remindersOf(e.reminders) } : {}),
      ...(e.ref !== undefined && e.ref !== '' ? { ref: refOf(e.ref)! } : {}),
      ...(e.owner ? { owner: String(e.owner).trim() } : {}),
    }
    const header = await openThread($, opening, { idempotencyKey: crypto.randomUUID() }).catch(err => refusal(err, 'création'))
    const back = returnsText(header)
    return `Tâche n° ${header.id} créée${header.owner ? `, portée pour ${header.owner} (dans J'attends)` : ` en ${queue === 'now' ? 'maintenant' : 'plus tard'}`}${back ? ` (${back})` : ''}.`
  }
  const id = await idIn($, e.id, role)
  const header = await headerOf($, id, action === 'update' && e.status === 'pending')
  const it = named(header)
  if (action === 'move') {
    only(e, 'move', ['role', 'id', 'queue', 'at'])
    const queue = String(e.queue ?? header.queue ?? '') as Queue
    need(queue === 'now' || queue === 'later', 'queue : now ou later (une Nouvelle se range ainsi).')
    need(!(header.starred && queue === 'later'), `n° ${id} est une priorité de la personne (★) : elle reste en maintenant jusqu'à ce qu'elle soit finie ; si quelque chose te bloque, dis-le-lui (outil ${ASK_TOOL}).`)
    const after = afterOf(queue === 'now' ? views.now : views.later, e.at, id)
    await changeThread($, id, { queue, ...(after !== undefined ? { after } : {}) }, header.version).catch(err => refusal(err, `n° ${id}`))
    // La place relue dans la vue : les étoilées restent en tête, une autre demande se range après elles.
    const placed = viewsOf(role, await threadHeaders($))[queue].findIndex(one => one.id === id) + 1
    return `${it} rangée en ${queue === 'now' ? 'maintenant' : 'plus tard'}${placed > 0 ? `, place ${placed}` : ''}.`
  }
  need(action === 'update', `Action inconnue « ${action} » : list, get, create, update, move, archive.`)
  only(e, 'update', ['role', 'id', 'status', 'result', 'priority', 'due', 'reminders', 'ref', 'owner', 'assignee', 'blocking', 'starred'])
  if (e.starred !== undefined) {
    need(e.starred === true, 'starred : seulement true ; la personne seule retire l\'étoile, sur le site.')
    const others = ['status', 'result', 'priority', 'due', 'reminders', 'ref', 'owner', 'assignee', 'blocking'].filter(name => e[name] !== undefined)
    need(!others.length, `starred : seul ; ${others.join(', ')} dans un autre update.`)
    await changeThread($, id, { starred: true }, header.version).catch(err => refusal(err, `n° ${id}`))
    return `${it} étoilée : une priorité de la personne, en tête de maintenant jusqu'à ce qu'elle soit finie.`
  }
  if (e.status !== undefined) {
    const others = ['priority', 'due', 'reminders', 'ref', 'owner', 'assignee', 'blocking'].filter(name => e[name] !== undefined)
    need(!others.length, `status : seul (avec result) ; ${others.join(', ')} dans un autre update.`)
    const result = e.result === undefined ? '' : String(e.result).trim()
    if (e.status === 'pending') {
      const reopened = await reopenThread($, id, result || 'rouverte', { idempotencyKey: crypto.randomUUID() }).catch(err => refusal(err, `n° ${id}`))
      return `${it} rouverte : elle repart en Nouvelles chez ${who(reopened.assignee)}.`
    }
    need(e.status === 'completed' || e.status === 'dropped', 'status : completed (faite), dropped (abandonnée ; ta demande chez un autre : retirée), pending (rouverte).')
    need(!!result, e.status === 'completed' ? 'result : ce qui est fait, avec le commit ou le lien.' : 'result : pourquoi tu y renonces.')
    const status = e.status === 'completed' ? 'faite' : 'abandonnee'
    await closeThread($, id, status, result, { version: header.version, idempotencyKey: crypto.randomUUID() }).catch(err => refusal(err, `n° ${id}`))
    const isTheirs = header.author && key(header.author) !== key(role) && header.author !== PERSON
    return `${it} ${status === 'faite' ? 'faite' : 'abandonnée'}${isTheirs ? ` : ${who(header.author)} voit sa clôture en Nouvelles` : ''}.`
  }
  if (e.assignee !== undefined) {
    const others = ['priority', 'due', 'reminders', 'ref', 'owner', 'blocking', 'result'].filter(name => e[name] !== undefined)
    need(!others.length, `assignee : seul ; ${others.join(', ')} dans un autre update.`)
    const passed = await changeThread($, id, { assignee: String(e.assignee).trim() }, header.version).catch(err => refusal(err, `n° ${id}`))
    return `${it} passée à ${who(passed.assignee)} : elle l'a en Nouvelles.`
  }
  need(e.result === undefined, 'result : avec status completed ou dropped.')
  const change: Change = {
    ...(e.priority !== undefined ? { priority: priorityOf(e.priority) } : {}),
    ...(e.due !== undefined ? { due: dueOf(e.due) } : {}),
    ...(e.reminders !== undefined ? { reminders: remindersOf(e.reminders) } : {}),
    ...(e.ref !== undefined ? { ref: refOf(e.ref) } : {}),
    ...(e.owner !== undefined ? { owner: String(e.owner).trim() || null } : {}),
    ...(e.blocking !== undefined ? { blocking: e.blocking === true } : {}),
  }
  need(Object.keys(change).length > 0, 'update : status, priority, due, reminders, ref, owner, blocking, starred ou assignee.')
  const changed = await changeThread($, id, change, header.version).catch(err => refusal(err, `n° ${id}`))
  const back = returnsText(changed)
  return `${it} mise à jour${back ? ` (${back})` : ''}.`
}

// ---------- ask ----------

export async function askTool($: any, e: any): Promise<string> {
  const action = String(e.action ?? 'list')
  need(!!S.role, 'Cette session n\'a pas de rôle : elle n\'écrit pas à la personne par yah ; /role <nom> d\'abord, ou AskUserQuestion.')
  if (action === 'list') {
    only(e, 'list', [])
    const open = await forPerson($)
    const now = await $.clock.now()
    return open.length
      ? open.map(one => `n° ${one.id} ${one.kind === 'demande' ? 'question' : 'info'} « ${clip(plainText(one.subject), SUBJECT_MAX)} », depuis ${since(one.at, now)}`).join('\n')
      : 'Rien de toi n\'attend la personne.'
  }
  if (action === 'close') {
    only(e, 'close', ['id', 'text'])
    const id = await idIn($, e.id, S.role)
    const header = await headerOf($, id)
    need(header.kind === 'demande', 'Une info ne se retire pas : elle quitte le bandeau quand la personne la lit.')
    await closeThread($, id, 'abandonnee', String(e.text ?? '').trim() || 'retirée par la session', { version: header.version, idempotencyKey: crypto.randomUUID() })
      .catch(err => refusal(err, `n° ${id}`))
    return `Question ${named(header)} retirée du bandeau et de sa page /boite.`
  }
  need(action === 'ask' || action === 'tell', `Action inconnue « ${action} » : ask, tell, close, list.`)
  if (e.kind !== undefined) throw new Error('kind n\'existe plus : tell est une info ; ce que tu attends d\'elle pour avancer, une question (ask) avec blocking: true.')
  const isAsk = action === 'ask'
  only(e, action, isAsk ? ['subject', 'text', 'options', 'about', 'blocking', 'priority'] : ['subject', 'text'])
  const subject = subjectOf(e.subject)
  need(!!e.text, `Il faut text : ${isAsk ? 'ta question' : 'ce qu\'elle doit lire'}, en mots qu'elle comprend sans le fil.`)
  const opening: Opening = { kind: isAsk ? 'demande' : 'info', to: { actor: PERSON }, subject, text: String(e.text) }
  if (isAsk) {
    const options = Array.isArray(e.options) ? e.options.map(String).map((one: string) => one.trim()).filter(Boolean) : []
    need(options.length >= 2 && options.length <= 3 && new Set(options).size === options.length && options.every((one: string) => one.length <= 80),
      'options : 2 ou 3 réponses distinctes de 80 caractères au plus, la recommandée d\'abord (le texte libre est ajouté d\'office).')
    opening.options = options
    if (e.about !== undefined) {
      need(ABOUT.test(String(e.about)), 'about : une clé courte et stable du sujet (minuscules, chiffres, « . » et « - », 40 au plus).')
      opening.about = String(e.about)
    }
    if (e.blocking === true) opening.blocking = true
    if (e.priority !== undefined && e.priority !== '') opening.priority = priorityOf(e.priority)!
  }
  const header = await openThread($, opening, { idempotencyKey: crypto.randomUUID() }).catch(err => refusal(err, isAsk ? 'question' : 'info'))
  if (isAsk) await noteAskedContext($, header.id, await askedAfter($).catch(() => undefined))
  return isAsk
    ? `Question n° ${header.id} posée : au-dessus de son invite et sur sa page /boite (téléphone compris). Elle y répond quand elle veut ; continue ton travail.`
    : `Info n° ${header.id} affichée au-dessus de son invite et sur sa page /boite, jusqu'à ce qu'elle la lise.`
}
