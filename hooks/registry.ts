import { S, T } from './state'
import type { Entry, Place } from './state'
import { key, readJson, since, writeAtomic } from './util'

// ---------- Registre ----------

const STALE_MS = 30000
// Une session fermée (ou perdue) depuis plus longtemps sort du registre vers l'archive :
// chaque battement de chaque session parcourt le registre.
const ARCHIVE_MS = 2 * 24 * 60 * 60 * 1000

export function entryPath(sid: string) {
  return `${S.base}/sessions/${sid}.json`
}

function archivePath(sid: string) {
  return `${S.base}/sessions-archive/${sid}.json`
}

// L'inscription d'une session, encore au registre ou déjà archivée (une vieille session reprise).
export async function readEntry($: any, sid: string): Promise<Entry | undefined> {
  return (await readJson($, entryPath(sid))) ?? (await readJson($, archivePath(sid)))
}

export function claimPath(term: Place) {
  return `${S.base}/windows/${encodeURIComponent(term.window)}.json`
}

// Un « claude -p » (recall, scripts) ne s'inscrit pas : ce n'est pas une session qu'on rouvre.
// Chaque écriture fait relire l'inscription par toutes les autres sessions : sans
// changement, elle n'est réécrite que tous les REFRESH_MS, assez pour rester « ouverte ».
const REFRESH_MS = 10000
let lastWritten = { text: '', at: 0 }

// Rien avant la fin du démarrage (isStarted) : rechargé à chaud, le mod repart d'un état vide,
// et une inscription écrite avant la relecture de l'identité effacerait le rôle.
export async function writeEntry($: any, closedAt?: number) {
  if (!S.sid || S.isOneShot || !S.isStarted) return
  const now = await $.clock.now()
  const entry: Omit<Entry, 'at'> = {
    sid: S.sid, name: S.name, role: S.role, rolesDir: S.rolesDir || undefined, group: S.group, cwd: S.cwd,
    profile: S.profile, transcript: S.transcript, term: S.term, busy: S.busy, closedAt,
    ...waitingOf(),
    isBackground: S.isBackground || undefined,
    pid: S.pid,
    typedAt: T.personTurnAt || undefined,
  }
  const text = JSON.stringify(entry)
  if (text === lastWritten.text && now - lastWritten.at < REFRESH_MS) return
  await writeAtomic($, entryPath(S.sid), JSON.stringify({ ...entry, at: now }))
  lastWritten = { text, at: now }
}

// Ce qu'on a lu de chaque fichier du registre, à sa date de modification : un
// battement ne relit que les inscriptions qui ont changé depuis le précédent.
const registry = new Map<string, { mtimeMs: number; entry?: Entry; hasTranscript: boolean }>()

// Toutes les sessions inscrites, sauf celles qui n'ont jamais reçu de message
// (pas de transcript : rien à reprendre). Au passage, archive celles fermées
// depuis plus de ARCHIVE_MS.
export async function entries($: any): Promise<Entry[]> {
  const dir = `${S.base}/sessions`
  if (!(await $.fs.exists(dir))) return []
  const now = await $.clock.now()
  const all: Entry[] = []
  const seen = new Set<string>()
  for (const one of await $.fs.list(dir)) {
    if (one.kind !== 'file' || !one.name.endsWith('.json')) continue
    seen.add(one.name)
    let known = registry.get(one.name)
    if (!known || known.mtimeMs !== one.mtimeMs) {
      const entry: Entry | undefined = await readJson($, `${dir}/${one.name}`)
      const hasTranscript = !!entry?.transcript && (await $.fs.exists(entry.transcript))
      known = { mtimeMs: one.mtimeMs, entry, hasTranscript }
      registry.set(one.name, known)
    }
    const { entry } = known
    if (!entry?.sid) continue
    if (entry.sid !== S.sid && !isAlive(entry, now) && now - (entry.closedAt ?? entry.at) > ARCHIVE_MS) {
      // Une autre session peut l'archiver au même moment : son déplacement suffit.
      await $.fs.rename(`${dir}/${one.name}`, archivePath(entry.sid)).catch(() => undefined)
      registry.delete(one.name)
      continue
    }
    if (!known.hasTranscript && entry.sid !== S.sid) continue
    all.push(entry)
  }
  for (const name of registry.keys()) if (!seen.has(name)) registry.delete(name)
  return all
}

// ---------- L'autre machine ----------
// Ses sessions viennent de yah (yah.ts) quand le client est configuré ; sinon de bin/relay,
// lancé sur une machine, qui recopie l'inscription des sessions de l'autre dans
// machines/<machine>/sessions/ et porte les lettres déposées pour elle dans
// outbox/<machine>/<sid>/. Sans l'un ni l'autre, ces dossiers n'existent pas : rien ne change.

export const MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
export const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Sans nom de machine lisible, le mod tourne quand même, sans courrier entre machines
// (S.machine vide), et le dit dans le journal d'erreurs.
export async function machineName($: any): Promise<string> {
  const name = String(await $.fs.read('/etc/hostname').catch(() => '')).trim()
  if (MACHINE.test(name)) return name
  const line = JSON.stringify({ t: await $.clock.now(), sid: S.sid, error: `nom de machine illisible dans /etc/hostname (${JSON.stringify(name)}) : courrier entre machines coupé` })
  await $.process.run(['sh', '-c', 'printf "%s\\n" "$1" >> "$2"', 'sh', line, `${S.base}/errors.log`])
  return ''
}

// Les sessions des autres machines, chacune marquée de la sienne. Ce qu'une autre
// machine a écrit n'est cru que dans sa forme, et ne peut pas attirer à elle le
// courrier d'ici : une entrée est écartée si elle a une forme inattendue, une date
// à venir (au-delà de l'écart d'horloge), ou un identifiant qui commence comme celui
// d'une session d'ici (registre et archive), dont elle capterait l'adresse abrégée.
export const SHORT = /^[\p{L}\p{N} _.@-]{1,80}$/u
const CLOCK_SKEW_MS = 2 * 60_000

// Ce que bin/relay a recopié des autres machines.
export async function remoteEntries($: any): Promise<Entry[]> {
  const dir = `${S.base}/machines`
  if (!S.machine || !(await $.fs.exists(dir))) return []
  const found: { machine: string; entry: any }[] = []
  for (const machine of await $.fs.list(dir)) {
    if (machine.kind !== 'dir' || !MACHINE.test(machine.name) || machine.name === S.machine) continue
    const sessions = `${dir}/${machine.name}/sessions`
    if (!(await $.fs.exists(sessions))) continue
    for (const one of await $.fs.list(sessions)) {
      if (one.kind !== 'file' || !one.name.endsWith('.json')) continue
      found.push({ machine: machine.name, entry: await readJson($, `${sessions}/${one.name}`) })
    }
  }
  return saneRemote($, found)
}

// Les inscriptions d'autres machines qui ont la forme attendue, marquées de leur machine.
export async function saneRemote($: any, found: { machine: string; entry: any }[]): Promise<Entry[]> {
  if (!S.machine || !found.length) return []
  const now = await $.clock.now()
  const here = new Set([S.sid.slice(0, 8)])
  for (const local of [`${S.base}/sessions`, `${S.base}/sessions-archive`]) {
    if (!(await $.fs.exists(local))) continue
    for (const one of await $.fs.list(local)) if (one.name.endsWith('.json')) here.add(one.name.slice(0, 8))
  }
  const isDate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value <= now + CLOCK_SKEW_MS
  const isText = (value: unknown) => value === undefined || (typeof value === 'string' && SHORT.test(value))
  const all: Entry[] = []
  for (const { machine, entry } of found) {
    if (!MACHINE.test(machine) || machine === S.machine) continue
    if (!entry || typeof entry.sid !== 'string' || !SID.test(entry.sid) || here.has(entry.sid.slice(0, 8))) continue
    if (!isDate(entry.at) || (entry.typedAt !== undefined && !isDate(entry.typedAt))) continue
    if (!isText(entry.role) || !isText(entry.name) || (entry.closedAt !== undefined && !isDate(entry.closedAt))) continue
    all.push({ ...entry, machine })
  }
  return all
}

export function inboxDir(sid: string) {
  return `${S.base}/inbox/${sid}`
}

export function outboxDir(machine: string, sid: string) {
  return `${S.base}/outbox/${machine}/${sid}`
}

// T'attend : une question ou une autorisation posée en plein tour (« question »),
// ou un tour fini auquel personne n'a encore répondu (« réponse »).
function waitingOf(): Pick<Entry, 'waiting' | 'waitingSince'> {
  if (S.askingSince) return { waiting: 'question', waitingSince: S.askingSince }
  if (S.doneAt && !S.busy) return { waiting: 'reply', waitingSince: S.doneAt }
  return {}
}

// Une demande d'autorisation tranchée en quelques secondes (classifieur du mode
// auto) n'attendait personne : on ne compte qu'au-delà de ASK_MS.
const ASK_MS = 8000

export function isWaiting(entry: Entry, now: number) {
  if (!entry.waiting || !entry.waitingSince) return false
  return entry.waiting === 'reply' || now - entry.waitingSince > ASK_MS
}

export async function waitingList($: any): Promise<Entry[]> {
  const now = await $.clock.now()
  return (await entries($))
    .filter(one => isAlive(one, now) && isWaiting(one, now))
    .sort((a, b) => (a.waiting === b.waiting ? 0 : a.waiting === 'question' ? -1 : 1) || a.waitingSince! - b.waitingSince!)
}

export function isAlive(entry: Entry, now: number) {
  return !entry.closedAt && now - entry.at < STALE_MS
}

export function who(entry: Entry) {
  return entry.name ?? entry.role ?? entry.sid.slice(0, 8)
}

export function stateOf(entry: Entry, now: number) {
  if (isAlive(entry, now) && isWaiting(entry, now)) {
    return `⏳ ${entry.waiting === 'question' ? 'te pose une question' : 't\'attend'} ${since(entry.waitingSince!, now)}`
  }
  if (isAlive(entry, now)) return entry.busy ? '● au travail' : '● ouverte'
  const when = new Date(entry.closedAt ?? entry.at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  return entry.closedAt ? `○ fermée ${when}` : `○ perdue ${when}`
}

// Une autre session vivante qui tient ce rôle, dans le même dossier de fiches.
// Le registre tel qu'il était il y a moins de TWIN_CACHE_MS : la ligne sous l'invite
// cherche un doublon de rôle à chaque battement, sans relire tout le registre.
const TWIN_CACHE_MS = 15000
let cached = { at: 0, list: [] as Entry[] }

export async function twinOf($: any, role: string, isFresh = false): Promise<Entry | undefined> {
  const now = await $.clock.now()
  if (isFresh || now - cached.at > TWIN_CACHE_MS) cached = { at: now, list: await entries($) }
  return cached.list.find(one => one.sid !== S.sid && isAlive(one, now) && one.role && key(one.role) === key(role) &&
    (!one.rolesDir || !S.rolesDir || one.rolesDir === S.rolesDir))
}
