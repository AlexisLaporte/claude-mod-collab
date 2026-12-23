import { isTransverse, readFiche } from './cards'
import { claimPath, entryPath, isAlive, readEntry, writeEntry } from './registry'
import { G, S } from './state'
import { showStatus } from './status'
import { CHUNK, argAfter, key, lastTitle, launchArgs, readJson, writeAtomic } from './util'
import { askContext } from './context'

// ---------- Identité : nom, rôle et groupe de la session ----------

// Au démarrage : ce que le registre sait de cet identifiant ; sinon le rôle de la
// session reprise (fork, branche). Le nom de
// la session ne donne jamais le rôle : le lien est l'identifiant de session au registre.
// La conversation dont celle-ci est une branche : Claude Code en crée une en
// reprenant une conversation sous un autre compte (claude-helper profile switch), ou par /branch.
// null : la conversation n'a pas encore écrit de message, on ne sait pas encore.
async function forkParent($: any, path: string): Promise<string | undefined | null> {
  if (!path || !(await $.fs.exists(path))) return null
  const head: string = await $.fs.read(path, { offset: 0, length: Math.min(CHUNK, (await $.fs.stat(path)).size) })
  const origin = head.match(/"forkedFrom":\{"sessionId":"([0-9a-f-]{36})"/)?.[1] ?? derivedFrom(head)
  return origin ?? (head.includes('"parentUuid"') ? undefined : null)
}

// Une branche ouverte par le service d'arrière-plan (processus de réserve, « claude bg-spare »)
// n'écrit pas forkedFrom, seulement sa lignée : la dernière conversation de la liste est la mère,
// si elle en est une branche. Une session lancée par une autre (« subprocess ») n'hérite de rien.
function derivedFrom(head: string): string | undefined {
  const line = head.split('\n').find(one => one.includes('"type":"derived-from"'))
  if (!line) return undefined
  const last: { id: string; via: string } | undefined = (JSON.parse(line).sessions ?? []).at(-1)
  return last && (last.via === 'fork' || last.via === 'branch') ? last.id : undefined
}

// L'identité d'une conversation telle qu'on la lit (registre, transcript, lancement),
// posée ensuite sur S d'un coup par applyIdentity.
type Identity = { name?: string; role?: string; forkLeft?: string; pendingName?: string }

// Sans await : une inscription écrite entre deux champs (un outil, un tour) mêlerait deux identités.
function applyIdentity(id: Identity) {
  S.name = id.name
  S.role = id.role
  S.forkLeft = id.forkLeft
  if (id.pendingName === undefined) return
  S.pendingName = id.pendingName
  S.renameAt = undefined
}

// Une branche garde le rôle de sa conversation d'origine, même si celle-ci tourne encore :
// Claude Code bifurque une conversation pour que la personne la reprenne ailleurs, et c'est
// la branche qu'elle utilise. L'origine encore ouverte, la ligne sous l'invite le signale.
// Claude Code écrit la branche juste après le changement d'identifiant : tant qu'elle
// n'a pas de message, forkLeft garde la question ouverte et le battement la repose.
async function inheritFromFork($: any, id: Identity, transcript: string, left?: string) {
  const forked = await forkParent($, transcript)
  id.forkLeft = forked === null ? left ?? '' : undefined
  const origin = forked ? await readEntry($, forked) : undefined
  if (!origin) return
  // Le titre d'une branche est celui que Claude Code tire de son premier message,
  // suivi de « (Branch) » : elle reprend le nom de son origine, jusque dans son titre.
  if (origin.name && (!id.name || id.name.endsWith('(Branch)'))) {
    id.name = origin.name
    id.pendingName = origin.name
  }
  if (!origin.role) return
  id.role = origin.role
}

export async function retryForkRole($: any) {
  if (S.forkLeft === undefined) return
  if (S.role) { S.forkLeft = undefined; return }
  const id: Identity = { name: S.name, role: S.role }
  await inheritFromFork($, id, S.transcript, S.forkLeft || undefined)
  applyIdentity(id)
  if (!S.role) return
  S.fiche = await readFiche($, S.role)
  S.group = groupOf()
  await askContext($)
}

// Ce que le registre et la conversation disent de l'identifiant sid, sans rien poser sur S.
// left : l'identifiant que ce processus vient de quitter (adoptSession).
async function readIdentity($: any, sid: string, transcript: string, isAdopted: boolean, left?: string): Promise<Identity> {
  const mine = await readEntry($, sid)
  // Les arguments de lancement (-n, -r) valent pour la session lancée, pas pour celle reprise ensuite par /resume.
  const args = isAdopted ? [] : await launchArgs($)
  const id: Identity = { name: (await lastTitle($, transcript, 16 * CHUNK)) ?? argAfter(args, ['-n', '--name']) ?? mine?.name, role: mine?.role }
  if (id.role) return id
  // --resume prend un identifiant ou le chemin du transcript (claude --fork-session, service d'arrière-plan).
  const resumed = argAfter(args, ['-r', '--resume'])?.replace(/^.*\//, '').replace(/\.jsonl$/, '')
  if (resumed && resumed !== sid) {
    const parent = await readEntry($, resumed)
    id.role = parent?.role
    if (parent && (!id.name || id.name.endsWith('(Branch)'))) id.name = parent.name
  }
  if (!id.role) await inheritFromFork($, id, transcript, left)
  return id
}

// Au démarrage (et à chaque rechargement du mod) : l'identifiant n'est posé qu'avec
// l'identité lue, pour que rien ne s'inscrive sous lui avec un rôle vide.
export async function loadIdentity($: any, sid: string, transcript: string) {
  const id = await readIdentity($, sid, transcript, false)
  S.sid = sid
  S.transcript = transcript
  applyIdentity(id)
}

// Le groupe d'une session : celui de son rôle (où yah tient sa fiche),
// sinon celui de son dossier ; aucun pour un rôle transverse. Sa fenêtre n'en décide pas.
export function groupOf(): string | undefined {
  if (isTransverse()) return undefined
  return (S.fiche?.group || undefined) ?? S.dirGroup
}

// La fenêtre retient le groupe de sa première session : un réveil du groupe y ouvre son onglet.
export async function syncGroup($: any) {
  S.group = groupOf()
  if (!S.group || !S.term || S.isOneShot) return
  if (!(await readJson($, claimPath(S.term)))) await writeAtomic($, claimPath(S.term), JSON.stringify({ group: S.group }))
}

// /resume dans une session ouverte change son identifiant sans relancer
// session.start : on reprend le nom, le rôle et le groupe de la conversation
// reprise, au lieu de lui imposer ceux de la session qu'on quitte (qui
// écraseraient son inscription au prochain battement).
export async function adoptSession($: any, sid: string) {
  const left = S.sid
  const transcript = (await $.session.info()).transcriptPath ?? ''
  const id = await readIdentity($, sid, transcript, true, left)
  const fiche = await readFiche($, id.role)
  // Le nouvel identifiant et son identité d'un coup, sans await : jusque-là, ce qui s'inscrit
  // le fait sous l'ancien identifiant avec l'ancienne identité.
  S.sid = sid
  S.transcript = transcript
  S.pendingName = undefined
  S.renameAt = undefined
  S.creating = undefined
  applyIdentity(id)
  S.fiche = fiche
  S.group = groupOf()
  // La conversation quittée n'est plus tenue par ce processus : elle ne compte plus comme ouverte. Seulement
  // si son inscription était la sienne : une session d'arrière-plan préparée sur la conversation d'une autre
  // la quitte aussi, et ne doit pas la fermer.
  const old = await readEntry($, left)
  if (old && !old.closedAt && old.pid === S.pid) await writeAtomic($, entryPath(left), JSON.stringify({ ...old, closedAt: await $.clock.now() }))
  S.heldBy = undefined
  await askContext($)
}

// ---------- Le nom de la session : celui de son rôle ----------
// Claude Code tient le nom de la session et sa source dans sessions/<pid>.json : « user » (donné
// par la personne, /rename), « auto » (tiré de la conversation) ou « derived » (tiré de la machine).
// Le téléphone et la liste des sessions de claude.ai le montrent.
async function engineName($: any): Promise<{ name: unknown; source: unknown } | undefined> {
  if (!S.pid || !S.configDir) return undefined
  const entry = await readJson($, `${S.configDir}/sessions/${S.pid}.json`)
  return entry && typeof entry === 'object' ? { name: entry.name, source: entry.nameSource } : undefined
}

// Une session qui tient un rôle porte le nom du rôle, tel que l'annuaire l'écrit, à la place d'un
// nom tiré de la conversation ou de la machine ; un nom donné par la personne reste, et une source
// absente ou inconnue ne change rien. Le renommage part session libre (pendingName, tick.ts), et
// chaque session attend un délai tiré au hasard : rechargé, le mod renommerait sinon toutes les
// sessions de la machine au même battement.
const ROLE_NAME_SPREAD_MS = 150000
let roleNameFrom: number | undefined
export async function nameAfterRole($: any, now: number) {
  const wanted = S.fiche?.name
  if (!wanted || S.pendingName || S.isOneShot) return
  roleNameFrom ??= now + Math.floor(Math.random() * ROLE_NAME_SPREAD_MS)
  if (now < roleNameFrom) return
  const engine = await engineName($)
  if (!engine || (engine.source !== 'auto' && engine.source !== 'derived') || engine.name === wanted) return
  S.pendingName = wanted
  S.renameAt = undefined
}

// Le rôle a été renommé dans yah : une session qui portait un de ses anciens noms prend l'actuel, même fermée
// pendant ce temps. Un nom libre, donné par la personne, reste.
export function nameAfterRename() {
  const fiche = S.fiche
  if (!fiche || S.pendingName || S.isOneShot || key(S.name ?? '') === key(fiche.name)) return
  if (fiche.formerNames.some(one => key(one) === key(S.name ?? ''))) S.pendingName = fiche.name
}

// La session change de rôle : un nom qui était celui de l'ancien rôle, même donné par la personne,
// devient celui du nouveau.
export function nameAfterRoleChange(before: string | undefined) {
  const after = S.fiche?.name
  if (!before || !after || key(before) === key(after) || key(S.name ?? '') !== key(before)) return
  S.pendingName = after
  S.renameAt = undefined
}
