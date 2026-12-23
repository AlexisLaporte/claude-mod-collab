import { PLUGIN, S, T } from './state'
import type { Entry, Place } from './state'
import { renamer } from './store'
import { key, readJson, since, writeAtomic } from './util'
import { loadedMod } from './version'

// ---------- Registre ----------

const STALE_MS = 30000
// Une session fermée (ou perdue) depuis plus longtemps sort du registre vers l'archive (chaque battement de
// chaque session parcourt le registre), sauf la dernière session de chaque rôle : le réveil la rouvre, quel que
// soit son âge.
const ARCHIVE_MS = 2 * 24 * 60 * 60 * 1000

export function entryPath(sid: string) {
  return `${S.base}/sessions/${sid}.json`
}

function archiveDir() {
  return `${S.base}/sessions-archive`
}

function archivePath(sid: string) {
  return `${archiveDir()}/${sid}.json`
}

// L'inscription d'une session, encore au registre ou déjà archivée (une vieille session reprise).
export async function readEntry($: any, sid: string): Promise<Entry | undefined> {
  const entry: Entry | undefined = (await readJson($, entryPath(sid))) ?? (await readJson($, archivePath(sid)))
  return entry && underCurrentRole(entry, await renamer($))
}

// Une inscription, sous le nom actuel de son rôle : le fichier d'une session fermée garde celui qu'elle avait.
function underCurrentRole(entry: Entry, current: Awaited<ReturnType<typeof renamer>>): Entry {
  const role = current(entry.role)
  return role === entry.role ? entry : { ...entry, role }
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
// Le dernier passage de busy : relu de l'inscription au premier écrit après un rechargement du mod.
let busyMark: { busy: boolean; at: number } | undefined

// Le début du repos de la session, ou undefined pendant un tour (ou avant sa première inscription).
export function idleSince(): number | undefined {
  return busyMark && !busyMark.busy ? busyMark.at : undefined
}

// Le dernier tour lancé par ce processus, pour la conversation sid.
let turn: { sid: string; at: number } | undefined

export function noteTurnStart(at: number) {
  turn = { sid: S.sid, at }
}

// Ce que l'inscription de la conversation disait avant ce processus (ou ce rechargement du mod).
let before: { sid: string; profile?: string; turnAt?: number } | undefined

type LastTurn = { profile: string; turnAt?: number }

// Le profil du dernier tour, et son heure : tant que ce processus n'a lancé aucun tour dans cette conversation,
// ce que l'inscription en disait. Rouverte sous un autre compte et arrêtée à une question de Claude Code, une
// session ne perd pas le sien : le réveil suivant le retrouve.
async function lastTurn($: any, sid: string): Promise<LastTurn> {
  if (turn?.sid === sid) return { profile: S.profile, turnAt: turn.at }
  if (before?.sid !== sid) {
    const known = await readEntry($, sid)
    before = { sid, profile: known?.profile, turnAt: known?.turnAt }
  }
  return { profile: before.profile || S.profile, turnAt: before.turnAt }
}

// Le registre lu pendant le battement en cours : ses étapes le partagent ; une lecture fraîche (prise de rôle)
// le relit et renouvelle la photo.
let snapshot: { beat: number; listed: Listed[] } | undefined

export function forgetRegistrySnapshot() {
  snapshot = undefined
}

// La fermeture que ce processus vient de noter : ses battements ne la réécrivent plus. Après CLOSING_MS, un
// battement dit que la session vit encore (la même conversation reprise ici, un terminal qui n'a pas fermé).
const CLOSING_MS = 10000
let closing: { sid: string; at: number } | undefined

function isClosing(sid: string, now: number) {
  return closing?.sid === sid && now - closing.at < CLOSING_MS
}

function entryNow(now: number, mod: string, last: LastTurn): Omit<Entry, 'at'> {
  if (busyMark?.busy !== S.busy) busyMark = { busy: S.busy, at: now }
  return {
    sid: S.sid, name: S.name, role: S.role, group: S.group, cwd: S.cwd,
    profile: last.profile, transcript: S.transcript, term: S.term, busy: S.busy,
    ...waitingOf(),
    isBackground: S.isBackground || undefined,
    pid: S.pid,
    link: S.link,
    typedAt: T.personTurnAt || undefined,
    busyAt: busyMark.at,
    turnAt: last.turnAt,
    mod,
    plugin: PLUGIN,
  }
}

// Le moteur coupe toute la fin de session à 1,5 s, processus en cours compris : l'inscription part donc en un
// seul geste, dans un processus détaché qui finit sans la session.
// $1 le fichier, $2 l'inscription, $3 ce processus, $4 « extinction » : ne rien noter si la machine s'éteint, ou
// si on ne peut pas le savoir. Un autre claude vivant qui tient cet identifiant garde son inscription.
const CLOSE_SCRIPT = `
if [ "$4" = extinction ]; then case "$(systemctl is-system-running 2>/dev/null)" in stopping|"") exit 0;; esac; fi
held=$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' "$1" 2>/dev/null)
if [ -n "$held" ] && [ "$held" != "$3" ] && ! grep -q '"closedAt":' "$1" && grep -aq claude "/proc/$held/cmdline" 2>/dev/null; then exit 0; fi
umask 077
temp="$1.tmp-$3-$$"
printf %s "$2" > "$temp" && mv -f "$temp" "$1"
`

// La session se ferme. mayStop : la fin peut venir d'une extinction de la machine ; la session reste alors
// « perdue » : ouverte à l'arrêt, à rouvrir.
export async function closeEntry($: any, now: number, mayStop = false) {
  if (!S.sid || S.isOneShot || !S.isStarted) return
  closing = { sid: S.sid, at: now }
  lastWritten = { text: '', at: 0 }
  const entry: Entry = { ...entryNow(now, await loadedMod($), await lastTurn($, S.sid)), closedAt: now, at: now }
  const out = await $.process.run(['setsid', '-f', 'sh', '-c', `exec >/dev/null 2>&1 </dev/null${CLOSE_SCRIPT}`, 'sh', entryPath(entry.sid), JSON.stringify(entry), String(S.pid), mayStop ? 'extinction' : ''])
  if (out.exitCode !== 0) throw new Error(`${entryPath(entry.sid)} : fermeture non notée (${out.stderr.trim()})`)
}

export async function writeEntry($: any) {
  if (!S.sid || S.isOneShot || !S.isStarted) return
  const now = await $.clock.now()
  if (isClosing(S.sid, now)) return
  if (!busyMark) {
    const before: Entry | undefined = await readJson($, entryPath(S.sid)).catch(() => undefined)
    busyMark = { busy: S.busy, at: before?.busy === S.busy && typeof before.busyAt === 'number' ? before.busyAt : now }
  }
  const mod = await loadedMod($)
  const sid = S.sid
  const last = await lastTurn($, sid)
  // Passée à une autre conversation pendant cette lecture : le battement suivant l'écrit.
  if (S.sid !== sid) return
  const entry = entryNow(now, mod, last)
  const text = JSON.stringify(entry)
  if (text === lastWritten.text && now - lastWritten.at < REFRESH_MS) return
  // Un autre processus vivant tient cet identifiant : son inscription reste la sienne.
  const held: Entry | undefined = await readJson($, entryPath(S.sid)).catch(() => undefined)
  const holder = held && held.pid && held.pid !== S.pid && isAlive(held, now) && (await isClaude($, held.pid)) ? held.pid : undefined
  if (holder !== S.heldBy) {
    S.heldBy = holder
    $.ui.invalidate('ui.render')
  }
  if (holder) return
  const written: Entry = { ...entry, at: now }
  // Fermée, ou passée à une autre conversation pendant ces lectures : cette inscription n'est plus la bonne.
  const isWanted = () => S.sid === entry.sid && !isClosing(entry.sid, now)
  if (!isWanted() || !(await writeAtomic($, entryPath(entry.sid), JSON.stringify(written), undefined, isWanted))) return
  lastWritten = { text, at: now }
  // La photo du battement en cours voit cette inscription telle qu'elle vient d'être écrite.
  if (snapshot) {
    const hasTranscript = snapshot.listed.find(one => one.entry.sid === S.sid)?.hasTranscript ?? false
    snapshot.listed = [...snapshot.listed.filter(one => one.entry.sid !== S.sid), { entry: written, hasTranscript }]
  }
}

// Ce qu'on a lu de chaque fichier du registre, à sa date de modification : un
// battement ne relit que les inscriptions qui ont changé depuis le précédent. Un transcript vu une fois
// n'est plus cherché tant que l'inscription garde le même chemin : chaque session vivante réécrit la sienne
// à chaque battement.
const registry = new Map<string, { mtimeMs: number; entry?: Entry; hasTranscript: boolean }>()

// Une inscription du registre, avec ou sans transcript (sans : la session n'a jamais reçu de message, ou son
// transcript a disparu ; rien à reprendre).
export type Listed = { entry: Entry; hasTranscript: boolean }

// Le dernier signe de vie d'une session : sa fermeture, sinon son dernier battement.
export function seenAt(entry: Entry): number {
  return entry.closedAt ?? entry.at
}

// La dernière session de chaque rôle, la plus récente par seenAt.
export function lastOfRoles<T extends { entry: Entry }>(list: T[]): Map<string, T> {
  const last = new Map<string, T>()
  for (const one of list) {
    if (!one.entry.role) continue
    const known = last.get(key(one.entry.role))
    if (!known || seenAt(one.entry) > seenAt(known.entry)) last.set(key(one.entry.role), one)
  }
  return last
}

// Toutes les inscriptions du registre. Au passage, archive celles fermées (ou perdues) depuis plus de
// ARCHIVE_MS, sauf la dernière session de chaque rôle.
export async function registryEntries($: any, isFresh = false): Promise<Listed[]> {
  if (!isFresh && S.isInBeat && snapshot && snapshot.beat === S.beat) return snapshot.listed
  const listed = await readRegistry($)
  snapshot = S.isInBeat && S.beat !== undefined ? { beat: S.beat, listed } : undefined
  return listed
}

// Une inscription que la liste du dossier vient de rendre : lue sans exists. Déplacée entre-temps par une
// autre session, ou en cours d'écriture : comme readJson, rien.
async function readListed($: any, path: string): Promise<Entry | undefined> {
  try {
    return JSON.parse(await $.fs.read(path))
  } catch {
    return undefined
  }
}

async function readRegistry($: any): Promise<Listed[]> {
  const dir = `${S.base}/sessions`
  if (!(await $.fs.exists(dir))) return []
  const now = await $.clock.now()
  const current = await renamer($)
  const listed: (Listed & { name: string })[] = []
  const seen = new Set<string>()
  for (const one of await $.fs.list(dir)) {
    if (one.kind !== 'file' || !one.name.endsWith('.json')) continue
    seen.add(one.name)
    let known = registry.get(one.name)
    if (!known || known.mtimeMs !== one.mtimeMs) {
      const entry = await readListed($, `${dir}/${one.name}`)
      const isSeen = !!known?.hasTranscript && !!entry?.transcript && known.entry?.transcript === entry.transcript
      const hasTranscript = isSeen || (!!entry?.transcript && (await $.fs.exists(entry.transcript)))
      known = { mtimeMs: one.mtimeMs, entry, hasTranscript }
      registry.set(one.name, known)
    }
    if (known.entry?.sid) listed.push({ entry: underCurrentRole(known.entry, current), hasTranscript: known.hasTranscript, name: one.name })
  }
  for (const name of registry.keys()) if (!seen.has(name)) registry.delete(name)
  const last = new Set(lastOfRoles(listed).values())
  const kept: Listed[] = []
  for (const one of listed) {
    const { entry } = one
    if (entry.sid !== S.sid && !isAlive(entry, now) && now - seenAt(entry) > ARCHIVE_MS && !last.has(one)) {
      // Une autre session peut l'archiver au même moment : son déplacement suffit.
      await $.fs.rename(`${dir}/${one.name}`, archivePath(entry.sid)).catch(() => undefined)
      registry.delete(one.name)
      continue
    }
    kept.push({ entry, hasTranscript: one.hasTranscript })
  }
  return kept
}

// Les sessions inscrites qu'on peut reprendre : celles qui ont un transcript, et celle-ci.
export async function entries($: any, isFresh = false): Promise<Entry[]> {
  return (await registryEntries($, isFresh)).filter(one => one.hasTranscript || one.entry.sid === S.sid).map(one => one.entry)
}

// Reprise, une fois par machine : avant que le registre garde la dernière session de chaque rôle, l'archive en a
// pris. Celle d'un rôle plus récente que tout ce que le registre a de lui y revient. Le marqueur n'est posé
// qu'après un passage qui n'a rien eu à reprendre : une session restée sur une version d'avant peut encore
// en archiver une, le passage suivant la reprend. Rend le nombre de sessions reprises.
const RESTORED = '.dernieres-reprises'

export async function restoreLastOfRoles($: any): Promise<number> {
  const marker = `${archiveDir()}/${RESTORED}`
  if (!S.base || (await $.fs.exists(marker)) || !(await $.fs.exists(archiveDir()))) return 0
  const here = lastOfRoles(await registryEntries($))
  const current = await renamer($)
  const archived: { entry: Entry; name: string }[] = []
  for (const one of await $.fs.list(archiveDir())) {
    if (one.kind !== 'file' || !one.name.endsWith('.json')) continue
    const entry: Entry | undefined = await readJson($, `${archiveDir()}/${one.name}`)
    if (entry?.sid && entry.role) archived.push({ entry: underCurrentRole(entry, current), name: one.name })
  }
  let moved = 0
  for (const [role, one] of lastOfRoles(archived)) {
    const local = here.get(role)
    if (local && seenAt(local.entry) >= seenAt(one.entry)) continue
    await $.fs.rename(`${archiveDir()}/${one.name}`, entryPath(one.entry.sid))
    moved++
  }
  if (moved) forgetRegistrySnapshot()
  if (!moved) await $.fs.write(marker, String(await $.clock.now()))
  return moved
}

// ---------- L'autre machine ----------
// Ses sessions et son courrier viennent de yah (yah.ts), quand le client est configuré.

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

// Le marqueur d'une session rouverte par un réveil (wake.ts) : l'heure du réveil.
export function wakeMarkPath(sid: string) {
  return `${S.base}/reveils/${sid}`
}

// Une invite qui attend la personne en plein tour (autorisation, question, dialogue) :
// le moteur le dit lui-même, sous-agents compris. Lu à chaque battement plutôt qu'écouté :
// un plugin intégré (cc-plugin-sec-default) saute les crochets du mod, pas cet appel.
export async function followState($: any) {
  const state = (await $.session.info()).state
  if (state?.status === 'waiting') S.askingSince ??= await $.clock.now()
  else S.askingSince = undefined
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
export const ASK_MS = 8000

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

// Le processus est-il un Claude Code vivant ? (un pid repris par un autre programme n'en est pas un)
export async function isClaude($: any, pid: number): Promise<boolean> {
  const out = await $.process.run(['cat', `/proc/${pid}/cmdline`]).catch(() => undefined)
  return !!out && out.exitCode === 0 && /claude/.test(out.stdout)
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

