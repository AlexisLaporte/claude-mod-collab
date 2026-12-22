import { MACHINE, SHORT } from './registry'
import { S } from './state'
import { key, kindOf, readJson, writeAtomic } from './util'

// ---------- Ce que cette machine a de yah ----------
// yah (yah.ts) tient les fiches de rôle, le brief et l'en cours des groupes, l'organigramme (chaque
// rôle, son groupe, son manager, son statut) et les groupes (statut, dossier de travail) ; aucun
// fichier n'en est la source. La session du bail les relève dans un cache privé (yah/releve.json) :
// les textes par GET /texts, les rôles par GET /actors, les groupes par GET /projects. Toutes les
// sessions de la machine le lisent ici, sans réseau : un tour n'attend jamais yah, et yah injoignable,
// le cache sert.
//
// Une machine ne lit que les groupes qu'elle a adoptés (yah/adopted.json), et les rôles transverses
// (sans groupe dans yah, « _ » pour le mod) : un groupe nouveau dans yah ne devient des consignes ici
// qu'avec l'accord de la personne (outil role, adopt). La première fois, la liste reprend les groupes
// qu'avait le dossier ~/.claude/groups de la machine, quand ces textes y étaient des fichiers.

// Un texte de yah : la fiche d'un rôle (card, owner : le rôle), le brief ou l'en cours d'un groupe
// (owner : le groupe). machine, role, at : qui a écrit cette version, et quand.
export type TextKind = 'card' | 'brief' | 'current'
export type Text = { kind: TextKind; owner: string; version: number; body: string; machine?: string; role?: string; at?: number }
// Un rôle de yah, actif ou archivé ; group null : transverse. manages : un rôle qui a des rôles actifs
// sous lui, ou qui n'a pas de manager (yah le calcule).
export type ActorRow = { name: string; group: string | null; manager: string | null; status: 'active' | 'archived'; manages: boolean }
export type ProjectRow = { name: string; status: 'active' | 'archived'; folder: string | null }
// Une relève : le repère de yah (since), la dernière relève complète (fullAt), et ce qu'elle tient, par clé.
export type Feed<T> = { since: number; fullAt: number; items: Record<string, T> }
export type Releve = { source: string; texts: Feed<Text>; actors: Feed<ActorRow>; projects: Feed<ProjectRow> }

export const TRANSVERSE = '_'
export const GROUP = /^[a-z0-9][a-z0-9_-]{0,62}$/

export function yahDir() {
  return `${S.base}/yah`
}

export function relevePath() {
  return `${yahDir()}/releve.json`
}

function adoptedPath() {
  return `${yahDir()}/adopted.json`
}

export function textId(kind: TextKind, owner: string) {
  return `${kind}/${key(owner)}`
}

// L'adresse d'un texte, telle qu'une session la lit en tête de ce qu'elle reçoit : pas un fichier.
export function addressOf(group: string, kind: 'role' | 'chantier', name = '') {
  return `yah://${group}/${kind === 'role' ? `roles/${name}` : kind}`
}

// Qui a écrit une version : « version 3 de yah, écrite sur server-1 par « api lead » ».
export function originOf(text: Text) {
  const where = text.machine && MACHINE.test(text.machine) ? text.machine : undefined
  const who = text.role && SHORT.test(text.role) ? text.role : undefined
  return `version ${text.version} de yah${where ? `, écrite sur ${where}${who ? ` par « ${who} »` : ''}` : ''}`
}

let cache = { mtimeMs: -1, releve: null as Releve | null }

// Le cache tel que la session du bail l'a écrit en dernier ; null avant la première relève complète
// (ou sans client).
export async function readReleve($: any): Promise<Releve | null> {
  if (!S.base) return null
  const stat = await $.fs.stat(relevePath()).catch(() => undefined)
  if (stat?.kind !== 'file') return null
  if (stat.mtimeMs !== cache.mtimeMs) {
    const raw = await readJson($, relevePath())
    const isReady = (feed: any) => feed && typeof feed.items === 'object' && feed.items
    cache = { mtimeMs: stat.mtimeMs, releve: raw && isReady(raw.texts) && isReady(raw.actors) && isReady(raw.projects) ? raw : null }
  }
  return cache.releve
}

// Change quand le cache ou la liste des groupes adoptés change : pour qui garde ce qu'il en a tiré.
export async function textsStamp($: any): Promise<string> {
  if (!S.base) return ''
  const one = async (path: string) => (await $.fs.stat(path).catch(() => undefined))?.mtimeMs ?? 0
  return `${await one(relevePath())}|${await one(adoptedPath())}`
}

// Les groupes adoptés par cette machine.
export async function adoptedGroups($: any): Promise<string[]> {
  if (!S.base) return []
  const raw = await readJson($, adoptedPath())
  if (Array.isArray(raw?.groups)) return raw.groups.filter((one: unknown) => typeof one === 'string' && GROUP.test(one))
  const seeded = await formerGroups($)
  await writeAtomic($, adoptedPath(), JSON.stringify({ groups: seeded }))
  return seeded
}

export async function setAdopted($: any, group: string, isAdopted: boolean) {
  const groups = new Set(await adoptedGroups($))
  if (isAdopted) groups.add(group)
  else groups.delete(group)
  await writeAtomic($, adoptedPath(), JSON.stringify({ groups: [...groups].sort() }))
}

// Les groupes qu'avait ici ~/.claude/groups (<g>.md ou <g>/), d'avant yah : la liste de départ.
async function formerGroups($: any): Promise<string[]> {
  const dir = `${S.home}/.claude/groups`
  if (!(await $.fs.exists(dir))) return []
  const names = new Set<string>()
  for (const one of await $.fs.list(dir)) {
    const kind = await kindOf($, dir, one)
    const name = kind === 'file' && one.name.endsWith('.md') ? one.name.slice(0, -3) : kind === 'dir' ? one.name : ''
    if (GROUP.test(name)) names.add(name)
  }
  return [...names].sort()
}

// Un texte du cache : la fiche d'un rôle, le brief ou l'en cours d'un groupe ; undefined s'il n'y est pas.
export async function textOf($: any, kind: TextKind, owner: string): Promise<Text | undefined> {
  return (await readReleve($))?.texts.items[textId(kind, owner)]
}

// Les rôles du cache, actifs et archivés, de tous les groupes.
export async function actorRows($: any): Promise<ActorRow[]> {
  return Object.values((await readReleve($))?.actors.items ?? {})
}

// Un groupe du cache, actif ou archivé ; undefined s'il n'y est pas.
export async function projectRow($: any, group: string): Promise<ProjectRow | undefined> {
  return (await readReleve($))?.projects.items[group]
}

// Les groupes que cette machine lit : adoptés, et actifs dans yah.
export async function shownGroups($: any): Promise<string[]> {
  const releve = await readReleve($)
  if (!releve) return []
  return (await adoptedGroups($)).filter(group => releve.projects.items[group]?.status === 'active')
}
