import { archivedOf } from './cards'
import { lastDepartures, tellKeptClosed } from './departs'
import { openFresh, reopen } from './open'
import { entries, isAlive, lastOfRoles, registryEntries, restoreLastOfRoles, seenAt, wakeMarkPath } from './registry'
import type { Listed } from './registry'
import { S } from './state'
import type { Entry } from './state'
import { renamer } from './store'
import { wakeCause, wakeOrder } from './threads'
import type { Header } from './threads'
import { key, readJson, writeAtomic } from './util'
import { logLine, logOnce, threadHeaders, yahRemoteEntries } from './yah'

// ---------- Réveil (yah, docs/modele.md, « Remise et réveil ») ----------
// Une session arrêtée est rouverte par sa machine, jamais par l'expéditeur : pour du non-lu
// sur une demande qu'elle porte hors de « plus tard » (nouvelle, précisée, rappel venu à son jour), ou une
// réponse (message, clôture) à l'une de ses demandes chez un autre (threads.ts, wakeCause) ;
// jamais pour une info. Un seul réveil par rôle, quel que soit le nombre de fils : la ligne qu'il lit en
// démarrant les compte. Les plafonds du poste diffèrent le réveil sans l'annuler : il est recalculé à
// chaque passage. Plusieurs en attente : les demandes bloquantes d'abord, puis P1, P2, P3, puis les plus
// anciennes. Une seule session réveille à la fois sur le poste, au plus une par WAKE_GAP_MS.

// Réglables par le poste : SESSION_WAKE_MAX_OPEN, SESSION_WAKE_MIN_FREE_GB.
export const WAKE = { maxOpen: 0, minFreeGb: 4 }

// Un seuil du poste : la variable si elle est posée, un nombre positif, sinon une erreur ; la valeur par défaut sinon.
export function threshold(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name}=${raw} : il faut un nombre positif`)
  return value
}

const WAKE_SCAN_MS = 30 * 1000
const WAKE_GAP_MS = 60 * 1000
const WAKE_LOCK_STALE_MS = 2 * 60 * 1000
// Une session fermée depuis moins longtemps peut être en train de redémarrer (/redemarrer, claude-helper) :
// la rouvrir en ferait deux sur la même conversation.
const WAKE_SETTLE_MS = 2 * 60 * 1000

// Une valeur de /proc/meminfo, en Go ; undefined si le fichier est illisible.
async function memoryGb($: any, field: 'MemAvailable' | 'MemTotal'): Promise<number | undefined> {
  const text: string = await $.fs.read('/proc/meminfo').catch(() => '')
  const kb = new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, 'm').exec(text)?.[1]
  return kb ? Number(kb) / 1048576 : undefined
}

// Le plafond de sessions ouvertes par défaut suit la mémoire de la machine : environ
// 0,6 Go par session (50 sur 30 Go, 100 sur 62 Go). SESSION_WAKE_MAX_OPEN l'impose.
export async function defaultMaxOpen($: any): Promise<number> {
  const total = await memoryGb($, 'MemTotal')
  if (total === undefined) throw new Error('mémoire de la machine illisible (/proc/meminfo) : donner SESSION_WAKE_MAX_OPEN')
  return Math.round(total * 5 / 3)
}

// Pourquoi un réveil est différé maintenant ; undefined s'il est permis.
async function wakeRefusal($: any): Promise<string | undefined> {
  const now = await $.clock.now()
  const open = (await entries($)).filter(one => isAlive(one, now)).length
  if (open >= WAKE.maxOpen) return `${open} sessions déjà ouvertes (plafond ${WAKE.maxOpen})`
  const free = await memoryGb($, 'MemAvailable')
  if (free === undefined) return 'mémoire libre illisible (/proc/meminfo)'
  if (free < WAKE.minFreeGb) return `${free.toFixed(1)} Go de mémoire libre (minimum ${WAKE.minFreeGb})`
  return undefined
}

// Ce pour quoi chaque rôle a déjà été réveillé (rôle → fil:dernier message) : une session rouverte qui
// se referme sans avoir lu n'est pas rouverte en boucle, seulement pour un fil nouveau ou qui a bougé.
function wokenPath() {
  return `${S.base}/yah/reveils-fils.json`
}

// Les sessions rouvertes, ou neuves, dont on attend le premier tour (rôle → session, heure, demande). Une
// question de Claude Code à l'écran (un autre compte, un dossier à approuver) les arrête avant de lire : seule la
// personne y répond.
const WAKE_TURN_MS = 5 * 60 * 1000

type ExpectedTurn = { sid: string; at: number; thread: number; subject: string }

function awaitedPath() {
  return `${S.base}/yah/reveils-attente.json`
}

// Un réveil sans aucun tour après WAKE_TURN_MS est dit au journal, une fois. Un tour de toute session du rôle
// compte : la personne a pu reprendre la conversation sous un autre identifiant.
async function checkWoken($: any, now: number, current: (role: string) => string) {
  const awaited: Record<string, ExpectedTurn> = (await readJson($, awaitedPath())) ?? {}
  if (!Object.keys(awaited).length) return
  const listed = await registryEntries($)
  const left: Record<string, ExpectedTurn> = {}
  for (const [role, one] of Object.entries(awaited)) {
    if (listed.some(({ entry }) => entry.role && key(entry.role) === key(current(role)) && (entry.turnAt ?? 0) >= one.at)) continue
    if (now - one.at < WAKE_TURN_MS) left[role] = one
    else await logOnce($, `réveil de « ${current(role)} » sans effet : ouverte pour n° ${one.thread} « ${one.subject} », sa session (${one.sid}) n'a lancé aucun tour en ${WAKE_TURN_MS / 60_000} minutes. Son onglet attend peut-être une réponse de la personne (compte, dossier à approuver)`)
  }
  if (Object.keys(left).length !== Object.keys(awaited).length) await writeAtomic($, awaitedPath(), JSON.stringify(left))
}

// Les réveils ratés (rôle → l'essai suivant) : une ouverture qui échoue ne compte pas comme un réveil. Le poste
// réessaie après 2 minutes, puis 5, puis toutes les 15, ou dès que le fil bouge, tant que la demande l'exige ;
// les autres rôles n'attendent pas. Le journal dit le premier échec, puis la réussite.
type Failure = { mark: string; tries: number; nextAt: number }
const RETRY_MS = [2, 5, 15].map(minutes => minutes * 60 * 1000)

function failuresPath() {
  return `${S.base}/yah/reveils-rates.json`
}

async function noteFailure($: any, failures: Record<string, Failure>, first: Candidate, now: number, err: any) {
  const role = key(first.entry.role!)
  const tries = (failures[role]?.tries ?? 0) + 1
  const nextAt = now + RETRY_MS[Math.min(tries, RETRY_MS.length) - 1]!
  await writeAtomic($, failuresPath(), JSON.stringify({ ...failures, [role]: { mark: first.mark, tries, nextAt } }))
  if (tries === 1) await logLine($, `réveil de « ${first.entry.role} » raté, le poste réessaiera : ${err?.message ?? err}`)
}

// isFresh : la dernière session n'a plus de transcript, une session neuve prend le rôle (openFresh).
type Candidate = { entry: Entry; cause: Header; mark: string; isFresh: boolean }

// Les rôles à réveiller sur ce poste, le premier à passer en tête : leur dernière session, quel que soit son âge,
// est ici et fermée, aucune n'est ouverte ailleurs, aucune ne l'a quitté depuis (departs.ts), et un fil le demande. La dernière session fait foi : sans
// transcript, une session neuve prend le rôle, jamais une session plus ancienne du rôle. Le registre retient
// qu'un transcript existe tant que l'inscription ne change pas, et celle d'une session fermée ne change plus :
// pour un rôle qu'un fil réveille, le fichier est cherché à l'instant.
async function candidates($: any, now: number, woken: Record<string, string>, failures: Record<string, Failure>): Promise<{ list: Candidate[]; causes: Record<string, string>; open: Set<string> }> {
  const headers = await threadHeaders($)
  const local = await registryEntries($)
  // Une session de l'autre machine : son transcript n'est pas ici, sa machine seule la rouvre.
  const remote: Listed[] = (await yahRemoteEntries($)).map(entry => ({ entry, hasTranscript: true }))
  const open = new Set([...local, ...remote].filter(one => one.entry.role && isAlive(one.entry, now)).map(one => key(one.entry.role!)))
  // La dernière session fermée de chaque rôle, sur les deux machines : seule la sienne la rouvre.
  const closed = (list: Listed[], isHere: boolean) =>
    list.filter(one => one.entry.role && !isAlive(one.entry, now) && !open.has(key(one.entry.role))).map(one => ({ ...one, isHere }))
  const last = lastOfRoles([...closed(local, true), ...closed(remote, false)])
  const list: Candidate[] = []
  const causes: Record<string, string> = {}
  let departures: Awaited<ReturnType<typeof lastDepartures>> | undefined
  for (const [role, { entry, hasTranscript, isHere }] of last) {
    if (!isHere) continue
    if (await archivedOf($, entry)) continue
    const cause = wakeCause(entry.role!, headers)
    if (!cause) continue
    const mark = `${cause.id}:${cause.last?.id ?? 0}`
    causes[role] = mark
    // Après la cause : une session qui vient de se fermer sans avoir lu garde la marque de son réveil.
    if (now - seenAt(entry) < WAKE_SETTLE_MS) continue
    if (woken[role] === mark) continue
    const failed = failures[role]
    if (failed && failed.mark === mark && now < failed.nextAt) continue
    // Quitté par une session depuis : rien de plus ancien ne reprend le rôle, pas même une session neuve.
    const left = (departures ??= await lastDepartures($)).get(role)
    if (left && seenAt(entry) <= left.at) {
      await tellKeptClosed($, entry.role!, left)
      continue
    }
    const isFresh = !hasTranscript || !entry.transcript || !(await $.fs.exists(entry.transcript))
    list.push({ entry, cause, mark, isFresh })
  }
  return { list: list.sort((a, b) => wakeOrder(a.cause, b.cause)), causes, open }
}

// sid : la session ouverte pour lui, rouverte ou neuve.
async function expectTurn($: any, one: Candidate, sid: string, now: number) {
  const awaited: Record<string, ExpectedTurn> = (await readJson($, awaitedPath())) ?? {}
  await writeAtomic($, awaitedPath(), JSON.stringify({ ...awaited, [key(one.entry.role!)]: { sid, at: now, thread: one.cause.id, subject: one.cause.subject } }))
}

// Un passage : le premier rôle à réveiller, si les plafonds et le délai du poste le permettent.
export async function wakeForThreads($: any, now: number) {
  if (S.isOneShot || !S.base || now - (S.wakeScanAt ?? 0) < WAKE_SCAN_MS) return
  S.wakeScanAt = now
  const lock = `${S.base}/wake.lock`
  if ((await $.process.run(['mkdir', lock])).exitCode !== 0) {
    // Rendu entre-temps (stat sans fichier) : libre, le passage suivant le prend.
    const held = await $.fs.stat(lock).catch(() => undefined)
    if (held && now - held.mtimeMs > WAKE_LOCK_STALE_MS) await $.process.run(['rmdir', lock])
    return
  }
  try {
    await restoreLastOfRoles($)
    // Un rôle renommé garde ce pour quoi il a déjà été réveillé, et le tour qu'on attend de lui.
    const current = await renamer($)
    await checkWoken($, now, current)
    const saved: Record<string, string> = (await readJson($, wokenPath())) ?? {}
    const woken = Object.fromEntries(Object.entries(saved).map(([role, mark]) => [key(current(role)), mark]))
    const saidFailures: Record<string, Failure> = Object.fromEntries(Object.entries((await readJson($, failuresPath())) ?? {}).map(([role, one]) => [key(current(role)), one as Failure]))
    const { list, causes, open } = await candidates($, now, woken, saidFailures)
    // Ce qui n'est plus une cause sort de la mémoire des réveils ; un rôle ouvert garde la sienne : la session
    // rouverte (ou neuve, bloquée au démarrage) qui se ferme sans avoir lu n'est pas rouverte pour la même cause.
    const kept = Object.fromEntries(Object.entries(woken).filter(([role]) => role in causes || open.has(role)))
    // Un réveil raté s'oublie quand le rôle est ouvert (la session partie en retard, ou reprise par la personne),
    // ou quand plus rien ne le demande.
    const failures = Object.fromEntries(Object.entries(saidFailures).filter(([role]) => role in causes && !open.has(role)))
    if (Object.keys(failures).length !== Object.keys(saidFailures).length) await writeAtomic($, failuresPath(), JSON.stringify(failures))
    for (const [role, one] of Object.entries(saidFailures)) if (open.has(role)) await logLine($, `réveil de « ${role} » : une session le tient de nouveau, après ${one.tries} essai(s) raté(s)`)
    const first = list[0]
    if (!first || (await wakeRefusal($))) {
      if (Object.keys(kept).length !== Object.keys(woken).length) await writeAtomic($, wokenPath(), JSON.stringify(kept))
      return
    }
    const lastPath = `${S.base}/wake-at`
    const at = (await $.fs.exists(lastPath)) ? Number(await $.fs.read(lastPath)) : 0
    if (now - at < WAKE_GAP_MS) return
    await writeAtomic($, lastPath, String(now))
    await writeAtomic($, wokenPath(), JSON.stringify({ ...kept, [key(first.entry.role!)]: first.mark }))
    try {
      await openFirst($, first, now)
    } catch (err: any) {
      // Rien ne s'est ouvert : ni la demande ni le délai du poste ne sont consommés.
      await writeAtomic($, wokenPath(), JSON.stringify(kept))
      await writeAtomic($, lastPath, String(at))
      await noteFailure($, failures, first, now, err)
      return
    }
    const role = key(first.entry.role!)
    if (!failures[role]) return
    await logLine($, `réveil de « ${first.entry.role} » réussi, après ${failures[role].tries} essai(s) raté(s)`)
    delete failures[role]
    await writeAtomic($, failuresPath(), JSON.stringify(failures))
  } catch (err: any) {
    await logOnce($, `réveil pour les fils : ${err?.message ?? err}`)
  } finally {
    await $.process.run(['rmdir', lock])
  }
}

async function openFirst($: any, first: Candidate, now: number) {
  // Une session neuve : son inscription et son marqueur sont écrits avant son lancement (openFresh). La
  // marque ci-dessus est posée : bloquée au démarrage, elle n'est pas relancée tant que la cause ne change pas.
  if (first.isFresh) {
    await expectTurn($, first, await openFresh($, first.entry, now), now)
    return
  }
  // Le marqueur dit à la session rouverte qu'elle l'a été par un réveil : elle se refermera seule
  // après 30 minutes si personne ne la reprend.
  await writeAtomic($, wakeMarkPath(first.entry.sid), String(now))
  await reopen($, [first.entry]).catch(async (err: any) => {
    await $.fs.remove(wakeMarkPath(first.entry.sid))
    throw err
  })
  await expectTurn($, first, first.entry.sid, now)
}
