import { atom, read, update } from 'claude-code'
import { MACHINE, SHORT, SID, entries, inboxDir, isAlive, isWaiting, readEntry, saneRemote, who } from './registry'
import { parseGroup } from './groups'
import { GROUP, GROUP_KINDS, TRANSVERSE, addressOf, adoptedGroups, docId, idOfDoc, isRoleKind, originOf, readTexts, textsPath } from './store'
import type { Doc, Kind, Texts } from './store'
import { MAIL_KINDS, S, T } from './state'
import type { Delivery, Entry, Join, Letter, MailKind, Place, Task, TaskCounts, TaskList } from './state'
import { linkMail } from './links'
import type { Link } from './links'
import { DOING_LENGTH, DOING_MAX, applyTool, readTasks, refreshTasks, taskLoad, taskOwner, tasksPath } from './tasks'
import { merge, normalize, settle } from './queues'
import { hashOf, key, plainText, readJson, writeAtomic } from './util'
import { MOD_VERSION, diskMod, isNewer, loadedMod } from './version'

// ---------- yah : le service partagé entre les machines ----------
// yah (https://yah.oto.zone, dépôt AlexisLaporte/yah) relie les machines de la personne (le portable,
// le serveur vps-0) : la liste des sessions de chaque machine, tout le courrier (entre sessions, et
// avec la personne), les textes de groupe (description, chantier, fiche) et les fiches de rôle.
//
// yah tient les fiches de rôle et les textes de groupe : aucun fichier n'en est la source. Le mod les
// lit dans un cache privé (store.ts), relevé par /sync, et les écrit par l'outil role aux routes des
// acteurs et des projets (actors.ts).
//
// Le client ne tourne que si ~/.config/yah/client.json existe (url, machine, token, accessId,
// accessSecret ; mode 600, sans ACL) : sans lui, la machine n'a ni rôles, ni groupes, ni courrier.
// Illisible ou incomplet, il est dit une fois, et tout envoi échoue.
//
// Une seule session de la machine parle à yah : celle qui tient le bail (yah/leader.json). Chaque
// échange se fait sous un verrou commun à la machine (yah/lock : sa session, son processus, un jeton),
// rafraîchi entre deux appels avec le bail, et retiré seulement par qui le tient ; un cycle sous le
// verrou dure CYCLE_MS au plus. La session qui tient le bail :
// - publie la liste des sessions de la machine (tout de suite quand elle change, au moins toutes
//   les PUBLISH_MS : yah tient pour fermée une machine muette depuis 5 min) ;
// - toutes les SYNC_MS, lit les sessions des autres machines (yah/sessions.json, que toutes les
//   sessions d'ici lisent pour adresser une lettre), relève le courrier et les textes.
// Chaque étape a sa propre erreur : une étape qui échoue n'empêche pas les suivantes.
//
// Tout message part par POST /mail, même vers une session de cette machine : yah le garde, le remet à
// la machine de la destinataire, et la personne le voit (/boite). Il part de la session qui l'écrit,
// avec une Idempotency-Key ; yah injoignable ou la réponse perdue, il attend dans la file
// (yah/file), que la session qui tient le bail renvoie sous la même clé, au nom de l'expéditrice,
// sans doublon, 7 jours au plus. Un message relevé est déposé dans la boîte locale de sa
// destinataire, contrôlé et réécrit (ses seuls champs connus, jamais un réveil) ; deliverMail le
// remet selon sa remise. Un message qui n'a pas cette forme va en quarantaine (yah/quarantaine),
// avec une alerte. La session tient aussi le réglage de remise et la pause (yah/remise.json), et
// l'état de ce qui attend la personne (yah/personne.json).
//
// Le réseau ne retient jamais un battement ni un tour : chaque échange part à côté, attend au plus
// TIMEOUT_MS, et reprend RETRY_MS plus tard ; les erreurs vont, une fois chacune, au journal du poste,
// et en toast quand yah refuse l'accès ou que la panne dure OUTAGE_MS.

const CONFIG_CHECK_MS = 30_000
const TIMEOUT_MS = 5000
const SYNC_MS = 30_000
const PUBLISH_MS = 2 * 60_000
const PUBLISH_GAP_MS = 10_000
// Les repères de yah (since) sont des numéros de séquence : une écriture validée après une autre de
// numéro plus grand passerait inaperçue ; une relecture complète, de loin en loin, la rattrape.
const FULL_MS = 10 * 60_000
const RETRY_MS = 30_000
const LEASE_RENEW_MS = 10_000
const LEASE_STALE_MS = 30_000
const LOCK_STALE_MS = 90_000
// Un cycle sous le verrou s'arrête là, bien avant que son verrou paraisse périmé ; la suite au suivant.
const CYCLE_MS = 60_000
// Le verrou et le bail sont rafraîchis entre deux appels, au plus souvent tous les KEEP_MS.
const KEEP_MS = 5000
// Une panne plus longue est dite en toast ; plus courte, elle ne va qu'au journal.
const OUTAGE_MS = 10 * 60_000
// yah tient pour fermées les sessions d'une machine qui n'a pas publié depuis ce délai.
const MACHINE_STALE_MS = 5 * 60_000
// Les sessions d'une machine que yah prend au plus.
const MAX_SESSIONS = 200
// Les machines de rendu d'une session : quelques clients tmux au plus.
const MAX_RENDERS = 8
// Le dossier de travail d'une session, publié dans yah.
const CWD_MAX = 1024
// Ce que yah admet au plus, par session publiée : lettres en attente, tâches de chaque sorte.
const MAX_INBOX = 10_000
const MAX_TASKS = 1000
// La situation d'un rôle, en caractères (yah la refuse au-delà).
export const MAX_SITUATION = 1000
// Ce que yah admet au plus, en octets UTF-8 : le seul texte d'une lettre, le corps d'un texte.
const MAX_TEXT = 256 * 1024
// Une page de relève, en éléments ; yah en rend aussi 2 Mio au plus, et dit more: true s'il en reste.
const PAGE = 100
const DELIVERED_MS = 7 * 24 * 3600_000
const ALERTS_MAX = 1024 * 1024
// Ce qu'un toast ou le journal montre au plus de ce que dit le serveur.
const DETAIL_MAX = 200
// Le dossier de travail que déclare la fiche d'un groupe (« ## Dossier de travail : <chemin> ») :
// la règle de yah, reprise ici, et vraie aussi du chemin réel (pas de lien vers le dossier personnel).
export const WORK_DIR = /^\/data(\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){1,6}$/
const WORK_LINE = /^##[ \t]*Dossier de travail[ \t]*:[ \t]*(.*?)[ \t]*$/gm
// Cloudflare refuse les agents génériques (erreur 1010).
const USER_AGENT = 'claude-mod-collab'
const FIELDS = ['url', 'machine', 'token', 'accessId', 'accessSecret'] as const
const URL_FORM = /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/

type Config = { url: string; machine: string; token: string; accessId: string; accessSecret: string }
// delivered : [numéro de la lettre dans yah, quand elle a été déposée ou mise en quarantaine].
type MailState = { source: string; since: number; fullAt: number; delivered: [number, number][] }
export type Reply = { status: number; body: any }
// Le verrou que tient cette session : son jeton, sa version ($.fs), la fin permise du cycle.
type Held = { token: string; version: number; deadline: number; keptAt: number; isLeader: boolean }
// channel : la personne, par le bandeau.
type CallOptions = {
  body?: unknown; headers?: Record<string, string>; isWrite?: boolean; isSession?: boolean; isSigned?: boolean; signAs?: string; held?: Held; isForbiddenAnswer?: boolean
  channel?: 'bandeau'
}
export type YahState = 'absent' | 'ready' | 'refused'

// Ce qui se reprend plus tard. isMaybeDone : yah a pu traiter la requête (délai, coupure, erreur du
// serveur) ; isNoAnswer : rien n'a répondu, les appels suivants du cycle échoueraient pareil.
class Unreachable extends Error {
  isMaybeDone: boolean
  isNoAnswer: boolean
  constructor(message: string, isMaybeDone: boolean, isNoAnswer = false) {
    super(message)
    this.isMaybeDone = isMaybeDone
    this.isNoAnswer = isNoAnswer
  }
}

// L'accès refusé : jeton de la machine (401), Cloudflare Access ou yah (403, redirection). Dit en toast.
class Refused extends Unreachable {}

// Le cycle s'arrête (durée dépassée, verrou repris) : la suite au prochain.
class Stop extends Error {}

// yah est passé aux fils (étape 3 de sa refonte) : la route n'existe plus (409, detail.code
// « route_moved »). Ce mod attend sa mise à jour : ce qu'il voulait écrire est gardé sur le poste.
export class Moved extends Error {}

// Un chemin qui mène hors de son dossier : rien n'y est écrit.

// L'état du client dans cette session ; repart vide à un rechargement du mod.
const Y = {
  // La version du mod que cette session a chargée (plugin.json, lu une fois par chargement) : le bail
  // va à la session qui a la plus récente.
  code: undefined as string | undefined,
  config: null as Config | null,
  isPresent: false,
  configAt: 0,
  configSeen: '',
  told: '',
  // Le nom de la machine (hostname) tant que celui de yah le remplace dans S.machine.
  hostname: undefined as string | undefined,
  alertsSeen: -1,
  isCycling: false,
  retryAt: 0,
  pulledAt: 0,
  published: { sig: '', at: 0 },
  trouble: '',
  troubleSince: 0,
  isOutageTold: false,
  isRefusalTold: false,
  // Ce qui n'est dit qu'une fois par session : un nom hors forme, l'erreur d'un document.
  said: new Set<string>(),
  // Tâches des rôles : la prochaine poussée permise (après un 409, yah injoignable), et le rôle dont la
  // session a déjà relu la liste dans yah (refait après un rechargement du mod).
  tasksRetryAt: 0,
  tasksChecked: '',
  // Depuis quand yah refuse les anciennes routes (route_moved) : plus d'écriture du courrier ni de la
  // liste jusqu'au rechargement du mod (la fin du tour), qui retente une fois.
  moved: 0,
}

function configPath() {
  return `${S.home}/.config/yah/client.json`
}

function dir() {
  return `${S.base}/yah`
}

// Les fichiers d'état ne valent que pour un serveur et une machine.
function source() {
  return `${Y.config!.url}|${Y.config!.machine}`
}

// Le client, lu à la demande (avant un envoi) : absent, prêt, ou présent mais refusé (yahRefusal dit
// pourquoi). Absent ou refusé, rien ne part : tout le courrier passe par yah.
export async function yahState($: any): Promise<YahState> {
  if (S.isOneShot || !S.base) return 'absent'
  await refreshConfig($, await $.clock.now(), true)
  return Y.config ? 'ready' : Y.isPresent ? 'refused' : 'absent'
}

export function yahRefusal() {
  return Y.told
}

// À chaque battement : le client, les alertes, le bail et ce qui est dû.
export async function yahBeat($: any, now: number) {
  if (S.isOneShot || !S.base || !S.sid) return
  await refreshConfig($, now, false)
  if (!Y.config) return
  await showAlerts($)
  if (await holdsLease($, now)) await leaderCycle($, now)
}

// ---------- Configuration ----------

async function refreshConfig($: any, now: number, isForced: boolean) {
  if (!isForced && Y.configAt && now - Y.configAt < CONFIG_CHECK_MS) return
  Y.configAt = now
  const path = configPath()
  let stat: any
  try {
    stat = await $.fs.stat(path)
  } catch (err: any) {
    if (/ENOENT$/.test(String(err?.message ?? err))) {
      Y.isPresent = false
      useConfig(null)
      Y.configSeen = ''
      Y.told = ''
      return
    }
    Y.isPresent = true
    return refuseConfig($, `${path} illisible (${clip(err?.message ?? err, DETAIL_MAX)}) : le client yah reste coupé.`)
  }
  Y.isPresent = true
  const seen = `${stat.mtimeMs}:${stat.size}`
  if (seen === Y.configSeen && Y.config) return
  try {
    const config = await readConfig($, path)
    Y.configSeen = seen
    Y.told = ''
    useConfig(config)
  } catch (err: any) {
    await refuseConfig($, `${path} ${err?.message ?? err} : le client yah reste coupé.`)
  }
}

// Une configuration refusée est dite une fois (relue toutes les CONFIG_CHECK_MS : un chmod la répare).
async function refuseConfig($: any, text: string) {
  useConfig(null)
  Y.configSeen = ''
  if (text === Y.told) return
  Y.told = text
  await logLine($, `yah : ${text}`)
  $.ui.toast(`yah : ${clip(text, 400)}`)
}

async function readConfig($: any, path: string): Promise<Config> {
  // Le mode, et « + » quand une ACL l'ouvre peut-être à d'autres (« . » : un contexte SELinux).
  const listed = await $.process.run(['ls', '-lLn', path])
  const mode = String(listed.stdout).split(/\s+/)[0] ?? ''
  if (listed.exitCode !== 0 || !/^-[r-][w-][x-]------[.+]?$/.test(mode)) {
    throw new Error(`doit être lisible de son seul propriétaire (mode ${mode || 'illisible'} ; chmod 600 ${path})`)
  }
  if (mode.endsWith('+')) throw new Error(`porte une ACL, qui l'ouvre peut-être à d'autres (mode ${mode} ; setfacl -b ${path})`)
  let raw: any
  try {
    raw = JSON.parse(await $.fs.read(path))
  } catch {
    throw new Error('n\'est pas du JSON lisible')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('doit être un objet JSON')
  const unknown = Object.keys(raw).filter(one => !(FIELDS as readonly string[]).includes(one))
  if (unknown.length) throw new Error(`a des champs inconnus : ${clip(unknown.join(', '), DETAIL_MAX)} (attendus : ${FIELDS.join(', ')})`)
  const missing = FIELDS.filter(one => typeof raw[one] !== 'string' || !raw[one])
  if (missing.length) throw new Error(`est incomplet : il manque ${missing.join(', ')}`)
  // Des valeurs d'en-tête HTTP : ASCII visible, sans espace.
  const bad = FIELDS.filter(one => !/^[\x21-\x7e]+$/.test(raw[one]))
  if (bad.length) throw new Error(`a des valeurs hors de l'ASCII visible : ${bad.join(', ')}`)
  if (!URL_FORM.test(raw.url)) throw new Error(`url : https://<hôte>[/chemin] attendu (http seulement vers localhost), pas ${clip(JSON.stringify(raw.url), 100)}`)
  if (!MACHINE.test(raw.machine)) throw new Error(`machine : un nom comme « portable » ou « vps-0 », pas ${clip(JSON.stringify(raw.machine), 100)}`)
  return { url: raw.url.replace(/\/+$/, ''), machine: raw.machine, token: raw.token, accessId: raw.accessId, accessSecret: raw.accessSecret }
}

// Le client actif, la machine porte le nom que yah lui connaît : « rôle@vps-0 » désigne la même
// machine des deux côtés, et les lettres d'ici disent ce nom.
function useConfig(config: Config | null) {
  if (config) {
    Y.hostname ??= S.machine
    S.machine = config.machine
  } else if (Y.hostname !== undefined) {
    S.machine = Y.hostname
    Y.hostname = undefined
  }
  Y.config = config
}

// ---------- Journal et alertes ----------

async function logLine($: any, text: string) {
  const line = JSON.stringify({ t: await $.clock.now(), sid: S.sid, error: text })
  await $.process.run(['sh', '-c', 'printf "%s\\n" "$1" >> "$2"', 'sh', line, `${S.base}/errors.log`])
}

export async function logOnce($: any, text: string) {
  if (Y.said.has(text)) return
  Y.said.add(text)
  await logLine($, text)
}

export async function alertOnce($: any, text: string) {
  if (Y.said.has(text)) return
  Y.said.add(text)
  await alert($, text)
}

// Un texte d'ailleurs (ce que dit un serveur, une erreur) pour une ligne de journal ou un toast :
// sans caractère de contrôle ni de format, max caractères au plus.
function clip(text: unknown, max: number) {
  const flat = [...String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim()]
  return flat.length > max ? `${flat.slice(0, max - 1).join('')}…` : flat.join('')
}

// Les erreurs d'un cycle : au journal une fois (jusqu'à d'autres, ou au retour) ; en toast quand yah
// refuse l'accès, ou que la panne dure OUTAGE_MS ; reprise RETRY_MS plus tard.
async function trouble($: any, failures: unknown[], now: number) {
  Y.retryAt = now + RETRY_MS
  Y.troubleSince ||= now
  const messages = [...new Set(failures.map((err: any) => String(err?.message ?? err)))]
  const text = `yah : ${messages.join(' ; ')}`
  if (text !== Y.trouble) {
    Y.trouble = text
    await logLine($, text)
  }
  const refused = failures.find(err => err instanceof Refused) as Refused | undefined
  if (refused && !Y.isRefusalTold) {
    Y.isRefusalTold = true
    await alert($, `accès refusé (${refused.message}) : le jeton ou l'accès Cloudflare de ${configPath()} est-il le bon ? Rien ne passe par yah d'ici là.`)
  }
  if (!Y.isOutageTold && now - Y.troubleSince >= OUTAGE_MS) {
    Y.isOutageTold = true
    await alert($, `en panne depuis ${Math.round((now - Y.troubleSince) / 60_000)} min (${messages[0]}) ; courrier et textes attendent son retour.`)
  }
}

async function recovered($: any) {
  if (!Y.trouble) return
  const isTold = Y.isOutageTold || Y.isRefusalTold
  Y.trouble = ''
  Y.troubleSince = 0
  Y.isOutageTold = false
  Y.isRefusalTold = false
  if (isTold) await alert($, 'rétabli')
  else await logLine($, 'yah : rétabli')
}

function alertsPath() {
  return `${dir()}/alerts.jsonl`
}

// Ce que la personne doit savoir (un conflit, un refus) : au journal, et en toast dans chaque
// session de la machine, celle qu'elle a sous les yeux comprise (showAlerts). Au-delà de
// ALERTS_MAX, le fichier passe en alerts.jsonl.1 (l'ancien est remplacé).
async function alert($: any, text: string) {
  await logLine($, `yah : ${text}`)
  const size: number = (await $.fs.stat(alertsPath()).catch(() => undefined))?.size ?? 0
  if (size > ALERTS_MAX) await $.process.run(['mv', '-f', alertsPath(), `${alertsPath()}.1`])
  const line = JSON.stringify({ t: await $.clock.now(), text })
  await $.process.run(['sh', '-c', 'mkdir -p "$3" && printf "%s\\n" "$1" >> "$2"', 'sh', line, alertsPath(), dir()])
}

// Les alertes arrivées depuis le dernier battement ; au démarrage, seules les suivantes ; un
// fichier plus court qu'au dernier regard a tourné : le nouveau, depuis son début.
async function showAlerts($: any) {
  const size: number = (await $.fs.stat(alertsPath()).catch(() => undefined))?.size ?? 0
  if (Y.alertsSeen < 0) {
    Y.alertsSeen = size
    return
  }
  if (size < Y.alertsSeen) Y.alertsSeen = 0
  if (size === Y.alertsSeen) return
  const added: string = await $.fs.read(alertsPath(), { offset: Y.alertsSeen, length: size - Y.alertsSeen })
  // Jusqu'à la dernière ligne entière ; le reste, en cours d'écriture, au battement suivant.
  const whole = added.slice(0, added.lastIndexOf('\n') + 1)
  Y.alertsSeen += utf8Length(whole)
  for (const line of whole.split('\n').filter(Boolean)) {
    let text: string
    try {
      text = String(JSON.parse(line).text)
    } catch {
      text = `alerte illisible : ${line}`
    }
    $.ui.toast(`yah : ${clip(text, 600)}`)
  }
}

function utf8Length(text: string) {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0)!
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

// ---------- HTTP ----------

// Le rôle de la session pour Yah-Role, encodé en pourcent (UTF-8) : un en-tête ne porte que de
// l'ASCII, et yah le décode (« clin données » part en « clin%20donn%C3%A9es »).
function headerRole(): string | undefined {
  return S.role && SHORT.test(S.role) ? encodeURIComponent(S.role) : undefined
}

export function detailOf(reply: Reply, text = '') {
  const detail = reply.body?.detail
  return clip(typeof detail === 'string' ? detail : JSON.stringify(detail ?? reply.body ?? text) ?? '', DETAIL_MAX)
}

// Un appel à yah. Rejette ce qui se reprend plus tard (Unreachable) : réseau, délai, trop de
// requêtes, erreur du serveur, réponse qui n'est pas de yah ; et l'accès refusé (Refused) : jeton
// (401), Cloudflare Access ou yah (403, sauf isForbiddenAnswer : l'appelant sait ce qu'il dit),
// redirection vers la page de connexion d'Access. Les autres réponses reviennent à l'appelant.
// isSigned : false pour ne pas déclarer le rôle de la session (elle relaie, elle n'est pas l'autrice) ;
// signAs : le rôle que la session prend en écrivant sa propre fiche neuve.
// held : sous le verrou, le cycle reste borné, et le verrou et le bail frais (keep).
export async function call($: any, method: string, path: string, options: CallOptions = {}): Promise<Reply> {
  const config = Y.config
  if (!config) throw new Unreachable('client yah coupé', false)
  if (options.held) await keep($, options.held)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token}`,
    'CF-Access-Client-Id': config.accessId,
    'CF-Access-Client-Secret': config.accessSecret,
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    ...options.headers,
  }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  // isSession : une lecture faite au nom de la session (GET /mail/{id} : yah dit ce qu'elle peut voir).
  if (options.isWrite || options.isSession) {
    headers['Yah-Session'] = S.sid
    const role = options.channel || options.isSigned === false ? undefined
      : options.signAs ? encodeURIComponent(options.signAs) : headerRole()
    if (role) headers['Yah-Role'] = role
    // La personne, par le bandeau du poste : sans rôle, yah la tient pour « personne » (README de yah).
    if (options.channel) headers['Yah-Channel'] = options.channel
  }
  let answer: any
  try {
    answer = await $.http.fetch(`${config.url}${path}`, {
      method, headers, timeoutMs: TIMEOUT_MS, redirect: 'manual',
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })
  } catch (err: any) {
    throw new Unreachable(`${method} ${path} : ${clip(err?.message ?? err, DETAIL_MAX)}`, true, true)
  }
  const status: number = answer.status
  if (status === 304) return { status, body: undefined }
  let body: any
  try {
    body = answer.text ? JSON.parse(answer.text) : undefined
  } catch {
    body = undefined
  }
  const said = `${method} ${path} : ${status}`
  const detail = () => detailOf({ status, body }, String(answer.text ?? ''))
  if (status === 409 && body?.detail?.code === 'route_moved') {
    if (!Y.moved) {
      Y.moved = await $.clock.now()
      await logLine($, `yah est passé aux fils (${said}) : ce mod garde sur le poste ce qu'il écrivait, jusqu'à sa mise à jour`)
    }
    throw new Moved(`${said} : ${clip(String(body.detail.message ?? 'route déplacée'), DETAIL_MAX)}`)
  }
  if (status >= 300 && status < 400) throw new Refused(`${said}, redirigé ; Cloudflare Access refuse-t-il le jeton de service ?`, false)
  if (status === 401 || (status === 403 && !options.isForbiddenAnswer)) throw new Refused(`${said} ${detail()}`, false)
  if (status === 429 || (body === undefined && status >= 400 && status < 500)) throw new Unreachable(`${said} ${detail()}`, false)
  if (status >= 500 || body === undefined) throw new Unreachable(`${said} ${detail()}`, true)
  return { status, body }
}

// ---------- Bail et verrou ----------

function leasePath() {
  return `${dir()}/leader.json`
}

function lockPath() {
  return `${dir()}/lock`
}

async function writeLease($: any, now: number) {
  await writeAtomic($, leasePath(), JSON.stringify({ sid: S.sid, pid: S.pid, at: now, hasRole: !!headerRole(), code: Y.code }))
}

// Le bail : la session qui parle à yah pour la machine. Renouvelé tous les LEASE_RENEW_MS, toujours
// sous le verrou (pendant un cycle de cette session, par keep) ; périmé après LEASE_STALE_MS
// (session fermée, battement suspendu), il est pris sous le verrou. Une session qui a un rôle prend aussi
// le bail d'une session qui n'en a pas : yah veut un Yah-Role pour les fiches de rôle et les fichiers de
// dossier, qui sinon ne monteraient pas de la machine. Une session qui a chargé une version plus
// récente du mod le prend aussi (la détentrice, au travail, n'a pas encore rechargé), et ne le cède
// pas à une version plus ancienne.
function isYielded(lease: any, now: number) {
  if (lease?.sid === S.sid || typeof lease?.at !== 'number' || now - lease.at >= LEASE_STALE_MS) return false
  const isRoleOk = !!headerRole() || lease.hasRole !== true
  // Plus récente : le bail, si le rôle le permet aussi (sans quoi la détentrice, qui ne regarde que le
  // rôle, le reprendrait aussitôt).
  if (isNewer(Y.code!, lease.code) && isRoleOk) return false
  if (typeof lease.code === 'string' && isNewer(lease.code, Y.code)) return true
  return lease.hasRole === true || !headerRole()
}

async function holdsLease($: any, now: number): Promise<boolean> {
  // Une session au travail ne recharge le mod qu'à la fin de son tour : tenant le bail, elle
  // publierait pour la machine avec l'ancien code, parfois longtemps.
  Y.code = await loadedMod($)
  const lease = await readJson($, leasePath())
  const isMine = lease?.sid === S.sid
  const isFresh = typeof lease?.at === 'number' && now - lease.at < LEASE_STALE_MS
  if (isYielded(lease, now)) return false
  if (isMine && now - lease.at < LEASE_RENEW_MS) return true
  if (isMine && Y.isCycling) return isFresh
  const taken = await withLock($, async () => {
    if (isYielded(await readJson($, leasePath()), now)) return false
    await writeLease($, now)
    return true
  }, false)
  return taken ?? (isMine && isFresh)
}

function ownerOf(token: string, now: number) {
  return JSON.stringify({ sid: S.sid, pid: S.pid, token, at: now })
}

// Le verrou de la machine : un échange avec yah à la fois. Un fichier créé seulement s'il n'existe pas
// ($.fs, ifVersion 0), qui dit sa session, son processus, un jeton et quand il a été rafraîchi ;
// rafraîchi et retiré seulement à la version qu'on lui connaît : personne ne retire le verrou d'une
// autre. Pris ailleurs : undefined, et retiré s'il est périmé, à la version vue.
async function withLock<T>($: any, work: (held: Held) => Promise<T>, isLeader: boolean): Promise<T | undefined> {
  const now = await $.clock.now()
  const token = crypto.randomUUID()
  const claim = await $.fs.write(lockPath(), ownerOf(token, now), { ifVersion: 0 })
  if (!claim?.isSet) {
    await clearStaleLock($, now)
    return undefined
  }
  const held: Held = { token, version: claim.version, deadline: now + CYCLE_MS, keptAt: now, isLeader }
  try {
    return await work(held)
  } finally {
    const done = await $.fs.remove(lockPath(), { ifVersion: held.version }).catch(() => undefined)
    if (!done?.isDeleted) await logLine($, 'yah : le verrou a changé de mains pendant l\'échange ; laissé à qui le tient')
  }
}

async function clearStaleLock($: any, now: number) {
  const stat = await $.fs.stat(lockPath()).catch(() => undefined)
  if (!stat?.version) return
  const owner = await readJson($, lockPath())
  const at = typeof owner?.at === 'number' ? owner.at : stat.mtimeMs
  if (now - at <= LOCK_STALE_MS) return
  const done = await $.fs.remove(lockPath(), { ifVersion: stat.version }).catch(() => undefined)
  if (done?.isDeleted) await logLine($, `yah : verrou périmé retiré (session ${[...clip(owner?.sid, 36)].slice(0, 8).join('')}, processus ${clip(owner?.pid, 12)})`)
}

// Entre deux appels sous le verrou : le cycle reste borné, le verrou (et le bail) restent frais.
async function keep($: any, held: Held) {
  const now = await $.clock.now()
  if (now > held.deadline) throw new Stop(`cycle arrêté après ${CYCLE_MS / 1000} s ; la suite au prochain`)
  if (now - held.keptAt < KEEP_MS) return
  const kept = await $.fs.write(lockPath(), ownerOf(held.token, now), { ifVersion: held.version })
  if (!kept?.isSet) throw new Stop('verrou repris par une autre session ; cycle arrêté')
  held.version = kept.version
  held.keptAt = now
  if (held.isLeader) await writeLease($, now)
}

// Ce qui est dû, sous le verrou, à côté du battement : chaque étape pour elle-même.
async function leaderCycle($: any, now: number) {
  if (Y.isCycling || now < Y.retryAt) return
  const snapshot = await snapshotOf($, now)
  const isChanged = snapshot.sig !== Y.published.sig
  const isPublish = now - Y.published.at >= (isChanged ? PUBLISH_GAP_MS : PUBLISH_MS)
  const isSoon = await $.fs.exists(soonPath())
  if (isSoon) await $.fs.remove(soonPath())
  const isPull = isSoon || now - Y.pulledAt >= SYNC_MS
  if (!isPublish && !isPull) return
  Y.isCycling = true
  void withLock($, async held => {
    // Sous le verrou, le bail doit être encore le sien : une autre session a pu le prendre.
    if ((await readJson($, leasePath()))?.sid !== S.sid) return []
    const steps: [boolean, () => Promise<void>][] = [
      [isPublish, () => publish($, snapshot, held, now)],
      [isPull, () => pullSessions($, held, now)],
      [isPull, () => sweepQueue($, now)],
      [isPull, () => pullDelivery($, held, now)],
      [isPull, () => pullMail($, held, now)],
      [isPull, () => pullPerson($, held)],
      [isPull, () => pullTasks($, held, now)],
      [isPull, () => syncTexts($, held, now)],
      [isPull, () => pullReservations($, held)],
    ]
    const failures: unknown[] = []
    for (const [isDue, step] of steps) {
      if (!isDue) continue
      try {
        await step()
      } catch (err) {
        failures.push(err)
        // Plus de réseau, l'accès refusé ou le cycle arrêté : les étapes suivantes échoueraient pareil.
        if (err instanceof Stop || (err instanceof Unreachable && (err.isNoAnswer || err instanceof Refused))) break
      }
    }
    if (isPull) Y.pulledAt = now
    return failures
  }, true)
    .then(failures => (failures === undefined ? undefined : failures.length ? trouble($, failures, now) : recovered($)))
    .catch((err: any) => trouble($, [err], now))
    .catch((err: any) => $.ui.toast(`yah : journal d'erreurs inaccessible (${clip(err?.message ?? err, DETAIL_MAX)})`))
    .finally(() => { Y.isCycling = false })
}

// ---------- Sessions ----------

function time(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null
}

// Une inscription du registre, sous la forme de yah (rien d'autre : ni chemins ni fenêtres).
// Un nom ou un groupe que yah refuserait est omis : un seul ferait refuser toute la liste.
// Une session perdue (sans battement, sans fermeture) est donnée fermée à son dernier battement.
function sessionOf(entry: Entry, now: number, machine: string) {
  const isOpen = isAlive(entry, now)
  const waiting = isOpen && isWaiting(entry, now) ? entry.waiting! : null
  const short = (value: string | undefined) => (value && SHORT.test(value) ? value : null)
  return {
    sid: entry.sid,
    role: short(entry.role),
    name: short(entry.name),
    group: entry.group && GROUP.test(entry.group) ? entry.group : null,
    state: waiting ? 'waiting' : isOpen && entry.busy ? 'working' : 'idle',
    waiting,
    // Depuis quand elle est dans cet état : l'attente depuis sa question ou la fin du tour, sinon le
    // début (au travail) ou la fin (au repos) du dernier tour ; null : fermée, ou inconnu.
    stateAt: !isOpen ? null : time(waiting ? entry.waitingSince : entry.busyAt) ?? null,
    closedAt: time(entry.closedAt) ?? (isOpen ? null : Math.round(entry.at)),
    at: Math.round(entry.at),
    typedAt: time(entry.typedAt),
    // Affichée chez la personne (onglet tmux attaché, fenêtre kitty) ; absent : inconnu, ou fermée.
    visible: isOpen && typeof entry.term?.visible === 'boolean' ? entry.term.visible : undefined,
    // Sur quelles machines de rendu ; absent : fermée, ou hors d'un terminal connu.
    renders: isOpen ? rendersOf(entry.term, machine) : undefined,
    // Comment la rejoindre sur sa machine ; null : fermée, ou hors d'un terminal connu.
    terminal: isOpen ? joinOf(entry.term?.join) : null,
    // La version du mod qu'elle a chargée ; null : fermée, ou un mod d'avant la 0.69.0.
    mod: isOpen && typeof entry.mod === 'string' && MOD_VERSION.test(entry.mod) ? entry.mod : null,
  }
}

// Les machines de rendu d'une session ouverte : dans tmux, celles de ses clients attachés (« ? » pour un
// client sans YAH_RENDU), rendues par l'adaptateur ; hors tmux, sa propre machine quand sa fenêtre existe.
// undefined : l'adaptateur ne la situe pas. Un nom hors de la forme d'une machine devient « ? ».
export function rendersOf(term: Place | undefined, machine: string): string[] | undefined {
  if (!term?.join) return undefined
  if (term.join.kind !== 'tmux') return term.visible ? [machine] : []
  if (!Array.isArray(term.renders)) return undefined
  return [...new Set(term.renders.map(one => (typeof one === 'string' && MACHINE.test(one) ? one : '?')))].slice(0, MAX_RENDERS)
}

// Ce que l'adaptateur de terminal a rendu, cru dans sa forme seulement.
function joinOf(join: any): Join | null {
  if (join?.kind === 'tmux' && typeof join.session === 'string' && join.session.length >= 1 && join.session.length <= 80) return { kind: 'tmux', session: join.session }
  if (join?.kind === 'kitty' && typeof join.listen === 'string' && /^(unix|tcp):[\x21-\x7e]{1,250}$/.test(join.listen) && Number.isSafeInteger(join.window) && join.window >= 1) {
    return { kind: 'kitty', listen: join.listen, window: join.window }
  }
  return null
}

// Le dossier de travail d'une session, pour la reprendre (claude --resume <sid>, dans ce dossier) :
// absolu, sans caractère de contrôle ; celui d'une session fermée, seulement s'il existe encore.
async function cwdOf($: any, entry: Entry, isOpen: boolean): Promise<string | undefined> {
  const cwd = entry.cwd
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.length > CWD_MAX || /[\u0000-\u001f\u007f]/.test(cwd)) return undefined
  if (!isOpen && !(await $.fs.exists(cwd))) return undefined
  return cwd
}

// La liste de la machine, ouvertes d'abord, MAX_SESSIONS au plus, dont toujours la dernière session
// fermée de chaque rôle (la page « équipe » de yah propose de la reprendre) ; une inscription sans
// battement (at) lisible est omise. Chacune avec les lettres qui l'attendent (inbox), et ses tâches (tasks,
// doing) : celles d'un rôle ne vont qu'à la plus récente des sessions qui l'ont tenu.
// sig : ce qui la change, hors du battement des sessions ouvertes, qui bouge sans cesse.
async function snapshotOf($: any, now: number) {
  const order = (a: { session: { closedAt: number | null; at: number } }, b: typeof a) =>
    (Number(a.session.closedAt !== null) - Number(b.session.closedAt !== null)) || b.session.at - a.session.at
  const sorted = (await entries($))
    .filter(one => typeof one.sid === 'string' && SID.test(one.sid) && time(one.at) !== null)
    .map(entry => ({ entry, session: sessionOf(entry, now, Y.config!.machine) }))
    .sort(order)
  const lastClosed = new Map<string, (typeof sorted)[number]>()
  for (const one of sorted) {
    if (one.session.closedAt === null || !one.entry.role) continue
    const known = lastClosed.get(key(one.entry.role))
    if (!known || one.session.closedAt > known.session.closedAt!) lastClosed.set(key(one.entry.role), one)
  }
  const kept = new Set(lastClosed.values())
  const listed = [...sorted.filter(one => one.session.closedAt === null), ...kept, ...sorted.filter(one => one.session.closedAt !== null && !kept.has(one))]
    .slice(0, MAX_SESSIONS)
    .sort(order)
  const boxes = await inboxCounts($)
  const held = new Set<string>()
  const sessions = []
  for (const { entry, session } of listed) {
    const isHolder = !entry.role || !held.has(key(entry.role))
    if (entry.role) held.add(key(entry.role))
    const load = isHolder ? await taskLoad($, entry.role, entry.sid).catch(async (err: any) => {
      await logOnce($, `yah : tâches de ${entry.role ?? entry.sid} illisibles, pas publiées : ${err?.message ?? err}`)
      return undefined
    }) : undefined
    const cwd = await cwdOf($, entry, session.closedAt === null)
    sessions.push({
      ...session,
      ...(cwd ? { cwd } : {}),
      inbox: Math.min(boxes.get(entry.sid) ?? 0, MAX_INBOX),
      ...(load ? { tasks: clampCounts(load.tasks) } : {}),
      ...(load?.doing.length ? { doing: load.doing } : {}),
    })
  }
  // La version tirée sur la machine : celle de son disque.
  const { version: mod } = await diskMod($)
  const sig = JSON.stringify({ mod, sessions: sessions.map(one => ({ ...one, at: one.closedAt === null ? 0 : one.at })) })
  return { mod, sessions, sig }
}

function clampCounts(tasks: TaskCounts): TaskCounts {
  const one = (n: number) => Math.min(Math.max(0, Math.trunc(n)), MAX_TASKS)
  return { in_progress: one(tasks.in_progress), pending: one(tasks.pending), to_you: one(tasks.to_you) }
}

// Les lettres qui attendent dans la boîte de chaque session de la machine (inbox/<sid>), recomptées
// seulement quand une boîte change.
const boxCounts = new Map<string, { mtimeMs: number; count: number }>()
async function inboxCounts($: any): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  const dir = `${S.base}/inbox`
  if (!(await $.fs.exists(dir))) return counts
  for (const one of await $.fs.list(dir)) {
    if (one.kind !== 'dir' || !SID.test(one.name)) continue
    const known = boxCounts.get(one.name)
    let count = known?.count ?? 0
    if (!known || known.mtimeMs !== one.mtimeMs) {
      const files = await $.fs.list(`${dir}/${one.name}`).catch(() => [])
      count = files.filter((file: any) => file.kind === 'file' && file.name.endsWith('.json')).length
      boxCounts.set(one.name, { mtimeMs: one.mtimeMs, count })
    }
    if (count) counts.set(one.name, count)
  }
  return counts
}

async function publish($: any, snapshot: { mod: string; sessions: unknown[]; sig: string }, held: Held, now: number) {
  const reply = await call($, 'PUT', `/machines/${Y.config!.machine}/sessions`, { body: { mod: snapshot.mod, sessions: snapshot.sessions }, isWrite: true, held })
  if (reply.status !== 200) throw new Error(`publication des sessions refusée (${reply.status}) : ${detailOf(reply)}`)
  Y.published = { sig: snapshot.sig, at: now }
}

function sessionsPath() {
  return `${dir()}/sessions.json`
}

// La plus haute version du mod tirée sur une autre machine, selon la relève ; undefined si aucune ne
// la publie (yah absent, ou des mods d'avant la 0.69.0).
export async function publishedMod($: any): Promise<{ version: string; machine: string } | undefined> {
  if (!Y.config) return undefined
  const cache = await readJson($, sessionsPath())
  if (cache?.source !== source() || !Array.isArray(cache.machines)) return undefined
  let best: { version: string; machine: string } | undefined
  for (const one of cache.machines) {
    if (typeof one?.machine !== 'string' || typeof one.mod !== 'string' || !MOD_VERSION.test(one.mod)) continue
    if (!best || isNewer(one.mod, best.version)) best = { version: one.mod, machine: one.machine }
  }
  return best
}

// Les sessions des autres machines, gardées dans yah/sessions.json pour toutes les sessions d'ici.
async function pullSessions($: any, held: Held, now: number) {
  const cached = await readJson($, sessionsPath())
  const cache = cached?.source === source() ? cached : undefined
  const isFull = !cache || !Number.isSafeInteger(cache.seq) || now - (cache.fullAt ?? 0) >= FULL_MS
  const reply = await call($, 'GET', `/sessions?since=${isFull ? 0 : cache.seq}`, { held })
  if (reply.status === 304) return
  const { seq, machines } = reply.body ?? {}
  if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(machines)) {
    throw new Error(`GET /sessions : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  }
  const others = machines.filter((one: any) => one?.machine !== Y.config!.machine)
  await writeAtomic($, sessionsPath(), JSON.stringify({ source: source(), seq, fullAt: isFull ? now : cache.fullAt, machines: others }))
}

// Les sessions des autres machines selon yah, sous la forme du registre, crues dans leur forme
// seulement (saneRemote). Ouverte : yah le dit, et sa machine a publié depuis moins de 5 min ;
// son battement (at) est alors maintenant, pour que isAlive la voie ouverte.
// isLive : relues dans yah à l'instant, et non dans la relève de la session du bail, qui peut avoir
// 30 s de retard (une prise de rôle ne doit pas buter sur une session fermée entre-temps) ; yah
// injoignable : la relève.
export async function yahRemoteEntries($: any, isLive = false): Promise<Entry[]> {
  if (!Y.config) return []
  let machines: any[] | undefined
  if (isLive && (await yahState($)) === 'ready') {
    try {
      const reply = await call($, 'GET', '/sessions?since=0')
      if (reply.status !== 200 || !Array.isArray(reply.body?.machines)) throw new Error(`GET /sessions : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
      machines = reply.body.machines.filter((one: any) => one?.machine !== Y.config!.machine)
    } catch (err: any) {
      if (!(err instanceof Unreachable)) throw err
    }
  }
  if (!machines) {
    const cache = await readJson($, sessionsPath())
    if (cache?.source !== source() || !Array.isArray(cache.machines)) return []
    machines = cache.machines
  }
  const now = await $.clock.now()
  const found: { machine: string; entry: any }[] = []
  for (const snap of machines!) {
    if (typeof snap?.machine !== 'string' || !Array.isArray(snap.sessions)) continue
    const isFresh = typeof snap.published_at === 'number' && now - snap.published_at < MACHINE_STALE_MS
    for (const one of snap.sessions) {
      if (!one || typeof one !== 'object') continue
      const isOpen = isFresh && one.open === true && one.closedAt == null
      found.push({
        machine: snap.machine,
        entry: {
          sid: one.sid, role: one.role ?? undefined, name: one.name ?? undefined,
          group: typeof one.group === 'string' && GROUP.test(one.group) ? one.group : undefined,
          cwd: '', profile: '', transcript: '', busy: one.state === 'working',
          waiting: one.waiting === 'question' || one.waiting === 'reply' ? one.waiting : undefined,
          closedAt: one.closedAt ?? undefined, typedAt: one.typedAt ?? undefined,
          at: isOpen ? now : one.at,
          ...loadOf(one),
        },
      })
    }
  }
  return saneRemote($, found)
}

// Les lettres et les tâches qu'une autre machine publie pour une session, crues dans leur forme seulement.
function loadOf(one: any): Pick<Entry, 'inbox' | 'tasks' | 'doing'> {
  const isCount = (value: unknown, max: number) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max
  const tasks = one.tasks
  const isTasks = !!tasks && typeof tasks === 'object' && (['in_progress', 'pending', 'to_you'] as const).every(name => isCount(tasks[name], MAX_TASKS))
  const doing = Array.isArray(one.doing) && one.doing.length <= DOING_MAX &&
    one.doing.every((text: unknown) => typeof text === 'string' && text.length >= 1 && text.length <= DOING_LENGTH && plainText(text) === text && !text.includes('\n'))
    ? one.doing as string[] : undefined
  return {
    ...(isCount(one.inbox, MAX_INBOX) ? { inbox: one.inbox } : {}),
    ...(isTasks ? { tasks: { in_progress: tasks.in_progress, pending: tasks.pending, to_you: tasks.to_you } } : {}),
    ...(doing?.length ? { doing } : {}),
  }
}

// ---------- Groupes réservés ----------
// Un groupe peut être réservé à une machine (décision de la personne du 19/12/2026) : yah refuse
// alors tout ce qui part, d'une autre machine, sous un de ses rôles, et ne remet une lettre pour un de
// ses rôles qu'à la machine réservée. Le mod n'en prend pas le rôle ailleurs (roles.ts) et ne remet
// jamais en local une lettre pour un tel rôle (mail.ts). La liste est relevée avec le reste, dans
// yah/reservations.json ; sans client, aucune réservation n'est connue (ni rôles ni courrier de yah).

function reservationsPath() {
  return `${dir()}/reservations.json`
}

async function pullReservations($: any, held: Held) {
  const reply = await call($, 'GET', '/reservations', { held })
  const list = reply.body?.reservations
  if (reply.status !== 200 || !Array.isArray(list) || !list.every((one: any) => typeof one?.group === 'string' && GROUP.test(one.group) && typeof one?.machine === 'string' && MACHINE.test(one.machine))) {
    throw new Error(`GET /reservations : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  }
  await writeAtomic($, reservationsPath(), JSON.stringify({ source: source(), reservations: list.map((one: any) => ({ group: one.group, machine: one.machine })) }))
}

// Les groupes réservés à une autre machine que celle-ci, groupe → machine. Le cache d'un autre serveur
// ou d'une autre machine ne vaut pas ; client refusé, le dernier relevé vaut encore.
async function reservedAway($: any): Promise<Map<string, string>> {
  const away = new Map<string, string>()
  if ((await yahState($)) === 'absent') return away
  const cache = await readJson($, reservationsPath())
  if (!Array.isArray(cache?.reservations) || (Y.config && cache.source !== source())) return away
  const here = Y.config?.machine ?? (typeof cache.source === 'string' ? cache.source.split('|').pop() : undefined)
  for (const one of cache.reservations) {
    if (typeof one?.group === 'string' && typeof one?.machine === 'string' && one.machine !== here) away.set(one.group, one.machine)
  }
  return away
}

// La machine à laquelle ce groupe est réservé, si ce n'est pas celle-ci ; undefined sinon.
export async function reservedElsewhere($: any, group: string | undefined): Promise<string | undefined> {
  if (!group || group === TRANSVERSE) return undefined
  return (await reservedAway($)).get(group)
}

// La machine à laquelle ce rôle est réservé, si ce n'est pas celle-ci. Comme yah : le groupe de sa
// fiche l'emporte ; sans fiche, le rôle est réservé dès que l'arbre d'un groupe réservé le nomme,
// que ce groupe soit adopté ici ou non. Un arbre illisible lève une erreur : on ne sait pas trancher.
export async function roleReservedElsewhere($: any, name: string, ficheGroup: string | undefined): Promise<string | undefined> {
  if (ficheGroup !== undefined) return reservedElsewhere($, ficheGroup)
  const away = await reservedAway($)
  if (!away.size) return undefined
  const docs = (await readTexts($))?.docs ?? {}
  for (const [group, machine] of away) {
    const doc = docs[docId(group, 'description')]
    if (!doc || doc.deleted) continue
    const tree = parseGroup(group, addressOf(group, 'description'), doc.body)
    if (tree.members.some(member => key(member) === key(name))) return machine
  }
  return undefined
}

// ---------- Courrier ----------

// yah garde une Idempotency-Key 7 jours : au-delà, un message de la file n'est plus renvoyé.
const QUEUE_MS = 7 * 24 * 3600_000
const SUBJECT_MAX = 120
// L'adresse de la personne, et l'expéditrice de ce qu'elle écrit.
export const PERSON = 'personne'
const CHANNELS = ['session', 'page', 'bandeau', 'connecteur']
const DELIVERIES: Delivery[] = ['remis', 'annonce', 'pause']
// Ce que yah garde de l'état des messages adressés à la personne, au plus.
const PERSON_KEPT = 5000

// Le corps de POST /mail (README de yah, « Messages »).
export type Outgoing = { kind: MailKind; subject: string; to?: string; text?: string; options?: string[]; replyTo?: number; choice?: number; about?: string }
// Un message en attente de yah : sa clé, son corps, la session qui l'a écrit, et la tâche du bandeau
// qu'il faut relier à son numéro une fois parti.
export type Queued = { key: string; body: Outgoing & { fromName?: string }; at: number; sid: string; where: string; link?: Link }

// La file d'une session vit dans son propre état (le seul atome hors de register.tsx), qu'aucune autre
// session n'atteint, et qui survit au rechargement du mod : seule la session qui a écrit un message le
// renvoie, et à son nom. Le fichier de la file n'en est que le reflet, pour la ligne sous l'invite et
// pour dire ce qu'une session fermée laisse.
const outbox = atom({ plugin: 'collab', key: 'outbox' } as const, [] as Queued[], { shape: 'outbox-1' })

// Ce que la session n'a pas pu écrire depuis que yah est passé aux fils, hors des lettres (gardées dans
// sa file) : les réponses et fermetures de la personne dans le bandeau, qui ne passent jamais par la
// file (elles ne partent qu'en son nom), et les gestes de la session sur un message (lu, fermé,
// retiré). Gardés dans l'état de la session, qu'aucune autre n'atteint ; le mod des fils les vide sur
// les nouvelles routes, une réponse de la personne seulement si sa question est encore ouverte.
export type Kept = { key: string; at: number; sid: string } & (
  | { kind: 'answer'; body: Outgoing; channel: 'bandeau' }
  | { kind: 'gesture'; id: number; gesture: 'read' | 'close' | 'withdraw'; channel?: 'bandeau' })
const kept = atom({ plugin: 'collab', key: 'kept' } as const, [] as Kept[], { shape: 'kept-1' })

type KeptItem = { kind: 'answer'; body: Outgoing; channel: 'bandeau' } | { kind: 'gesture'; id: number; gesture: 'read' | 'close' | 'withdraw'; channel?: 'bandeau' }
async function keepOne($: any, item: KeptItem) {
  const one = { ...item, key: crypto.randomUUID(), at: await $.clock.now(), sid: S.sid } as Kept
  await update($, kept, (list: Kept[]) => [...list, one])
  // Son reflet dans la file de la machine (jamais envoyé d'ici) : si la session se ferme avant le mod des
  // fils, la session du bail dit ce qui est perdu, avec son destinataire et son sujet, pour le refaire.
  const where = one.kind === 'answer' ? `la question n° ${one.body.replyTo} (réponse de la personne dans le bandeau)` : `le message n° ${one.id}`
  const subject = one.kind === 'answer' ? one.body.subject : `geste « ${one.gesture} »${one.channel ? ' de la personne' : ''}`
  const reflection = { key: one.key, at: one.at, sid: one.sid, where, body: { subject } }
  await writeAtomic($, `${queueDir()}/${one.at}-${one.key}.json`, JSON.stringify(reflection))
}

// La réponse ou la fermeture de la personne dans le bandeau, gardée sans rien envoyer : sa question n'a
// pas pu être vérifiée chez yah (passé aux fils) ; le mod des fils la vérifie avant de la vider.
export async function keepBand($: any, mail: number, body: Outgoing | undefined) {
  await keepOne($, body ? { kind: 'answer', body, channel: 'bandeau' } : { kind: 'gesture', id: mail, gesture: 'close', channel: 'bandeau' })
}

// yah refuse-t-il les anciennes routes (route_moved) ? Lu par les textes rendus à la session.
export function yahMoved(): boolean {
  return Y.moved > 0
}

// Ce que la session garde pour le mod des fils : ses lettres en file, les réponses de la personne, ses gestes.
export async function keptCounts($: any): Promise<{ letters: number; answers: number; gestures: number }> {
  const held: Kept[] = await read($, kept)
  return {
    letters: (await read($, outbox)).length,
    answers: held.filter(one => one.kind === 'answer').length,
    gestures: held.filter(one => one.kind === 'gesture').length,
  }
}

// Le texte rendu à la session pour ce qui est gardé.
export function keptText(what: string) {
  return `yah est passé aux fils et ce mod attend sa mise à jour : ${what} est gardé sur le poste et partira avec elle, par les nouvelles routes, sans doublon. Rien à refaire ; la ligne sous l'invite compte ce qui attend.`
}

function queuedPath(one: Queued) {
  return `${queueDir()}/${one.at}-${one.key}.json`
}

async function forget($: any, one: Queued) {
  await update($, outbox, (list: Queued[]) => list.filter(item => item.key !== one.key))
  await $.fs.remove(queuedPath(one)).catch(() => undefined)
}

// Une question ou une information partie de la file, reliée à sa tâche du bandeau ; close entre-temps
// (la personne a répondu dans le bandeau, ou la session l'a retirée), elle est retirée dans yah aussitôt,
// pour ne pas attendre sur /boite une seconde réponse.
async function linkQueued($: any, one: Queued, id: number) {
  if (await linkMail($, one.link!, id)) return
  const reply = await call($, 'POST', `/mail/${id}/withdraw`, { isWrite: true, isForbiddenAnswer: true })
  if (reply.status !== 200) await logOnce($, `yah : message ${id}, clos ici avant de partir, non retiré (${reply.status}) : ${detailOf(reply)}`)
}

function queueDir() {
  return `${dir()}/file`
}

function outgoingRefusal(body: Outgoing): string | undefined {
  if (!body.subject.trim() || /[\n\r]/.test(body.subject)) return 'il faut un sujet, sur une ligne'
  if ([...body.subject].length > SUBJECT_MAX) return `sujet de ${[...body.subject].length} caractères, ${SUBJECT_MAX} au plus`
  const bytes = utf8Length(body.text ?? '')
  if (bytes > MAX_TEXT) return `texte de ${bytes} octets UTF-8, yah en prend ${MAX_TEXT} au plus`
  return undefined
}

// Envoie un message de cette session (ou de la personne, channel « bandeau ») ; rend la réponse de yah
// (201 : {id, to}), ou undefined s'il attend dans la file : yah injoignable, ou la réponse perdue (yah
// l'a peut-être reçu ; renvoyé sous la même clé, il n'est pas doublé). Un refus de yah lève une erreur.
export async function yahSend($: any, body: Outgoing, where: string, extra: { channel?: 'bandeau'; link?: Link } = {}): Promise<any | undefined> {
  if ((await yahState($)) !== 'ready') throw new Error(`Message pour ${where} non envoyé : ${Y.told || `pas de client yah (${configPath()}) : tout le courrier passe par yah.`} Rien n'est parti.`)
  const refusal = outgoingRefusal(body)
  if (refusal) throw new Error(`Message pour ${where} non envoyé : ${refusal}. Rien n'est parti.`)
  const fromName = !extra.channel && S.name && SHORT.test(S.name) && key(S.name) !== PERSON ? S.name : undefined
  const queued: Queued = {
    key: crypto.randomUUID(), body: { ...body, ...(fromName ? { fromName } : {}) }, at: await $.clock.now(),
    sid: S.sid, where, ...(extra.link ? { link: extra.link } : {}),
  }
  let reply: Reply
  try {
    if (Y.moved) throw new Moved('yah est passé aux fils')
    reply = await call($, 'POST', '/mail', { body: queued.body, headers: { 'Idempotency-Key': queued.key }, isWrite: true, channel: extra.channel, isForbiddenAnswer: true })
  } catch (err: any) {
    // Le geste de la personne dans le bandeau ne passe jamais par la file : un fichier de la file
    // déposé par une session ne doit pas pouvoir partir en son nom. yah passé aux fils, il est gardé à part.
    if (err instanceof Moved && extra.channel) {
      await keepOne($, { kind: 'answer', body: queued.body, channel: extra.channel })
      return undefined
    }
    if (!(err instanceof Unreachable || err instanceof Moved) || extra.channel) throw err
    await update($, outbox, (list: Queued[]) => [...list, queued])
    await writeAtomic($, queuedPath(queued), JSON.stringify(queued))
    await logLine($, `yah : message pour ${where} mis en file (${clip(err.message, DETAIL_MAX)})`)
    return undefined
  }
  if (reply.status !== 201 || !Number.isSafeInteger(reply.body?.id)) throw new Error(`Message pour ${where} refusé par yah (${reply.status}) : ${detailOf(reply)}. Rien n'est parti.`)
  if (extra.link && !(await linkMail($, extra.link, reply.body.id))) {
    const withdrawn = await call($, 'POST', `/mail/${reply.body.id}/withdraw`, { isWrite: true, isForbiddenAnswer: true }).catch(() => undefined)
    if (withdrawn?.status !== 200) await logOnce($, `yah : message ${reply.body.id}, sa tâche close avant son départ, non retiré`)
  }
  return reply.body
}

// Un message vient de partir vers une session de cette machine : la session qui tient le bail relève
// la boîte à son prochain battement, sans attendre SYNC_MS.
function soonPath() {
  return `${dir()}/tot`
}

export async function yahSoon($: any) {
  await writeAtomic($, soonPath(), '')
}

// Les messages de la machine qui attendent yah (la ligne sous l'invite les compte).
export async function yahQueued($: any): Promise<number> {
  if (!S.base || !(await $.fs.exists(queueDir()))) return 0
  return (await $.fs.list(queueDir())).filter((one: any) => one.kind === 'file' && one.name.endsWith('.json')).length
}

// La file de la session, du plus ancien au plus récent : chaque message renvoyé sous sa clé, à son nom.
// Parti, ou refusé par yah (dit à la personne), il quitte la file ; resté QUEUE_MS, il est abandonné,
// et dit. yah injoignable : la suite au prochain battement.
export async function flushOwn($: any) {
  if (S.isOneShot) return
  const list = await read($, outbox)
  if (!list.length || Y.moved || (await yahState($)) !== 'ready') return
  const now = await $.clock.now()
  for (const one of [...list].sort((x, y) => x.at - y.at)) {
    if (now - one.at > QUEUE_MS) {
      await alert($, `message pour ${one.where} (« ${clip(one.body.subject, SUBJECT_MAX)} ») resté 7 jours dans la file sans joindre yah : abandonné, jamais parti.`)
      await forget($, one)
      continue
    }
    let reply: Reply
    try {
      reply = await call($, 'POST', '/mail', { body: one.body, headers: { 'Idempotency-Key': one.key }, isWrite: true, isForbiddenAnswer: true })
    } catch (err: any) {
      if (err instanceof Unreachable || err instanceof Moved) return
      throw err
    }
    if (reply.status === 201 && Number.isSafeInteger(reply.body?.id)) {
      if (one.link) await linkQueued($, one, reply.body.id)
    } else {
      await alert($, `message pour ${one.where} (« ${clip(one.body.subject, SUBJECT_MAX)} ») refusé par yah au renvoi (${reply.status}) : ${detailOf(reply)} ; retiré de la file, jamais parti.`)
    }
    await forget($, one)
  }
}

// Les reflets de la file sur le poste : ce qu'une session fermée laisse ne partira plus (sa file vivait
// dans son état) ; dit à la personne, puis retiré. Un fichier qui n'a pas la forme d'un reflet est mis
// de côté, et dit. Rien n'est jamais envoyé d'ici.
async function sweepQueue($: any, now: number) {
  if (!(await $.fs.exists(queueDir()))) return
  const names = (await $.fs.list(queueDir())).filter((one: any) => one.kind === 'file' && one.name.endsWith('.json')).map((one: any) => one.name).sort()
  for (const name of names) {
    const path = `${queueDir()}/${name}`
    const one: Queued | undefined = await readJson($, path)
    if (!one || typeof one.sid !== 'string' || !SID.test(one.sid) || typeof one.at !== 'number' || typeof one.body?.subject !== 'string') {
      await alert($, `fichier inattendu dans la file (${path}) : rien n'en part, mis de côté.`)
      await $.process.run(['mv', '-f', path, `${path}.illisible`])
      continue
    }
    const owner = await readEntry($, one.sid)
    const isLeft = !owner || !isAlive(owner, now) || now - one.at > QUEUE_MS + SYNC_MS * 10
    if (!isLeft) continue
    await alert($, `message pour ${clip(one.where, 120)} (« ${clip(one.body.subject, SUBJECT_MAX)} ») resté en file quand sa session s'est fermée, sans joindre yah : jamais parti.`)
    await $.fs.remove(path)
  }
}

// Un geste de la session sur un message : lu (la destinataire), fermé, retiré (l'expéditrice) ;
// channel « bandeau » : la personne ferme ce qui lui est adressé. Un refus de yah lève une erreur.
// Rend false quand yah est passé aux fils : le geste est gardé pour le mod des fils.
export async function yahGesture($: any, id: number, gesture: 'read' | 'close' | 'withdraw', channel?: 'bandeau'): Promise<boolean> {
  if ((await yahState($)) !== 'ready') throw new Error(`pas de client yah : ${Y.told || 'coupé'}`)
  if (!Y.moved) {
    try {
      const reply = await call($, 'POST', `/mail/${id}/${gesture}`, { isWrite: true, channel, isForbiddenAnswer: true })
      if (reply.status !== 200) throw new Error(`yah refuse (${reply.status}) : ${detailOf(reply)}`)
      return true
    } catch (err: any) {
      if (!(err instanceof Moved)) throw err
    }
  }
  await keepOne($, { kind: 'gesture', id, gesture, ...(channel ? { channel } : {}) })
  return false
}

// Un message, tel que yah le montre à cette session (l'expéditrice, la destinataire, ou tout poste
// pour ce qui est adressé à la personne) ; un refus lève une erreur.
export async function yahMessage($: any, id: number): Promise<any> {
  if ((await yahState($)) !== 'ready') throw new Error(`pas de client yah : ${Y.told || 'coupé'}`)
  if (Y.moved) throw new Moved(`message ${id} : yah est passé aux fils`)
  const reply = await call($, 'GET', `/mail/${id}`, { isSession: true, isForbiddenAnswer: true })
  if (reply.status !== 200 || reply.body?.id !== id) throw new Error(`yah ne montre pas le message ${id} (${reply.status}) : ${detailOf(reply)}`)
  return reply.body
}

// Une lettre de la boîte, telle que yah la montre à cette session ; undefined s'il ne la lui montre pas
// (403, 404) ; yah injoignable ou une autre réponse : une erreur (la lettre attend).
export async function yahShown($: any, id: number): Promise<any | undefined> {
  if ((await yahState($)) !== 'ready') throw new Error(`pas de client yah : ${Y.told || 'coupé'}`)
  if (Y.moved) throw new Moved(`lettre ${id} : yah est passé aux fils`)
  const reply = await call($, 'GET', `/mail/${id}`, { isSession: true, isForbiddenAnswer: true })
  if (reply.status === 403 || reply.status === 404) return undefined
  if (reply.status !== 200 || reply.body?.id !== id) throw new Error(`yah ne montre pas le message ${id} (${reply.status}) : ${detailOf(reply)}`)
  return reply.body
}

// Lu : sans attendre, et sans rien retenir si yah ne répond pas (l'état « lu » n'est qu'un repère).
export function yahRead($: any, ids: number[]) {
  for (const id of ids) {
    void yahGesture($, id, 'read').catch((err: any) => logOnce($, `yah : message ${id} non marqué lu (${clip(err?.message ?? err, DETAIL_MAX)})`))
  }
}

function mailPath() {
  return `${dir()}/mail.json`
}

const isOptional = (value: unknown, test: (one: any) => boolean) => value === undefined || value === null || test(value)

// Pourquoi un message relevé est rejeté ; undefined s'il a la forme attendue. La machine et le canal
// viennent de yah (du jeton ou d'Access) ; la taille, comme yah la mesure : les octets UTF-8 du texte.
function letterRefusal(raw: any): string | undefined {
  if (!raw || typeof raw !== 'object') return 'pas un message'
  if (typeof raw.to?.sid !== 'string' || !SID.test(raw.to.sid)) return 'destinataire qui n\'est pas un identifiant de session'
  if (typeof raw.text !== 'string') return 'pas de texte'
  if (utf8Length(raw.text) > MAX_TEXT) return 'trop long'
  if (typeof raw.from !== 'string' || !SHORT.test(raw.from)) return 'expéditrice mal formée'
  if (!CHANNELS.includes(raw.channel)) return 'canal inconnu'
  if ((raw.from === PERSON) !== (raw.channel !== 'session')) return 'la personne ne s\'écrit que par la page, le bandeau ou le connecteur'
  if (raw.channel === 'session' && !isOptional(raw.fromName, one => typeof one === 'string' && SHORT.test(one))) return 'nom de session mal formé'
  if ((raw.channel === 'session' || raw.channel === 'bandeau') && !isOptional(raw.fromSid, one => typeof one === 'string' && SID.test(one))) return 'identifiant d\'expéditrice mal formé'
  if (!isOptional(raw.fromMachine, one => typeof one === 'string' && MACHINE.test(one))) return 'machine mal formée'
  if (raw.channel !== 'page' && raw.channel !== 'connecteur' && !raw.fromMachine) return 'machine absente'
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return 'date mal formée'
  if (!DELIVERIES.includes(raw.delivery)) return 'remise inconnue'
  if (raw.delivery === 'annonce' && (typeof raw.announceUntil !== 'number' || !Number.isFinite(raw.announceUntil))) return 'annonce sans échéance'
  // L'ancien format (sans kind), admis par yah le temps que les mods basculent : à retirer avec lui.
  if (raw.kind === undefined) return raw.text ? undefined : 'pas de texte'
  if (!MAIL_KINDS.includes(raw.kind)) return 'sorte inconnue'
  if (typeof raw.subject !== 'string' || !raw.subject || /[\n\r]/.test(raw.subject) || [...raw.subject].length > SUBJECT_MAX) return 'sujet mal formé'
  if (!isOptional(raw.replyTo, one => Number.isSafeInteger(one))) return 'réponse à un message mal désigné'
  if (raw.kind === 'reponse' && !Number.isSafeInteger(raw.replyTo)) return 'réponse sans le message auquel elle répond'
  if (!isOptional(raw.options, one => Array.isArray(one) && one.length <= 3 && one.every((option: unknown) => typeof option === 'string'))) return 'options mal formées'
  if (!isOptional(raw.choice, one => Number.isSafeInteger(one))) return 'choix mal formé'
  return undefined
}

// Un message de yah sous la forme d'une lettre de la boîte (le dépôt, et sa confirmation par mail.ts) :
// ses seuls champs connus, jamais un réveil.
export function letterOf(raw: any, now: number): Letter {
  const firstLine = clip(String(raw.text).split('\n').find((line: string) => line.trim()) ?? '', SUBJECT_MAX)
  return {
    id: raw.id, kind: raw.kind ?? 'info', subject: raw.subject ?? firstLine, text: raw.text, at: raw.at,
    from: raw.from, channel: raw.channel, delivery: raw.delivery, collectedAt: now,
    // L'identifiant et le nom d'une session ; pas ceux de la personne (son compte Access, sur /boite).
    ...(raw.channel !== 'page' && raw.channel !== 'connecteur' && raw.fromSid ? { fromSid: raw.fromSid } : {}),
    ...(raw.channel === 'session' && raw.fromName ? { fromName: raw.fromName } : {}),
    ...(raw.fromMachine ? { fromMachine: raw.fromMachine } : {}),
    ...(raw.delivery === 'annonce' ? { announceUntil: raw.announceUntil } : {}),
    ...(Number.isSafeInteger(raw.replyTo) ? { replyTo: raw.replyTo } : {}),
    ...(Array.isArray(raw.options) ? { options: raw.options } : {}),
    ...(Number.isSafeInteger(raw.choice) ? { choice: raw.choice } : {}),
  }
}

// Dans la boîte de la destinataire. Le nom vient de son numéro dans yah : un message relevé deux fois
// retombe sur le même fichier.
async function deposit($: any, raw: any, now: number) {
  await writeAtomic($, `${inboxDir(raw.to.sid)}/${raw.id}.json`, JSON.stringify(letterOf(raw, now)))
}

// Un message qui n'a pas la forme attendue : gardé tel quel dans yah/quarantaine, jamais remis, et
// dit ; acquitté ensuite.
async function quarantine($: any, raw: any, refusal: string) {
  const path = `${dir()}/quarantaine/${raw.id}.json`
  await writeAtomic($, path, JSON.stringify(raw))
  await alert($, `message ${raw.id} de « ${clip(raw?.from, 80)} » sur ${clip(raw?.fromMachine, 63)} refusé (${refusal}) : non remis, gardé dans ${path}.`)
}

async function readMailState($: any, now: number): Promise<MailState> {
  const saved = await readJson($, mailPath())
  const isSane = saved?.source === source() && Number.isSafeInteger(saved.since) && typeof saved.fullAt === 'number' &&
    Array.isArray(saved.delivered) && saved.delivered.every((one: any) => Array.isArray(one) && Number.isSafeInteger(one[0]) && typeof one[1] === 'number')
  const state: MailState = isSane ? saved : { source: source(), since: 0, fullAt: 0, delivered: [] }
  // Un message déposé n'est redonné que si son acquittement s'est perdu : 7 jours suffisent.
  state.delivered = state.delivered.filter(([, at]) => now - at < DELIVERED_MS)
  return state
}

// La boîte de la machine, page par page (PAGE messages, 2 Mio au plus) : chaque message déposé ici (ou
// mis en quarantaine), noté par son numéro, puis la page acquittée. Un message noté et relevé de
// nouveau (acquittement perdu) n'est pas redonné. Les pages se suivent par seq (after) ; le repère
// (since, pour le 304) ne change qu'à la dernière page.
async function pullMail($: any, held: Held, now: number) {
  const state = await readMailState($, now)
  const isFull = now - state.fullAt >= FULL_MS
  const delivered = new Map(state.delivered)
  const save = () => writeAtomic($, mailPath(), JSON.stringify({ ...state, delivered: [...delivered] }))
  const box = `/machines/${Y.config!.machine}/mail`
  let after = 0
  for (;;) {
    const reply = await call($, 'GET', `${box}?${after ? `after=${after}` : `since=${isFull ? 0 : state.since}`}&limit=${PAGE}`, { held })
    if (reply.status === 304) break
    const { seq, letters, more } = reply.body ?? {}
    if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(letters)) {
      throw new Error(`relève du courrier : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
    }
    const done: number[] = []
    let last = after
    for (const raw of letters) {
      if (!Number.isSafeInteger(raw?.id) || !Number.isSafeInteger(raw?.seq) || raw.seq <= after) {
        await logOnce($, `yah : message sans numéro valable, laissé dans yah : ${clip(JSON.stringify(raw), DETAIL_MAX)}`)
        continue
      }
      if (!delivered.has(raw.id)) {
        const refusal = letterRefusal(raw)
        // Fermé ou retiré avant d'être relevé : sans objet, acquitté sans être remis.
        if (refusal) await quarantine($, raw, refusal)
        else if (raw.state !== 'fermé' && raw.state !== 'retiré') await deposit($, raw, now)
        delivered.set(raw.id, now)
        await save()
      }
      done.push(raw.id)
      last = Math.max(last, raw.seq)
    }
    for (let at = 0; at < done.length; at += 1000) {
      const ack = await call($, 'POST', `${box}/ack`, { body: { ids: done.slice(at, at + 1000) }, isWrite: true, held })
      if (ack.status !== 200) throw new Error(`acquittement du courrier refusé (${ack.status}) : ${detailOf(ack)}`)
    }
    for (const id of done) delivered.delete(id)
    if (more !== true || !done.length) {
      state.since = seq
      if (isFull) state.fullAt = now
      await save()
      break
    }
    after = last
    await save()
  }
}

// ---------- Tâches des rôles ----------
// La liste d'un rôle suit le rôle d'une machine à l'autre (README de yah, « Listes de tâches »). La
// session qui tient le rôle pousse sa liste dès qu'elle change (son battement, et sa fermeture) ; la
// session qui tient le bail de la machine relève les listes écrites ailleurs et les pose ici, sauf pour un
// rôle ouvert ici. Chaque écriture est conditionnelle (If-Match sur la version de la dernière liste
// échangée, If-None-Match pour la première) : une liste changée ailleurs entre-temps n'est jamais
// écrasée (412). Une seule machine tient un rôle : yah rend 409 à l'autre tant que la détentrice a une
// session ouverte de ce rôle.
// Ce qu'une machine sait d'un rôle : l'empreinte et la version de la dernière liste échangée avec yah
// (poussée ou posée), le refus de yah pour une liste (422, 403 : pas de nouvel essai avant un
// changement), et depuis quand un 409 dure.
// base : la dernière liste échangée avec yah, d'où part la fusion après un 412 (queues.ts, merge).
type RoleTasks = { hash: string; version?: number; refused?: string; conflictSince?: number; base?: TaskList }
// Un 409 juste après la fermeture du rôle ailleurs dure au plus un cycle de publication : dit au-delà.
const TASKS_CONFLICT_MS = 3 * 60_000
const CONTEXT_MAX = 4000

function roleTasksPath(role: string) {
  return `${dir()}/taches/${encodeURIComponent(key(role))}.json`
}

// Une version plus récente de la liste d'un rôle ouvert ici, écrite par une autre machine, vue par la
// relève de la session du bail : la session du rôle la relit à son battement libre.
function laterPath(role: string) {
  return `${dir()}/taches/${encodeURIComponent(key(role))}.plus-recente.json`
}

function tasksSyncPath() {
  return `${dir()}/taches.json`
}

// Les clés rangées : yah garde la liste en JSONB, qui ne garde pas l'ordre des clés.
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(name => [name, canonical(value[name])]))
  return value
}

// L'empreinte de la liste telle que yah la garde (même liste ici et dans yah : même empreinte).
function listHash(list: TaskList) {
  return hashOf(JSON.stringify(canonical(listForYah(list))))
}

// La liste telle que yah la prend : le texte d'avant une question borné à ce que yah admet (en
// caractères, sans couper un caractère en deux).
function listForYah(list: TaskList): TaskList {
  const bounded = (task: Task) => {
    if (!task.context) return task
    const chars = [...task.context]
    return chars.length > CONTEXT_MAX ? { ...task, context: chars.slice(0, CONTEXT_MAX).join('') } : task
  }
  return { next: list.next, tasks: list.tasks.map(bounded), now: list.now, later: list.later, ...(list.unseen ? { unseen: list.unseen } : {}) }
}

function isTaskList(list: any): list is TaskList {
  return Array.isArray(list?.tasks) && Number.isSafeInteger(list?.next)
}

// Met de côté la liste d'ici avant qu'une autre la remplace ; rend le chemin de la copie.
async function setTasksAside($: any, path: string): Promise<string> {
  const aside = `${path}.avant-${await $.clock.now()}`
  const moved = await $.process.run(['mv', '-f', path, aside])
  if (moved.exitCode !== 0) throw new Error(`${path} : mise de côté impossible (${moved.stderr.trim()}) ; rien n'est remplacé`)
  return aside
}

async function writeRoleTasks($: any, role: string, list: TaskList, version: number) {
  await writeAtomic($, tasksPath(`role-${key(role)}`), `${JSON.stringify(list, null, 2)}\n`)
  await writeAtomic($, roleTasksPath(role), JSON.stringify({ hash: listHash(list), version, base: list }))
}

type Remote = { version: number; list: TaskList; machine: string }

// Pose ici la liste de yah d'un rôle. seen : l'empreinte de la liste d'ici quand la décision a été
// prise (pas de fichier : celle d'une liste vide) ; elle a changé depuis : rien n'est posé (false), le
// passage suivant en décide de nouveau. isTurnFree : la session du rôle, qui ne pose rien pendant un tour. La liste
// d'ici porte des changements jamais échangés avec yah : elle est mise de côté, et la personne
// prévenue si elle a des tâches ouvertes ou avait été échangée (sinon, le journal).
async function layRoleTasks($: any, role: string, remote: Remote, known: RoleTasks, seen: string | undefined, isTurnFree: () => boolean): Promise<boolean> {
  const owner = `role-${key(role)}`
  const path = tasksPath(owner)
  const here = await readTasks($, owner)
  const hereHash = listHash(here)
  if (hereHash !== seen || !isTurnFree()) return false
  const aside = here.tasks.length && hereHash !== known.hash && hereHash !== listHash(remote.list) ? await setTasksAside($, path) : undefined
  await writeRoleTasks($, role, remote.list, remote.version)
  await $.fs.remove(laterPath(role)).catch(() => undefined)
  if (!aside) return true
  const isOpen = here.tasks.some(task => !['completed', 'dropped'].includes(task.status))
  const text = `tâches du rôle « ${role} » : celles de la machine ${clip(remote.machine, 63)} sont reprises ici ; celles d'ici, qui n'étaient pas dans yah, sont mises de côté dans ${aside}.`
  if (isOpen || known.hash) await alert($, text)
  else await logLine($, `yah : ${text}`)
  return true
}

// La liste du rôle dans yah ; undefined s'il n'en a pas.
async function remoteTasks($: any, role: string, held?: Held): Promise<Remote | undefined> {
  const reply = await call($, 'GET', `/roles/${encodeURIComponent(role)}/tasks`, { held })
  if (reply.status === 404) return undefined
  if (reply.status !== 200 || !Number.isSafeInteger(reply.body?.version) || !isTaskList(reply.body?.list)) {
    throw new Error(`tâches du rôle « ${role} » : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  }
  return { version: reply.body.version, list: normalize(reply.body.list), machine: String(reply.body.author?.machine ?? '') }
}

// La session du rôle : sa liste part dès qu'elle change, sous condition. Changée ailleurs entre-temps
// (412) : si celle d'ici n'a pas bougé depuis le dernier échange, ou n'a aucune tâche ouverte, celle
// de yah est posée ; sinon celle d'ici est mise de côté, celle de yah posée, et la personne prévenue.
// Rien n'est posé pendant un tour (la demande du tour en cours doit rester dans la liste) : au
// battement suivant. force : la fermeture de la session, qui pousse sans attendre.
export async function syncRoleTasks($: any, force = false) {
  if (S.isOneShot || !S.isStarted || !S.role || (await yahState($)) !== 'ready') return
  const role = S.role
  const now = await $.clock.now()
  if (!force && now < Y.tasksRetryAt) return
  const path = roleTasksPath(role)
  const known: RoleTasks = (await readJson($, path)) ?? { hash: '' }
  const owner = taskOwner()
  try {
    const list = await readTasks($, owner)
    const hash = listHash(list)
    // Rien à pousser : une fois par chargement du mod, la liste de yah est relue, au cas où une autre
    // machine l'aurait changée pendant que celle-ci ne relevait rien.
    if (hash === known.hash || hash === known.refused) {
      const later = (await readJson($, laterPath(role)))?.version
      const isLater = Number.isSafeInteger(later) && later > (known.version ?? 0)
      if ((Y.tasksChecked === key(role) && !isLater) || force) return
      const remote = await remoteTasks($, role)
      // Une version plus récente notée (isLater) peut venir de cette machine : un manager qui l'a écrite d'ici.
      if (remote && remote.version !== known.version && hash === known.hash && (remote.machine !== Y.config!.machine || isLater)) {
        if (!(await layRoleTasks($, role, remote, known, hash, () => !S.busy))) {
          Y.tasksRetryAt = now + SYNC_MS
          return
        }
        await refreshTasks($)
        await logLine($, `yah : tâches du rôle « ${role} » reprises de la machine ${clip(remote.machine, 63)}`)
      }
      Y.tasksChecked = key(role)
      if (isLater) await $.fs.remove(laterPath(role)).catch(() => undefined)
      return
    }
    const condition: Record<string, string> = known.version ? { 'If-Match': `"${known.version}"` } : { 'If-None-Match': '*' }
    const reply = await call($, 'PUT', `/roles/${encodeURIComponent(role)}/tasks`, { body: { list: listForYah(list) }, headers: condition, isWrite: true, isForbiddenAnswer: true })
    if (reply.status === 200 && Number.isSafeInteger(reply.body?.version)) {
      await writeAtomic($, path, JSON.stringify({ hash, version: reply.body.version, base: list }))
      Y.tasksChecked = key(role)
      return
    }
    if (reply.status === 412) {
      // yah rend la liste en place (detail.current) ; null : il n'en a plus, la prochaine poussée la crée.
      const current = reply.body?.detail?.current
      if (current === null) {
        await writeAtomic($, path, JSON.stringify({ hash: '' }))
        return
      }
      const remote: Remote | undefined = Number.isSafeInteger(current?.version) && isTaskList(current?.list)
        ? { version: current.version, list: normalize(current.list), machine: String(current.author?.machine ?? '') }
        : await remoteTasks($, role)
      if (!remote) throw new Error(`tâches du rôle « ${role} » : yah refuse la condition (412) mais n'a pas de liste`)
      if (listHash(remote.list) === hash) {
        await writeAtomic($, path, JSON.stringify({ hash, version: remote.version, base: remote.list }))
        return
      }
      // Changée ici et dans yah depuis le dernier échange (un manager l'a écrite) : les deux sont
      // fusionnées ici (merge), et la fusion part au battement suivant, sur la version de yah.
      if (known.base) {
        const merged = merge(known.base, list, remote.list, now)
        if (listHash(await readTasks($, owner)) !== hash) {
          Y.tasksRetryAt = now + SYNC_MS
          return
        }
        for (const [from, to] of merged.renamed) if (T.turnRequest === from) T.turnRequest = to
        await writeAtomic($, tasksPath(owner), `${JSON.stringify(merged.list, null, 2)}\n`)
        await writeAtomic($, path, JSON.stringify({ hash: listHash(remote.list), version: remote.version, base: remote.list }))
        await refreshTasks($)
        await logLine($, `yah : tâches du rôle « ${role} » fusionnées avec celles de yah (version ${remote.version}, écrite par ${clip(remote.machine, 63)})`)
        return
      }
      if (!(await layRoleTasks($, role, remote, known, hash, () => force || !S.busy))) {
        Y.tasksRetryAt = now + SYNC_MS
        return
      }
      await refreshTasks($)
      return
    }
    if (reply.status === 409) {
      // Le rôle tenu par une autre machine, et rien ici : sa liste est reprise, pour la lire.
      const remote = list.tasks.length ? undefined : await remoteTasks($, role)
      if (remote && (await layRoleTasks($, role, remote, known, hash, () => force || !S.busy))) {
        await refreshTasks($)
        return
      }
      const since = known.conflictSince ?? now
      await writeAtomic($, path, JSON.stringify({ ...known, conflictSince: since }))
      Y.tasksRetryAt = now + SYNC_MS
      if (now - since >= TASKS_CONFLICT_MS) await alertOnce($, `tâches du rôle « ${role} » : ${detailOf(reply)} ; celles d'ici ne partent pas tant que ce rôle y est ouvert.`)
      return
    }
    if (reply.status === 403 || reply.status === 422) {
      const { conflictSince: _, ...rest } = known
      await writeAtomic($, path, JSON.stringify({ ...rest, refused: hash }))
      await alertOnce($, `tâches du rôle « ${role} » refusées par yah (${reply.status}) : ${detailOf(reply)} ; elles restent ici, et repartent au prochain changement.`)
      return
    }
    throw new Error(`tâches du rôle « ${role} » : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  } catch (err: any) {
    Y.tasksRetryAt = now + SYNC_MS
    if (err instanceof Unreachable) return
    // yah passé aux fils : la liste reste ici avec sa base (la dernière acceptée), que le mod des fils
    // rejoue en gestes sur les fils ; plus de poussée avant le rechargement du mod.
    if (err instanceof Moved) {
      Y.tasksRetryAt = Number.MAX_SAFE_INTEGER
      return
    }
    throw err
  }
}

// Les tâches fermées sorties de la liste d'un rôle, que yah archive : celles archivées entre since et
// until (AAAA-MM-JJ, jours du poste, until compris), les plus récentes d'abord, 500 au plus.
export async function archivedTasks($: any, role: string, since?: string, until?: string): Promise<string> {
  if ((await yahState($)) !== 'ready') throw new Error(`Archives de « ${role} » : ${Y.told || 'pas de client yah'}.`)
  const msOf = (day: string | undefined, name: string, shift: number) => {
    if (day === undefined) return undefined
    const date = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00`) : undefined
    if (!date || Number.isNaN(date.getTime())) throw new Error(`${name} : une date AAAA-MM-JJ.`)
    return date.getTime() + shift
  }
  const from = msOf(since, 'since', 0) ?? 0
  const to = msOf(until, 'until', 86_400_000)
  const reply = await call($, 'GET', `/roles/${encodeURIComponent(role)}/tasks/archive?since=${from}${to === undefined ? '' : `&until=${to}`}`)
  if (reply.status !== 200 || !Array.isArray(reply.body?.tasks)) throw new Error(`Archives de « ${role} » : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  const tasks: any[] = reply.body.tasks
  if (!tasks.length) return `Aucune tâche archivée pour « ${role} »${since || until ? ' sur cette période' : ''}.`
  const day = (ms: unknown) => Number.isFinite(ms) ? new Date(Number(ms)).toISOString().slice(0, 10) : '?'
  return `Tâches archivées de « ${role} » (${tasks.length}${tasks.length >= 500 ? ', les 500 plus récentes' : ''}) :\n` + tasks.map(one =>
    `#${one.id} [${one.status === 'dropped' ? 'abandonnée' : 'faite'} le ${day(one.closedAt ?? one.archivedAt)}] ${clip(plainText(String(one.subject ?? '')), 200)}` +
    `${one.result ? ` : ${clip(plainText(String(one.result)), 200)}` : ''}`).join('\n')
}

// Un manager écrit la liste d'un rôle sous lui (décision d'Alexis du 21/12), sans en prendre le bail :
// lue dans yah, changée par la même règle que la sienne (applyTool), renvoyée sous condition. La machine
// qui tient le rôle reprend cette version (412, puis fusion). Tenu ici, sa session relit yah ; sinon la
// copie d'ici est remplacée.
export async function managedTasks($: any, role: string, e: any): Promise<string> {
  if ((await yahState($)) !== 'ready') throw new Error(`Tâches de « ${role} » : ${Y.told || 'pas de client yah'} ; rien n'est changé.`)
  if (Y.moved) throw new Error(`Tâches de « ${role} » : yah est passé aux fils et ce mod attend sa mise à jour ; rien n'est changé, refais ce geste après elle.`)
  try {
    return await writeManaged($, role, e)
  } catch (err: any) {
    if (err instanceof Moved) throw new Error(`Tâches de « ${role} » : yah est passé aux fils et ce mod attend sa mise à jour ; rien n'est changé, refais ce geste après elle.`)
    throw err
  }
}

async function writeManaged($: any, role: string, e: any): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const remote = await remoteTasks($, role)
    if (!remote) throw new Error(`Le rôle « ${role} » n'a pas encore de liste dans yah : sa session la crée ; rien n'est changé.`)
    const now = await $.clock.now()
    const { result, isChanged } = applyTool(remote.list, e, now, S.role)
    if (!isChanged) return `Tâches de « ${role} » (version ${remote.version} de yah) :\n${result}`
    settle(remote.list, now)
    const reply = await call($, 'PUT', `/roles/${encodeURIComponent(role)}/tasks`, { body: { list: listForYah(remote.list) }, headers: { 'If-Match': `"${remote.version}"` }, isWrite: true, isForbiddenAnswer: true })
    if (reply.status === 412) continue
    if (reply.status !== 200 || !Number.isSafeInteger(reply.body?.version)) throw new Error(`Tâches de « ${role} » refusées par yah (${reply.status}) : ${detailOf(reply)} ; rien n'est changé.`)
    const isOpenHere = (await entries($)).some(one => isAlive(one, now) && !!one.role && key(one.role) === key(role))
    if (isOpenHere) await writeAtomic($, laterPath(role), JSON.stringify({ version: reply.body.version }))
    else await writeRoleTasks($, role, remote.list, reply.body.version)
    return `Tâches de « ${role} » : ${result} (version ${reply.body.version} de yah ; sa session la reprend)`
  }
  throw new Error(`Tâches de « ${role} » : la liste a changé deux fois pendant l'écriture ; rien n'est changé, réessaie.`)
}

// La session du bail : les listes changées dans yah (toutes, de loin en loin, pour ne rien manquer) ;
// celles écrites par une autre machine sont posées ici, sauf pour un rôle ouvert ici (sa session est
// prévenue, et les reprend). Une liste d'ici qui n'était ni celle de yah ni la dernière échangée est mise de côté
// (layRoleTasks).
async function pullTasks($: any, held: Held, now: number) {
  const saved = await readJson($, tasksSyncPath())
  const isKnown = saved?.source === source() && Number.isSafeInteger(saved?.seq)
  const isFull = !isKnown || now - (saved.fullAt ?? 0) >= FULL_MS
  const state = { source: source(), seq: isFull ? 0 : saved.seq, fullAt: isFull ? now : saved.fullAt }
  const open = new Set((await entries($)).filter(one => isAlive(one, now) && one.role).map(one => key(one.role!)))
  for (;;) {
    const reply = await call($, 'GET', `/tasks?since=${state.seq}&limit=${PAGE}`, { held })
    if (reply.status === 304) break
    const { seq, lists, more } = reply.body ?? {}
    if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(lists)) {
      throw new Error(`relève des tâches : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
    }
    for (const one of lists) {
      if (typeof one?.role !== 'string' || !SHORT.test(one.role) || !isTaskList(one.list) || !Number.isSafeInteger(one.version)) continue
      if (one.author?.machine === Y.config!.machine) continue
      try {
        const known: RoleTasks = (await readJson($, roleTasksPath(one.role))) ?? { hash: '' }
        if (one.version === known.version) continue
        // Ouvert ici : sa session reprend la liste (syncRoleTasks), qu'on prévient.
        if (open.has(key(one.role))) {
          if (one.version > (known.version ?? 0)) await writeAtomic($, laterPath(one.role), JSON.stringify({ version: one.version }))
          continue
        }
        const seen = listHash(await readTasks($, `role-${key(one.role)}`))
        const remote: Remote = { version: one.version, list: normalize(one.list), machine: String(one.author?.machine ?? '') }
        if (!(await layRoleTasks($, one.role, remote, known, seen, () => true))) throw new Error('la liste d\'ici change en ce moment ; au prochain passage')
      } catch (err: any) {
        await logOnce($, `yah : tâches du rôle « ${clip(one.role, 80)} » non posées ici (${clip(err?.message ?? err, DETAIL_MAX)})`)
      }
    }
    state.seq = seq
    await writeAtomic($, tasksSyncPath(), JSON.stringify(state))
    if (more !== true) return
  }
  await writeAtomic($, tasksSyncPath(), JSON.stringify(state))
}

// ---------- Remise et pause ----------

function deliveryPath() {
  return `${dir()}/remise.json`
}

// Le réglage de remise et la pause, tels que yah les donne (seule la personne les change, sur /boite).
async function pullDelivery($: any, held: Held, now: number) {
  const reply = await call($, 'GET', '/delivery', { held })
  const paused = reply.body?.paused
  if (reply.status !== 200 || !Number.isSafeInteger(reply.body?.version) ||
    !(paused === null || (typeof paused?.since === 'number' && typeof paused?.by === 'string'))) {
    throw new Error(`GET /delivery : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  }
  await writeAtomic($, deliveryPath(), JSON.stringify({ source: source(), version: reply.body.version, paused, at: now }))
}

// La pause telle que la machine l'a relevée en dernier : paused ({since, by}, ou null : pas de pause)
// et at, l'heure du relevé ; undefined sans relevé de ce serveur et de cette machine (client absent,
// pas encore chargé, ou jamais relevé).
export async function mailDelivery($: any): Promise<{ paused: { since: number; by: string } | null; at: number } | undefined> {
  if (!Y.config) return undefined
  const cache = await readJson($, deliveryPath())
  return cache?.source === source() && typeof cache.at === 'number' && cache.paused !== undefined ? { paused: cache.paused, at: cache.at } : undefined
}

export async function mailPause($: any): Promise<{ since: number; by: string } | undefined> {
  return (await mailDelivery($))?.paused ?? undefined
}

// ---------- Ce qui attend la personne ----------

function personPath() {
  return `${dir()}/personne.json`
}

// L'état de chaque message adressé à la personne, changé depuis le dernier relevé (répondu, fermé ou
// retiré compris) : le bandeau de chaque session retire ce qui est clos ailleurs (/boite, un autre poste).
async function pullPerson($: any, held: Held) {
  const saved = await readJson($, personPath())
  const isSane = saved?.source === source() && Number.isSafeInteger(saved.seq) && Array.isArray(saved.states)
  const states = new Map<number, string>(isSane ? saved.states : [])
  let since = isSane ? saved.seq : 0
  let after = 0
  for (;;) {
    // since garde son sens d'une page à l'autre (0 : ce qui est ouvert ; sinon tout ce qui a changé) ;
    // after suit les pages ; le 304 ne vaut que pour une première page.
    const reply = await call($, 'GET', `/person/mail?since=${since}${after ? `&after=${after}` : ''}&limit=${PAGE}`, { held })
    if (reply.status === 304) return
    const { seq, letters, more } = reply.body ?? {}
    if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(letters)) {
      throw new Error(`GET /person/mail : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
    }
    for (const raw of letters) {
      if (!Number.isSafeInteger(raw?.id) || !Number.isSafeInteger(raw?.seq) || typeof raw?.state !== 'string') continue
      states.delete(raw.id)
      states.set(raw.id, raw.state)
      after = Math.max(after, raw.seq)
    }
    if (more !== true || !letters.length) {
      since = seq
      break
    }
  }
  const kept = [...states].slice(-PERSON_KEPT)
  await writeAtomic($, personPath(), JSON.stringify({ source: source(), seq: since, states: kept }))
}

// L'état connu de ces messages adressés à la personne (nouveau, remis, lu, répondu, fermé, retiré).
export async function personStates($: any): Promise<Map<number, string>> {
  if (!Y.config) return new Map()
  const cache = await readJson($, personPath())
  return cache?.source === source() && Array.isArray(cache.states) ? new Map(cache.states) : new Map()
}

// ---------- Textes ----------
// La session du bail relève /sync dans le cache (store.ts) : chaque document pour lui-même, réduit à
// du texte brut (plainText), 256 Kio au plus ; tout, de loin en loin (FULL_MS). Puis elle écrit les
// fichiers du dossier de travail des groupes adoptés (syncFiles).

function readyTexts(raw: any): Texts {
  if (raw?.source === source() && Number.isSafeInteger(raw.since) && typeof raw.fullAt === 'number' && raw.docs && typeof raw.docs === 'object') {
    // Les fichiers de dossier (kind file) que le mod gardait avant la 0.73.0 ne sont plus des siens.
    const docs: Record<string, Doc> = Object.fromEntries(Object.entries(raw.docs as Record<string, Doc>).filter(([, doc]) => (doc?.kind as string) !== 'file'))
    return { source: raw.source, since: raw.since, fullAt: raw.fullAt, docs }
  }
  return { source: source(), since: 0, fullAt: 0, docs: {} }
}

async function loadTexts($: any): Promise<Texts> {
  return readyTexts(await readJson($, textsPath()))
}

async function saveTexts($: any, texts: Texts) {
  await writeAtomic($, textsPath(), JSON.stringify(texts))
}

function isCardName(name: unknown): name is string {
  return typeof name === 'string' && SHORT.test(name) && !/^[_.]/.test(name)
}

// Un document de yah tel que le cache le garde, s'il est de ceux que le mod lit ; undefined sinon.
// Une suppression garde le texte de la version d'avant (previous), pour désarchiver.
function docOf(raw: any, previous: Doc | undefined): Doc | undefined {
  if (!raw || !Number.isSafeInteger(raw.version) || raw.version <= 0 || typeof raw.deleted !== 'boolean') return undefined
  if (!raw.deleted && typeof raw.body !== 'string') return undefined
  if (typeof raw.group !== 'string' || !(raw.group === TRANSVERSE ? isRoleKind(raw.kind) : GROUP.test(raw.group))) return undefined
  let name = ''
  if (raw.kind === 'role') {
    if (!isCardName(raw.role)) return undefined
    name = raw.role.normalize('NFC')
  } else if (raw.kind === 'situation') {
    if (!isCardName(raw.name)) return undefined
    name = raw.name.normalize('NFC')
  } else if (!(GROUP_KINDS as readonly string[]).includes(raw.kind)) return undefined
  const author = raw.author ?? {}
  return {
    group: raw.group, kind: raw.kind, name, version: raw.version, deleted: raw.deleted,
    body: raw.deleted ? previous?.body ?? '' : plainText(raw.body),
    ...(typeof author.machine === 'string' && MACHINE.test(author.machine) ? { machine: author.machine } : {}),
    ...(typeof author.role === 'string' && SHORT.test(author.role) ? { role: author.role } : {}),
    ...(typeof raw.at === 'number' ? { at: raw.at } : {}),
  }
}

// Un document reçu de yah entre dans le cache, s'il est plus récent que ce qu'il tient. Trop long : dit, laissé.
async function takeDoc($: any, texts: Texts, raw: any): Promise<Doc | undefined> {
  const id = typeof raw?.group === 'string' && typeof raw?.kind === 'string' ? docId(raw.group, raw.kind, raw.kind === 'role' ? raw.role : raw.name ?? '') : ''
  const previous = id ? texts.docs[id] : undefined
  if (previous && raw.version <= previous.version) return previous
  if (!raw?.deleted && typeof raw?.body === 'string' && utf8Length(raw.body) > MAX_TEXT) {
    await logOnce($, `yah : ${id} version ${raw.version} dépasse ${MAX_TEXT} octets : pas prise`)
    return previous
  }
  const doc = docOf(raw, previous)
  if (!doc) return previous
  texts.docs[idOfDoc(doc)] = doc
  return doc
}

async function pullTexts($: any, texts: Texts, held: Held, now: number) {
  if (now - texts.fullAt >= FULL_MS) {
    texts.since = 0
    texts.fullAt = now
  }
  for (;;) {
    const reply = await call($, 'GET', `/sync?since=${texts.since}&limit=${PAGE}`, { held })
    if (reply.status === 304) break
    const { seq, documents, more } = reply.body ?? {}
    if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(documents)) {
      throw new Error(`GET /sync : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
    }
    for (const raw of documents) await takeDoc($, texts, raw)
    texts.since = seq
    if (more !== true || !documents.length) break
  }
}

async function syncTexts($: any, held: Held, now: number) {
  const texts = await loadTexts($)
  try {
    await pullTexts($, texts, held, now)
  } finally {
    await saveTexts($, texts)
  }
  await syncWorkFolders($, texts)
  await saveTexts($, texts)
}

// ---------- Écrire dans yah ----------
// Une session écrit sa situation (situation.ts) aux anciennes routes des textes, sous le verrou de la
// machine : le cache prend aussitôt la version écrite. Les fiches, les briefs, les en cours et les rôles
// s'écrivent aux routes des acteurs et des projets (actors.ts). Toujours sous le rôle de la session, s'il en a un.

export type Written = { doc: Doc } | { conflict: Doc | undefined }

const LOCK_TRIES = 75
const LOCK_POLL_MS = 200

// Le verrou de la machine, attendu LOCK_TRIES × LOCK_POLL_MS au plus : un cycle le tient quelques secondes.
async function waitLock<T>($: any, work: (held: Held) => Promise<T>): Promise<T> {
  await needClient($)
  for (let n = 0; n < LOCK_TRIES; n++) {
    const done = await withLock($, async held => ({ value: await work(held) }), false)
    if (done) return done.value
    await $.clock.sleep(LOCK_POLL_MS)
  }
  throw new Error(`la synchro yah de cette machine tient le verrou depuis ${(LOCK_TRIES * LOCK_POLL_MS) / 1000} s : rien n'est écrit, réessaie dans un moment.`)
}

// Le client yah prêt, sinon une erreur qui dit pourquoi rien n'est écrit.
export async function needClient($: any) {
  if (!(await readyClient($))) throw new Error(`client yah absent ou refusé sur cette machine${Y.told ? ` (${Y.told})` : ''} : rien n'est écrit.`)
}

async function readyClient($: any) {
  return (await yahState($)) === 'ready'
}

function urlOf(group: string, kind: Kind, name: string) {
  if (kind === 'role') return `/groups/${group}/roles/${encodeURIComponent(name)}`
  if (kind === 'situation') return `/groups/${group}/situations/${encodeURIComponent(name)}`
  return `/groups/${group}/${kind}`
}

// Ce que yah répond à une écriture refusée, en clair.
function writeRefusal(reply: Reply) {
  return `yah refuse (${reply.status} : ${detailOf(reply)})`
}

// La version que yah tient, entrée dans le cache ; undefined s'il n'en a pas (404).
async function fetchDoc($: any, texts: Texts, group: string, kind: Kind, name: string, held: Held): Promise<Doc | undefined> {
  const reply = await call($, 'GET', urlOf(group, kind, name), { held })
  if (reply.status === 404) return undefined
  if (reply.status !== 200) throw new Error(`GET ${urlOf(group, kind, name)} : ${writeRefusal(reply)}`)
  return takeDoc($, texts, reply.body)
}

// Une nouvelle version : sur expected (If-Match), ou un texte que yah n'a pas, ou plus (expected 0 :
// If-None-Match: *). Une autre version en vigueur (412) : { conflict } avec celle de yah, mise en cache.
// signAs : voir call.
export async function yahPut($: any, group: string, kind: Kind, name: string, body: string, expected: number, signAs?: string): Promise<Written> {
  return waitLock($, async held => {
    const texts = await loadTexts($)
    try {
      const headers: Record<string, string> = expected ? { 'If-Match': `"${expected}"` } : { 'If-None-Match': '*' }
      const reply = await call($, 'PUT', urlOf(group, kind, name), { body: { body }, headers, isWrite: true, signAs, held, isForbiddenAnswer: true })
      if (reply.status === 412) return { conflict: await fetchDoc($, texts, group, kind, name, held) }
      if (reply.status !== 200) throw new Error(writeRefusal(reply))
      // yah répond sans le corps : c'est celui qui vient d'être écrit.
      const doc = await takeDoc($, texts, { ...reply.body, body })
      if (!doc) throw new Error(`PUT ${urlOf(group, kind, name)} : réponse inattendue : ${detailOf(reply)}`)
      return { doc }
    } finally {
      await saveTexts($, texts)
    }
  })
}

// ---------- Dossier de travail ----------
// La fiche d'un groupe adopté peut déclarer son dossier de travail : le mod y écrit seulement
// .claude/session.json, qui dit à une session de quel groupe elle est. Les fichiers de Claude Code
// (CLAUDE.md, .mcp.json) ne sont pas les siens : il ne les lit ni ne les écrit (décision d'Alexis du 21/12).

// Le dossier de travail que déclare la fiche d'un groupe : un seul titre « ## Dossier de travail :
// <chemin> », un chemin sous /data (WORK_DIR), tel qu'il s'écrit et là où il mène ; il doit exister ici,
// il n'est jamais créé. undefined : la fiche n'en déclare pas.
async function workFolder($: any, group: string, fiche: string): Promise<{ folder: string; root: string } | { refusal: string; isAlert: boolean } | undefined> {
  const declared = [...fiche.matchAll(WORK_LINE)].map(one => one[1]!)
  if (!declared.length) return undefined
  if (declared.length > 1) return { refusal: `la fiche du groupe « ${group} » déclare ${declared.length} dossiers de travail`, isAlert: true }
  const folder = declared[0]!.replace(/\/+$/, '')
  if (!WORK_DIR.test(folder)) return { refusal: `le dossier de travail ${clip(folder, 80)} n'est pas un chemin sous /data, sans dossier caché ni « .. »`, isAlert: true }
  const root = await realOf($, folder)
  if (!root) return { refusal: `le dossier de travail ${folder} n'existe pas ici (il n'est jamais créé)`, isAlert: false }
  if (!WORK_DIR.test(root)) return { refusal: `le dossier de travail ${folder} mène à ${root}, hors de /data`, isAlert: true }
  return { folder, root }
}

async function realOf($: any, path: string): Promise<string | undefined> {
  const real: string | undefined = (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath
  return real?.replace(/\/+$/, '')
}

// <dossier>/.claude/session.json rattache le dossier de travail à son groupe : écrit s'il manque ;
// présent pour un autre groupe, il reste tel quel, et c'est dit.
async function sessionFile($: any, group: string, root: string) {
  const path = `${root}/.claude/session.json`
  if (await $.fs.exists(path)) {
    const own = (await readJson($, path))?.group
    if (typeof own !== 'string' || key(own) !== key(group)) await alertOnce($, `${path} rattache le dossier de travail du groupe « ${group} » à ${typeof own === 'string' ? `« ${clip(own, 80)} »` : 'rien de lisible'} : il reste tel quel.`)
    return
  }
  const made = await $.process.run(['mkdir', '-p', `${root}/.claude`])
  if (made.exitCode !== 0) throw new Error(`${root}/.claude n'a pas pu être créé (${clip(made.stderr, DETAIL_MAX)})`)
  if ((await realOf($, `${root}/.claude`)) !== `${root}/.claude`) throw new Error(`${root}/.claude mène hors du dossier de travail`)
  await writeAtomic($, path, `${JSON.stringify({ group })}\n`, WORK_MODE)
  await logLine($, `yah : ${path} écrit (groupe « ${group} »)`)
}

const WORK_MODE = '644'

async function syncWorkFolders($: any, texts: Texts) {
  for (const group of await adoptedGroups($)) {
    const fiche = texts.docs[docId(group, 'fiche')]
    const place = fiche && !fiche.deleted ? await workFolder($, group, fiche.body) : undefined
    if (!place || 'refusal' in place) {
      if (place?.isAlert) await alertOnce($, `le dossier de travail du groupe « ${group} » : ${place.refusal} ; .claude/session.json n'y est pas écrit.`)
      continue
    }
    try {
      await sessionFile($, group, place.root)
    } catch (err: any) {
      await logOnce($, `yah : dossier de travail du groupe « ${group} » : ${clip(err?.message ?? err, DETAIL_MAX)}`)
    }
  }
}

