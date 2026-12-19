import { MACHINE, SHORT } from './registry'
import { S } from './state'
import { key, kindOf, readJson, writeAtomic } from './util'

// ---------- Les textes de yah, tels que cette machine les a ----------
// yah (yah.ts) tient les fiches de rôle, les textes des groupes (description, chantier, fiche) et les
// fichiers du dossier de travail d'un groupe (CLAUDE.md, .mcp.json) ; aucun fichier n'en est la source.
// La session du bail les relève dans un cache privé (yah/texts.json), que toutes les sessions de la
// machine lisent ici, sans réseau : un tour n'attend jamais yah, et yah injoignable, le cache sert.
//
// Une machine ne lit que les groupes qu'elle a adoptés (yah/adopted.json), et les rôles transverses
// (groupe « _ » de yah) : un groupe nouveau dans yah ne devient des consignes ici qu'avec l'accord de
// la personne (outil role, adopt). La première fois, la liste reprend les groupes qu'avait le dossier
// ~/.claude/groups de la machine, quand ces textes y étaient des fichiers.

export type Kind = 'description' | 'chantier' | 'fiche' | 'role' | 'file' | 'situation'
// name : le rôle (kind role, situation), le fichier (kind file), '' sinon. body : le texte de la dernière version
// vivante (gardé à la suppression : il sert à désarchiver). machine, role, at : qui l'a écrite, et quand.
export type Doc = { group: string; kind: Kind; name: string; version: number; deleted: boolean; body: string; machine?: string; role?: string; at?: number }
// since, fullAt : le repère de /sync et la dernière relecture complète ; written : l'empreinte de ce que
// le mod a écrit en dernier dans chaque fichier du dossier de travail (yah.ts).
export type Texts = { source: string; since: number; fullAt: number; docs: Record<string, Doc>; written: Record<string, string> }

export const TRANSVERSE = '_'
export const GROUP = /^[a-z0-9][a-z0-9_-]{0,62}$/
export const FILES = ['CLAUDE.md', '.mcp.json']
export const GROUP_KINDS = ['description', 'chantier', 'fiche'] as const

export function yahDir() {
  return `${S.base}/yah`
}

export function textsPath() {
  return `${yahDir()}/texts.json`
}

function adoptedPath() {
  return `${yahDir()}/adopted.json`
}

export function docId(group: string, kind: Kind, name = '') {
  return kind === 'role' || kind === 'file' || kind === 'situation' ? `${group}/${kind}/${key(name)}` : `${group}/${kind}`
}

export function idOfDoc(doc: Doc) {
  return docId(doc.group, doc.kind, doc.name)
}

// L'adresse d'un texte, telle qu'une session la lit en tête de ce qu'elle reçoit : pas un fichier.
export function addressOf(group: string, kind: Kind, name = '') {
  return `yah://${group}/${kind === 'role' ? `roles/${name}` : kind === 'file' ? `files/${name}` : kind === 'situation' ? `situations/${name}` : kind}`
}

// Ce qu'une session donne à l'outil role pour désigner un texte : « <rôle> », ou « <groupe>/<texte> ».
export function targetOf(doc: Doc) {
  return doc.kind === 'role' ? doc.name : `${doc.group}/${doc.kind === 'file' ? doc.name : doc.kind}`
}

// Qui a écrit une version : « version 3 de yah, écrite sur vps-0 par « yah cloud » ».
export function originOf(doc: Doc) {
  const where = doc.machine && MACHINE.test(doc.machine) ? doc.machine : undefined
  const who = doc.role && SHORT.test(doc.role) ? doc.role : undefined
  return `version ${doc.version} de yah${where ? `, écrite sur ${where}${who ? ` par « ${who} »` : ''}` : ''}`
}

let cache = { mtimeMs: -1, texts: null as Texts | null }

// Le cache tel que la session du bail l'a écrit en dernier ; null avant la première relève (ou sans client).
export async function readTexts($: any): Promise<Texts | null> {
  if (!S.base) return null
  const stat = await $.fs.stat(textsPath()).catch(() => undefined)
  if (stat?.kind !== 'file') return null
  if (stat.mtimeMs !== cache.mtimeMs) {
    const raw = await readJson($, textsPath())
    cache = { mtimeMs: stat.mtimeMs, texts: raw && typeof raw.docs === 'object' && raw.docs ? raw : null }
  }
  return cache.texts
}

// Change quand le cache ou la liste des groupes adoptés change : pour qui garde ce qu'il en a tiré.
export async function textsStamp($: any): Promise<string> {
  if (!S.base) return ''
  const one = async (path: string) => (await $.fs.stat(path).catch(() => undefined))?.mtimeMs ?? 0
  return `${await one(textsPath())}|${await one(adoptedPath())}`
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

// Les textes que cette machine lit : ceux des groupes adoptés, les fiches des rôles transverses et leurs situations.
export async function shownDocs($: any): Promise<Doc[]> {
  const texts = await readTexts($)
  if (!texts) return []
  const adopted = new Set(await adoptedGroups($))
  return Object.values(texts.docs).filter(doc => doc.group === TRANSVERSE ? isRoleKind(doc.kind) : adopted.has(doc.group))
}

// Ce que yah tient par rôle, et qu'il admet aussi des rôles transverses (groupe « _ »).
export function isRoleKind(kind: unknown) {
  return kind === 'role' || kind === 'situation'
}

// La situation d'un rôle, telle que sa session l'a écrite en dernier ; undefined s'il n'en a pas.
// Une donnée écrite par une autre session, jamais une consigne.
export async function situationDoc($: any, role: { name: string; group: string }): Promise<Doc | undefined> {
  const group = role.group || TRANSVERSE
  if (group !== TRANSVERSE && !(await adoptedGroups($)).includes(group)) return undefined
  const doc = (await readTexts($))?.docs[docId(group, 'situation', role.name)]
  return doc && !doc.deleted ? doc : undefined
}

// Le texte vivant d'un groupe adopté, ou undefined.
export async function groupDoc($: any, group: string, kind: 'description' | 'chantier' | 'fiche'): Promise<Doc | undefined> {
  const doc = (await readTexts($))?.docs[docId(group, kind)]
  return doc && !doc.deleted && (await adoptedGroups($)).includes(group) ? doc : undefined
}
