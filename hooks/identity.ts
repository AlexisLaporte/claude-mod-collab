import { isTransverse, readFiche } from './cards'
import { claimPath, entryPath, isAlive, readEntry, writeEntry } from './registry'
import { G, S } from './state'
import { showStatus } from './status'
import { CHUNK, argAfter, lastTitle, launchArgs, readJson, writeAtomic } from './util'

// ---------- Identité : nom, rôle et groupe de la session ----------

// Au démarrage : ce que le registre sait de cet identifiant ; sinon le rôle de
// l'ancien mod « roles » ; sinon celui de la session reprise (fork). Le nom de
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

// Une branche garde le rôle de sa conversation d'origine, même si celle-ci tourne encore :
// Claude Code bifurque une conversation pour que la personne la reprenne ailleurs, et c'est
// la branche qu'elle utilise. L'origine encore ouverte, la ligne sous l'invite le signale.
// Claude Code écrit la branche juste après le changement d'identifiant : tant qu'elle
// n'a pas de message, S.forkLeft garde la question ouverte et le battement la repose.
async function inheritFromFork($: any, left?: string) {
  const forked = await forkParent($, S.transcript)
  S.forkLeft = forked === null ? left ?? '' : undefined
  const origin = forked ? await readEntry($, forked) : undefined
  if (!origin) return
  // Le titre d'une branche est celui que Claude Code tire de son premier message,
  // suivi de « (Branch) » : elle reprend le nom de son origine, jusque dans son titre.
  if (origin.name && (!S.name || S.name.endsWith('(Branch)'))) {
    S.name = origin.name
    S.pendingName = origin.name
    S.renameAt = undefined
  }
  if (!origin.role) return
  S.role = origin.role
}

export async function retryForkRole($: any) {
  if (S.forkLeft === undefined) return
  if (S.role) { S.forkLeft = undefined; return }
  await inheritFromFork($, S.forkLeft || undefined)
  if (!S.role) return
  S.fiche = await readFiche($, S.role)
  S.group = groupOf()
  $.ui.invalidate('prompt.context')
}

// left : l'identifiant que ce processus vient de quitter (adoptSession).
export async function loadIdentity($: any, isAdopted = false, left?: string) {
  const mine = await readEntry($, S.sid)
  // Les arguments de lancement (-n, -r) valent pour la session lancée, pas pour celle reprise ensuite par /resume.
  const args = isAdopted ? [] : await launchArgs($)
  S.name = (await lastTitle($, S.transcript, 16 * CHUNK)) ?? argAfter(args, ['-n', '--name']) ?? mine?.name
  S.role = mine?.role ?? (await readJson($, `${S.home}/.local/state/fiche-role/sessions/${S.sid}.json`))?.role
  if (S.role) return
  // --resume prend un identifiant ou le chemin du transcript (claude --fork-session, service d'arrière-plan).
  const resumed = argAfter(args, ['-r', '--resume'])?.replace(/^.*\//, '').replace(/\.jsonl$/, '')
  if (resumed && resumed !== S.sid) {
    const parent = await readEntry($, resumed)
    S.role = parent?.role
    if (parent && (!S.name || S.name.endsWith('(Branch)'))) S.name = parent.name
  }
  if (!S.role) await inheritFromFork($, left)
}

// Le groupe d'une session : celui de son rôle (le fichier de groupe qui le nomme),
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

export async function setName($: any, name: string) {
  const clean = name.trim()
  if (!clean || clean === S.name) return
  S.pendingName = clean
  S.renameAt = undefined
  S.name = clean
  await writeEntry($)
}

// /resume dans une session ouverte change son identifiant sans relancer
// session.start : on reprend le nom, le rôle et le groupe de la conversation
// reprise, au lieu de lui imposer ceux de la session qu'on quitte (qui
// écraseraient son inscription au prochain battement).
export async function adoptSession($: any, sid: string) {
  const left = S.sid
  S.sid = sid
  S.transcript = (await $.session.info()).transcriptPath ?? ''
  S.pendingName = undefined
  S.renameAt = undefined
  S.creating = undefined
  await loadIdentity($, true, left)
  // La conversation quittée n'est plus tenue par ce processus : elle ne compte plus comme ouverte.
  const old = await readEntry($, left)
  if (old && !old.closedAt) await writeAtomic($, entryPath(left), JSON.stringify({ ...old, closedAt: await $.clock.now() }))
  S.fiche = await readFiche($, S.role)
  S.group = groupOf()
  $.ui.invalidate('prompt.context')
}
