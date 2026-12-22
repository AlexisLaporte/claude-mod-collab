import { MACHINE, SHORT } from './registry'
import { TRANSVERSE } from './store'
import { clip } from './util'
import { call, detailOf, needClient } from './yah'
import type { Reply } from './yah'

// ---------- Acteurs et projets de yah (étape 2 du modèle cible) ----------
// Les écritures passent par les routes des acteurs et des projets : un rôle (groupe, manager, rang,
// statut) par PUT /actors/{nom}, sa fiche par /actors/{nom}/card ; un groupe (statut, dossier de
// travail) par PUT /projects/{g}, ses deux textes par /projects/{g}/brief et /projects/{g}/current.
// Les versions se lisent dans GET /actors/{nom} et GET /projects/{g}.
// Toujours sur la version lue (If-Match), ou sur rien (If-None-Match: *) pour créer.
// Les lectures des consignes restent sur /sync : yah y tient la description recomposée (le brief, puis
// l'arbre tiré des acteurs), la fiche de groupe (son titre de dossier) et le chantier pendant la bascule.

export type Actor = {
  kind: 'role' | 'person'; name: string; group: string | null; manager: string | null
  rank: number; status: 'active' | 'archived'; manages: boolean; version: number; card: number | null
}
export type Project = { name: string; status: 'active' | 'archived'; folder: string | null; version: number; brief: number | null; current: number | null }
// Un texte versionné de yah : la fiche d'un rôle, le brief ou l'en cours d'un groupe.
export type Part = { part: 'card'; role: string } | { part: 'brief' | 'current'; group: string }
export type Live = { version: number; body: string; machine?: string; role?: string; at?: number }
export type LiveWritten = { version: number } | { conflict: Live | undefined }
// Ce qu'une écriture d'acteur change : absent, gardé tel que yah le tient.
export type ActorChange = { group?: string | null; manager?: string | null; status?: 'active' | 'archived'; after?: string | null }

export function pathOf(part: Part) {
  return part.part === 'card' ? `/actors/${encodeURIComponent(part.role)}/card` : `/projects/${part.group}/${part.part}`
}

// Le groupe d'un acteur tel que le mod l'écrit : « _ » pour un rôle transverse (group null dans yah).
export function groupOfActor(actor: Actor) {
  return actor.group ?? TRANSVERSE
}

function groupForYah(group: string) {
  return group === TRANSVERSE ? null : group
}

function refusal(what: string, reply: Reply) {
  return `${what} : yah refuse (${reply.status} : ${detailOf(reply)})`
}

function isActor(one: any): one is Actor {
  return !!one && (one.kind === 'role' || one.kind === 'person') && typeof one.name === 'string' &&
    (one.group === null || typeof one.group === 'string') && (one.manager === null || typeof one.manager === 'string') &&
    (one.status === 'active' || one.status === 'archived') && Number.isSafeInteger(one.version)
}

function isProject(one: any): one is Project {
  return !!one && typeof one.name === 'string' && (one.status === 'active' || one.status === 'archived') &&
    (one.folder === null || typeof one.folder === 'string') && Number.isSafeInteger(one.version)
}

// Le rôle de ce nom, actif ou archivé, tel que yah le tient à l'instant (GET /actors/{nom}, qui ne rend
// que des rôles) ; undefined s'il n'existe pas.
export async function actorNamed($: any, name: string): Promise<Actor | undefined> {
  await needClient($)
  const path = `/actors/${encodeURIComponent(name.trim())}`
  const reply = await call($, 'GET', path)
  if (reply.status === 404) return undefined
  if (reply.status !== 200 || !isActor(reply.body)) throw new Error(`GET ${path} : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  return reply.body
}

// Le groupe de ce nom, tel que yah le tient à l'instant ; undefined s'il n'existe pas.
export async function projectNamed($: any, group: string): Promise<Project | undefined> {
  await needClient($)
  const path = `/projects/${group}`
  const reply = await call($, 'GET', path)
  if (reply.status === 404) return undefined
  if (reply.status !== 200 || !isProject(reply.body)) throw new Error(`GET ${path} : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  return reply.body
}

function liveOf(reply: Reply): Live {
  const body = reply.body
  if (!Number.isSafeInteger(body?.version) || typeof body?.body !== 'string') throw new Error(`réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  const machine = typeof body.author?.machine === 'string' && MACHINE.test(body.author.machine) ? body.author.machine : undefined
  const role = typeof body.author?.role === 'string' && SHORT.test(body.author.role) ? body.author.role : undefined
  return { version: body.version, body: body.body, machine, role, at: typeof body.at === 'number' ? body.at : undefined }
}

// La version en vigueur d'un texte ; undefined si yah n'en a pas.
export async function liveText($: any, part: Part): Promise<Live | undefined> {
  await needClient($)
  const reply = await call($, 'GET', pathOf(part))
  if (reply.status === 404) return undefined
  if (reply.status !== 200) throw new Error(refusal(`GET ${pathOf(part)}`, reply))
  return liveOf(reply)
}

// Une nouvelle version, sur expected (If-Match), ou un texte neuf (expected 0 : If-None-Match: *).
// Une autre version en vigueur (412) : { conflict } avec celle de yah. signAs : voir call (yah.ts).
export async function putText($: any, part: Part, body: string, expected: number, signAs?: string): Promise<LiveWritten> {
  await needClient($)
  const headers: Record<string, string> = expected ? { 'If-Match': `"${expected}"` } : { 'If-None-Match': '*' }
  const reply = await call($, 'PUT', pathOf(part), { body: { body }, headers, isWrite: true, signAs, isForbiddenAnswer: true })
  if (reply.status === 412) return { conflict: await liveText($, part) }
  if (reply.status !== 200 || !Number.isSafeInteger(reply.body?.version)) throw new Error(refusal(`PUT ${pathOf(part)}`, reply))
  return { version: reply.body.version }
}

// Le corps d'un PUT /actors/{nom} : l'état entier du rôle, ce qui change remplacé ; after seulement s'il
// est donné (absent, sa place ne change pas).
export function actorBody(actor: Actor | undefined, change: ActorChange) {
  const group = change.group !== undefined ? change.group : actor?.group ?? null
  const manager = change.manager !== undefined ? change.manager : actor?.manager ?? null
  const status = change.status ?? actor?.status ?? 'active'
  return { group, manager, status, ...(change.after !== undefined ? { after: change.after } : {}) }
}

// Crée (actor absent) ou change un rôle d'un coup, sur sa version. Un 409 ou un 422 porte la raison de yah.
export async function putActor($: any, name: string, actor: Actor | undefined, change: ActorChange, signAs?: string): Promise<Actor> {
  await needClient($)
  const headers: Record<string, string> = actor ? { 'If-Match': `"${actor.version}"` } : { 'If-None-Match': '*' }
  const body = actorBody(actor, { ...change, ...(change.group !== undefined && change.group !== null ? { group: groupForYah(change.group) } : {}) })
  const path = `/actors/${encodeURIComponent(name)}`
  const reply = await call($, 'PUT', path, { body, headers, isWrite: true, signAs, isForbiddenAnswer: true })
  if (reply.status === 412) throw new Error(`le rôle « ${name} » a changé entre-temps dans yah : rien n'est écrit ; relis-le et refais ton geste.`)
  if (reply.status !== 200 || !isActor(reply.body)) throw new Error(refusal(`PUT ${path}`, reply))
  return reply.body
}

// Crée (project absent) ou change un groupe : son statut, son dossier de travail.
export async function putProject($: any, group: string, project: Project | undefined, change: { status?: 'active' | 'archived'; folder?: string | null }): Promise<Project> {
  await needClient($)
  const headers: Record<string, string> = project ? { 'If-Match': `"${project.version}"` } : { 'If-None-Match': '*' }
  const body = { status: change.status ?? project?.status ?? 'active', folder: change.folder !== undefined ? change.folder : project?.folder ?? null }
  const path = `/projects/${group}`
  const reply = await call($, 'PUT', path, { body, headers, isWrite: true, isForbiddenAnswer: true })
  if (reply.status === 412) throw new Error(`le groupe « ${group} » a changé entre-temps dans yah : rien n'est écrit ; refais ton geste.`)
  if (reply.status !== 200 || !isProject(reply.body)) throw new Error(refusal(`PUT ${path}`, reply))
  return reply.body
}

// Qui a écrit une version : « version 3 de yah, écrite sur server-1 par « api lead » ».
export function originOfLive(live: Live) {
  return `version ${live.version} de yah${live.machine ? `, écrite sur ${live.machine}${live.role ? ` par « ${clip(live.role, 80)} »` : ''}` : ''}`
}
