import { MACHINE, SHORT, SID, entries, inboxDir, isAlive, isWaiting, saneRemote, who } from './registry'
import { parseGroup } from './groups'
import { FILES, GROUP, GROUP_KINDS, TRANSVERSE, addressOf, adoptedGroups, docId, idOfDoc, isRoleKind, originOf, readTexts, textsPath } from './store'
import type { Doc, Kind, Texts } from './store'
import { S } from './state'
import type { Entry, Letter, TaskCounts, Wake } from './state'
import { DOING_LENGTH, DOING_MAX, taskLoad } from './tasks'
import { hashOf, key, plainText, readJson, writeAtomic } from './util'

// ---------- yah : le service partagé entre les machines ----------
// yah (https://yah.oto.zone, dépôt AlexisLaporte/yah) remplace le relais SSH (bin/relay) entre
// les machines de la personne (le portable, le serveur vps-0) : la liste des sessions de chaque
// machine, le courrier d'une machine à l'autre, les textes de groupe (description, chantier, fiche),
// les fiches de rôle et les fichiers du dossier de travail d'un groupe (CLAUDE.md, .mcp.json).
//
// yah tient les fiches de rôle et les textes de groupe : aucun fichier n'en est la source. Le mod les
// lit dans un cache privé (store.ts) et les écrit dans yah par l'outil role (yahPut, yahDelete).
//
// Le client ne tourne que si ~/.config/yah/client.json existe (url, machine, token, accessId,
// accessSecret ; mode 600, sans ACL) : sans lui, la machine n'a ni rôles ni groupes. Dès qu'il existe, le relais ne sert
// plus jamais : illisible ou incomplet, il est dit une fois, et un envoi vers une autre machine échoue.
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
// Une lettre pour une session d'une autre machine part par POST /mail, de la session qui l'écrit,
// avec une Idempotency-Key : restée incertaine (délai, erreur du serveur), elle se renvoie sous la
// même clé sans être doublée. Une lettre relevée est déposée dans la boîte locale comme bin/relay le
// faisait : mêmes contrôles, seuls les champs d'expéditrice, de date et de texte, la machine d'où elle
// vient, jamais un réveil ; deliverMail l'encadre de « │ » comme toute lettre d'une autre machine.
// Une lettre qui n'a pas cette forme va en quarantaine (yah/quarantaine), avec une alerte.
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
// yah garde une Idempotency-Key 24 h : une lettre restée incertaine se renvoie sous la même clé.
const UNCERTAIN_MS = 24 * 3600_000
const ALERTS_MAX = 1024 * 1024
// Ce qu'un toast ou le journal montre au plus de ce que dit le serveur.
const DETAIL_MAX = 200
// Le dossier de travail que déclare la fiche d'un groupe (« ## Dossier de travail : <chemin> ») :
// la règle de yah, reprise ici, et vraie aussi du chemin réel (pas de lien vers le dossier personnel).
const WORK_DIR = /^\/data(\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){1,6}$/
const WORK_LINE = /^##[ \t]*Dossier de travail[ \t]*:[ \t]*(.*?)[ \t]*$/gm
// Ce que yah refuse dans un CLAUDE.md (une clé), et dans tout texte (une clé privée) : mêmes motifs que yah.
const SECRETS = [/sk-[A-Za-z0-9_-]{20,}/, /ghp_[A-Za-z0-9]{30,}/, /xox[bp]-[A-Za-z0-9-]{10,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN/, /Bearer [A-Za-z0-9._~+\/=-]{20,}/]
const PRIVATE_KEY = /PRIVATE KEY-----/
const MCP_NAME = /^[A-Za-z0-9._-]{1,64}$/
// Cloudflare refuse les agents génériques (erreur 1010).
const USER_AGENT = 'claude-mod-collab'
const FIELDS = ['url', 'machine', 'token', 'accessId', 'accessSecret'] as const
const URL_FORM = /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/

type Config = { url: string; machine: string; token: string; accessId: string; accessSecret: string }
// delivered : [numéro de la lettre dans yah, quand elle a été déposée ou mise en quarantaine].
type MailState = { source: string; since: number; fullAt: number; delivered: [number, number][] }
type Reply = { status: number; body: any }
// Le verrou que tient cette session : son jeton, sa version ($.fs), la fin permise du cycle.
type Held = { token: string; version: number; deadline: number; keptAt: number; isLeader: boolean }
type CallOptions = { body?: unknown; headers?: Record<string, string>; isWrite?: boolean; isSigned?: boolean; signAs?: string; held?: Held; isForbiddenAnswer?: boolean }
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

// Un chemin qui mène hors de son dossier : rien n'y est écrit.

// L'état du client dans cette session ; repart vide à un rechargement du mod.
const Y = {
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

// Le client, lu à la demande (avant un envoi) : absent (le relais sert), prêt, ou présent mais refusé
// (yahRefusal dit pourquoi) : ni yah ni le relais alors.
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

async function logOnce($: any, text: string) {
  if (Y.said.has(text)) return
  Y.said.add(text)
  await logLine($, text)
}

async function alertOnce($: any, text: string) {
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

function detailOf(reply: Reply, text = '') {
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
async function call($: any, method: string, path: string, options: CallOptions = {}): Promise<Reply> {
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
  if (options.isWrite) {
    headers['Yah-Session'] = S.sid
    const role = options.isSigned === false ? undefined : options.signAs ? encodeURIComponent(options.signAs) : headerRole()
    if (role) headers['Yah-Role'] = role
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
  await writeAtomic($, leasePath(), JSON.stringify({ sid: S.sid, pid: S.pid, at: now, hasRole: !!headerRole() }))
}

// Le bail : la session qui parle à yah pour la machine. Renouvelé tous les LEASE_RENEW_MS, toujours
// sous le verrou (pendant un cycle de cette session, par keep) ; périmé après LEASE_STALE_MS
// (session fermée, battement suspendu), il est pris sous le verrou. Une session qui a un rôle prend aussi
// le bail d'une session qui n'en a pas : yah veut un Yah-Role pour les fiches de rôle et les fichiers de
// dossier, qui sinon ne monteraient pas de la machine.
function isYielded(lease: any, now: number) {
  return lease?.sid !== S.sid && typeof lease?.at === 'number' && now - lease.at < LEASE_STALE_MS && (lease.hasRole === true || !headerRole())
}

async function holdsLease($: any, now: number): Promise<boolean> {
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
  const isPull = now - Y.pulledAt >= SYNC_MS
  if (!isPublish && !isPull) return
  Y.isCycling = true
  void withLock($, async held => {
    // Sous le verrou, le bail doit être encore le sien : une autre session a pu le prendre.
    if ((await readJson($, leasePath()))?.sid !== S.sid) return []
    const steps: [boolean, () => Promise<void>][] = [
      [isPublish, () => publish($, snapshot, held, now)],
      [isPull, () => pullSessions($, held, now)],
      [isPull, () => pullMail($, held, now)],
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
function sessionOf(entry: Entry, now: number) {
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
    closedAt: time(entry.closedAt) ?? (isOpen ? null : Math.round(entry.at)),
    at: Math.round(entry.at),
    typedAt: time(entry.typedAt),
  }
}

// La liste de la machine, ouvertes d'abord, MAX_SESSIONS au plus ; une inscription sans battement
// (at) lisible est omise. Chacune avec les lettres qui l'attendent (inbox), et ses tâches (tasks,
// doing) : celles d'un rôle ne vont qu'à la plus récente des sessions qui l'ont tenu.
// sig : ce qui la change, hors du battement des sessions ouvertes, qui bouge sans cesse.
async function snapshotOf($: any, now: number) {
  const listed = (await entries($))
    .filter(one => typeof one.sid === 'string' && SID.test(one.sid) && time(one.at) !== null)
    .map(entry => ({ entry, session: sessionOf(entry, now) }))
    .sort((a, b) => (Number(a.session.closedAt !== null) - Number(b.session.closedAt !== null)) || b.session.at - a.session.at)
    .slice(0, MAX_SESSIONS)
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
    sessions.push({
      ...session,
      inbox: Math.min(boxes.get(entry.sid) ?? 0, MAX_INBOX),
      ...(load ? { tasks: clampCounts(load.tasks) } : {}),
      ...(load?.doing.length ? { doing: load.doing } : {}),
    })
  }
  const sig = JSON.stringify(sessions.map(one => ({ ...one, at: one.closedAt === null ? 0 : one.at })))
  return { sessions, sig }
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

async function publish($: any, snapshot: { sessions: unknown[]; sig: string }, held: Held, now: number) {
  const reply = await call($, 'PUT', `/machines/${Y.config!.machine}/sessions`, { body: { sessions: snapshot.sessions }, isWrite: true, held })
  if (reply.status !== 200) throw new Error(`publication des sessions refusée (${reply.status}) : ${detailOf(reply)}`)
  Y.published = { sig: snapshot.sig, at: now }
}

function sessionsPath() {
  return `${dir()}/sessions.json`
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
export async function yahRemoteEntries($: any): Promise<Entry[]> {
  if (!Y.config) return []
  const cache = await readJson($, sessionsPath())
  if (cache?.source !== source() || !Array.isArray(cache.machines)) return []
  const now = await $.clock.now()
  const found: { machine: string; entry: any }[] = []
  for (const snap of cache.machines) {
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

function uncertainPath() {
  return `${dir()}/incertaines/${S.sid}.json`
}

// La clé d'une lettre : celle d'un envoi resté incertain de la même lettre depuis moins de 24 h
// (yah rend alors la même réponse, sans seconde lettre), sinon une neuve.
async function letterKey($: any, digest: string, now: number): Promise<{ key: string; isRetry: boolean }> {
  const one = (await readJson($, uncertainPath()))?.[digest]
  const isRetry = typeof one?.key === 'string' && typeof one.at === 'number' && now - one.at < UNCERTAIN_MS
  return { key: isRetry ? one.key : crypto.randomUUID(), isRetry }
}

// Note (key) ou oublie (undefined) l'envoi incertain d'une lettre de cette session ; les notes de
// plus de 24 h tombent, et le fichier avec elles.
async function noteUncertain($: any, digest: string, key: string | undefined, now: number) {
  const kept: Record<string, any> = (await readJson($, uncertainPath())) ?? {}
  const fresh: Record<string, { key: string; at: number }> = {}
  for (const [name, one] of Object.entries(kept)) {
    if (name !== digest && typeof one?.key === 'string' && typeof one.at === 'number' && now - one.at < UNCERTAIN_MS) fresh[name] = one
  }
  if (key) fresh[digest] = { key, at: typeof kept[digest]?.at === 'number' ? kept[digest].at : now }
  if (Object.keys(fresh).length) await writeAtomic($, uncertainPath(), JSON.stringify(fresh))
  else if (await $.fs.exists(uncertainPath())) await $.fs.remove(uncertainPath())
}

// Une lettre pour une session d'une autre machine, par yah, adressée par son identifiant complet :
// la destinataire choisie ici (findTarget), sans que yah en choisisse une autre.
export async function yahMail($: any, target: Entry, text: string, wake: Wake | undefined): Promise<string> {
  const where = `« ${who(target)} » sur ${target.machine}`
  const reply = await postLetter($, target.sid, false, text, where)
  const state = reply.body?.to?.open ? `${where} (ouverte) : elle le lira à son prochain moment libre` : `${where} est fermée : elle le lira à sa réouverture`
  return `Envoyé par yah à ${state}. Sa machine relève son courrier toutes les 30 s environ.` +
    (wake ? ' Pas de réveil possible d\'une machine à l\'autre pour l\'instant.' : '')
}

// Une lettre pour un rôle d'un groupe réservé à une autre machine : par yah seulement, adressée au
// rôle, que yah ne remet qu'à une session de la machine réservée, ou garde dans la boîte du rôle (hold).
export async function yahMailReserved($: any, role: string, machine: string, text: string, wake: Wake | undefined): Promise<string> {
  const where = `« ${role} » (rôle réservé à la machine ${machine})`
  await postLetter($, role, true, text, where)
  return `Envoyé par yah à ${where} : yah ne le remet qu'à sa session sur ${machine}, ou le garde pour elle si elle n'est pas ouverte.` +
    (wake ? ' Pas de réveil possible d\'une machine à l\'autre.' : '')
}

async function postLetter($: any, to: string, hold: boolean, text: string, where: string): Promise<Reply> {
  if (!Y.config) throw new Error(`Lettre non envoyée à ${where} : ${Y.told || 'le client yah est coupé.'} Rien n'est parti, et le relais ne sert pas tant que ${configPath()} existe.`)
  const bytes = utf8Length(text)
  if (bytes > MAX_TEXT) throw new Error(`Lettre pour ${where} trop longue : ${bytes} octets UTF-8, yah en prend ${MAX_TEXT} au plus. Rien n'est parti.`)
  const fromName = S.name && SHORT.test(S.name) ? S.name : undefined
  const body = { to, text, ...(fromName ? { fromName } : {}), ...(hold ? { hold: true } : {}) }
  const now = await $.clock.now()
  const digest = hashOf(JSON.stringify(body))
  const { key: idempotencyKey, isRetry } = await letterKey($, digest, now)
  let reply: Reply
  try {
    reply = await call($, 'POST', '/mail', { body, headers: { 'Idempotency-Key': idempotencyKey }, isWrite: true })
  } catch (err: any) {
    const why = String(err?.message ?? err)
    if (err instanceof Unreachable && err.isMaybeDone) {
      await noteUncertain($, digest, idempotencyKey, now)
      throw new Error(`Lettre pour ${where} : peut-être partie (${why}). Peut-être parti : vérifie avant de renvoyer. Renvoyée telle quelle dans les 24 h, elle ne sera pas doublée (yah reconnaît sa clé).`)
    }
    throw new Error(`Lettre non envoyée à ${where} : ${why}. Rien n'est parti ; réessaie plus tard.`)
  }
  if (isRetry) await noteUncertain($, digest, undefined, now)
  if (reply.status !== 201) throw new Error(`Lettre pour ${where} refusée par yah (${reply.status}) : ${detailOf(reply)}`)
  return reply
}

function mailPath() {
  return `${dir()}/mail.json`
}

// Pourquoi une lettre relevée est rejetée ; undefined si elle a la forme d'une lettre.
// Les contrôles de bin/relay (check), plus la machine, que yah tire du jeton de l'expéditrice ;
// la taille, comme yah la mesure : les octets UTF-8 du seul texte.
function letterRefusal(raw: any): string | undefined {
  if (!raw || typeof raw !== 'object') return 'pas une lettre'
  if (typeof raw.to?.sid !== 'string' || !SID.test(raw.to.sid)) return 'destinataire qui n\'est pas un identifiant de session'
  if (typeof raw.text !== 'string' || !raw.text) return 'pas de texte'
  if (utf8Length(raw.text) > MAX_TEXT) return 'trop longue'
  if (typeof raw.from !== 'string' || !SHORT.test(raw.from)) return 'expéditrice mal formée'
  if ('fromName' in raw && (typeof raw.fromName !== 'string' || !SHORT.test(raw.fromName))) return 'nom de session mal formé'
  if (typeof raw.fromSid !== 'string' || !SID.test(raw.fromSid)) return 'identifiant d\'expéditrice mal formé'
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return 'date mal formée'
  if (typeof raw.fromMachine !== 'string' || !MACHINE.test(raw.fromMachine)) return 'machine mal formée'
  return undefined
}

// Dans la boîte de la destinataire, réécrite : ses seuls champs d'expéditrice, de date et de texte,
// et la machine d'où elle vient ; jamais un réveil. Le nom vient du numéro de la lettre dans yah :
// une lettre relevée deux fois retombe sur le même fichier.
async function deposit($: any, raw: any) {
  const letter: Letter = {
    from: raw.from, fromSid: raw.fromSid, ...('fromName' in raw ? { fromName: raw.fromName } : {}),
    at: raw.at, text: raw.text, fromMachine: raw.fromMachine,
  }
  const name = `${Math.max(0, Math.floor(raw.at))}-${(raw.id % 0x100000000).toString(16).padStart(8, '0')}.json`
  await writeAtomic($, `${inboxDir(raw.to.sid)}/${name}`, JSON.stringify(letter))
}

// Une lettre qui n'a pas la forme attendue : gardée telle quelle dans yah/quarantaine, jamais remise,
// et dite ; acquittée ensuite.
async function quarantine($: any, raw: any, refusal: string) {
  const path = `${dir()}/quarantaine/${raw.id}.json`
  await writeAtomic($, path, JSON.stringify(raw))
  await alert($, `lettre ${raw.id} de « ${clip(raw?.from, 80)} » sur ${clip(raw?.fromMachine, 63)} refusée (${refusal}) : non remise, gardée dans ${path}.`)
}

async function readMailState($: any, now: number): Promise<MailState> {
  const saved = await readJson($, mailPath())
  const isSane = saved?.source === source() && Number.isSafeInteger(saved.since) && typeof saved.fullAt === 'number' &&
    Array.isArray(saved.delivered) && saved.delivered.every((one: any) => Array.isArray(one) && Number.isSafeInteger(one[0]) && typeof one[1] === 'number')
  const state: MailState = isSane ? saved : { source: source(), since: 0, fullAt: 0, delivered: [] }
  // Une lettre déposée n'est redonnée que si son acquittement s'est perdu : 7 jours suffisent.
  state.delivered = state.delivered.filter(([, at]) => now - at < DELIVERED_MS)
  return state
}

// La boîte de la machine, page par page (PAGE lettres, 2 Mio au plus) : chaque lettre déposée ici (ou
// mise en quarantaine), notée, puis la page acquittée. Une lettre notée et relevée de nouveau
// (acquittement perdu) n'est pas redonnée. Le repère (since, pour le 304) ne change qu'à la dernière page.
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
    for (const raw of letters) {
      const id = raw?.id
      if (!Number.isSafeInteger(id) || id <= after) {
        await logOnce($, `yah : lettre sans numéro valable, laissée dans yah : ${clip(JSON.stringify(raw), DETAIL_MAX)}`)
        continue
      }
      if (!delivered.has(id)) {
        const refusal = letterRefusal(raw)
        if (refusal) await quarantine($, raw, refusal)
        else await deposit($, raw)
        delivered.set(id, now)
        await save()
      }
      done.push(id)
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
    after = Math.max(...done)
    await save()
  }
}

// ---------- Textes ----------
// La session du bail relève /sync dans le cache (store.ts) : chaque document pour lui-même, réduit à
// du texte brut (plainText), 256 Kio au plus ; tout, de loin en loin (FULL_MS). Puis elle écrit les
// fichiers du dossier de travail des groupes adoptés (syncFiles).

function readyTexts(raw: any): Texts {
  if (raw?.source === source() && Number.isSafeInteger(raw.since) && typeof raw.fullAt === 'number' && raw.docs && typeof raw.docs === 'object') {
    return { ...raw, written: raw.written && typeof raw.written === 'object' ? raw.written : {} }
  }
  return { source: source(), since: 0, fullAt: 0, docs: {}, written: {} }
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
  } else if (raw.kind === 'file') {
    // Un autre nom (.claude/session.json, retiré de yah) n'est pas de ceux que le mod lit.
    if (!FILES.includes(raw.name)) return undefined
    name = raw.name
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
  await syncFiles($, texts)
  await saveTexts($, texts)
}

// ---------- Écrire dans yah ----------
// Une session écrit un texte par l'outil role (texts.ts), sous le verrou de la machine : le cache prend
// aussitôt la version écrite. Toujours sous le rôle de la session, s'il en a un.

export type Written = { doc: Doc } | { conflict: Doc | undefined }

const LOCK_TRIES = 75
const LOCK_POLL_MS = 200

// Le verrou de la machine, attendu LOCK_TRIES × LOCK_POLL_MS au plus : un cycle le tient quelques secondes.
async function waitLock<T>($: any, work: (held: Held) => Promise<T>): Promise<T> {
  if (!(await readyClient($))) throw new Error(`client yah absent ou refusé sur cette machine${Y.told ? ` (${Y.told})` : ''} : rien n'est écrit.`)
  for (let n = 0; n < LOCK_TRIES; n++) {
    const done = await withLock($, async held => ({ value: await work(held) }), false)
    if (done) return done.value
    await $.clock.sleep(LOCK_POLL_MS)
  }
  throw new Error(`la synchro yah de cette machine tient le verrou depuis ${(LOCK_TRIES * LOCK_POLL_MS) / 1000} s : rien n'est écrit, réessaie dans un moment.`)
}

async function readyClient($: any) {
  return (await yahState($)) === 'ready'
}

function urlOf(group: string, kind: Kind, name: string) {
  if (kind === 'role') return `/groups/${group}/roles/${encodeURIComponent(name)}`
  if (kind === 'file') return `/groups/${group}/files/${encodeURIComponent(name)}`
  if (kind === 'situation') return `/groups/${group}/situations/${encodeURIComponent(name)}`
  return `/groups/${group}/${kind}`
}

// Ce que yah répond à une écriture refusée, en clair.
function writeRefusal(reply: Reply, kind: Kind) {
  if (reply.status === 403 && kind === 'chantier') return 'yah ne prend le chantier que d\'un rôle manager du groupe (403)'
  return `yah refuse (${reply.status} : ${detailOf(reply)})`
}

// La version que yah tient, entrée dans le cache ; undefined s'il n'en a pas (404).
async function fetchDoc($: any, texts: Texts, group: string, kind: Kind, name: string, held: Held): Promise<Doc | undefined> {
  const reply = await call($, 'GET', urlOf(group, kind, name), { held })
  if (reply.status === 404) return undefined
  if (reply.status !== 200) throw new Error(`GET ${urlOf(group, kind, name)} : ${writeRefusal(reply, kind)}`)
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
      if (reply.status !== 200) throw new Error(writeRefusal(reply, kind))
      // yah répond sans le corps : c'est celui qui vient d'être écrit.
      const doc = await takeDoc($, texts, { ...reply.body, body })
      if (!doc) throw new Error(`PUT ${urlOf(group, kind, name)} : réponse inattendue : ${detailOf(reply)}`)
      return { doc }
    } finally {
      await saveTexts($, texts)
    }
  })
}

// La version que yah tient à l'instant, entrée dans le cache ; undefined s'il n'en a pas.
export async function yahFresh($: any, group: string, kind: Kind, name: string): Promise<Doc | undefined> {
  return waitLock($, async held => {
    const texts = await loadTexts($)
    try {
      return await fetchDoc($, texts, group, kind, name, held)
    } finally {
      await saveTexts($, texts)
    }
  })
}

// Une version « supprimée » (archiver un rôle), sur expected.
export async function yahDelete($: any, group: string, kind: Kind, name: string, expected: number): Promise<Written> {
  return waitLock($, async held => {
    const texts = await loadTexts($)
    try {
      const reply = await call($, 'DELETE', urlOf(group, kind, name), { headers: { 'If-Match': `"${expected}"` }, isWrite: true, held, isForbiddenAnswer: true })
      if (reply.status === 412) return { conflict: await fetchDoc($, texts, group, kind, name, held) }
      if (reply.status !== 200) throw new Error(writeRefusal(reply, kind))
      const doc = await takeDoc($, texts, { ...reply.body, deleted: true })
      if (!doc) throw new Error(`DELETE ${urlOf(group, kind, name)} : réponse inattendue : ${detailOf(reply)}`)
      return { doc }
    } finally {
      await saveTexts($, texts)
    }
  })
}

// ---------- Fichiers du dossier de travail ----------
// Claude Code lit lui-même CLAUDE.md et .mcp.json : pour un groupe adopté dont la fiche déclare un
// dossier de travail, le mod les écrit d'après yah. Une copie changée sur place est remplacée par la
// version de yah, la sienne posée à côté (_<nom>.ecrase-<date>.md, que rien ne lit) ; supprimé dans
// yah, le fichier est retiré (posé à côté s'il avait changé), jamais un lien. Un texte que yah n'aurait
// pas dû prendre (.mcp.json qui lance un programme, CLAUDE.md avec une clé) n'est pas écrit, et c'est dit.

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

// Ce que le mod n'écrit pas dans un fichier du dossier de travail : la règle de yah, reprise ici.
function fileRefusal(name: string, body: string): string | undefined {
  if (PRIVATE_KEY.test(body)) return 'il contient une clé privée'
  if (name === 'CLAUDE.md') return SECRETS.some(one => one.test(body)) ? 'il contient ce qui ressemble à une clé (sk-, ghp_, xoxb-, AKIA, -----BEGIN, Bearer)' : undefined
  let json: any
  try {
    json = JSON.parse(body)
  } catch {
    return 'ce n\'est pas du JSON'
  }
  const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  if (!isObject(json) || Object.keys(json).join() !== 'mcpServers' || !isObject(json.mcpServers)) return 'il doit être {"mcpServers": {…}} et rien d\'autre'
  for (const [server, one] of Object.entries(json.mcpServers)) {
    if (!MCP_NAME.test(server)) return `le nom de serveur « ${clip(server, 80)} » n'est pas admis`
    const isUrl = isObject(one) && typeof one.url === 'string' && /^https:\/\/[^\s]+$/.test(one.url)
    if (!isObject(one) || Object.keys(one).sort().join() !== 'type,url' || !['http', 'sse'].includes(one.type as string) || !isUrl) {
      return `le serveur « ${server} » doit n'avoir que type (http ou sse) et url (https) : ni command, ni headers, ni env`
    }
  }
  return undefined
}

function stamp(ms: number) {
  const date = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
}

// Le fichier, s'il est un fichier qui reste dans root (un lien qui en sort n'est ni lu ni écrit).
async function placeOf($: any, path: string, root: string): Promise<{ real: string; text?: string; isLink: boolean } | { refusal: string }> {
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (!stat) return { real: path, isLink: false }
  const real = await realOf($, path)
  if (!real || !real.startsWith(`${root}/`) || stat.kind !== 'file') return { refusal: `${path} mène hors du dossier de travail, ou n'est pas un fichier` }
  return { real, text: String(await $.fs.read(real)), isLink: !!stat.isLink }
}

// Les fichiers d'un dossier de travail, lus comme ceux qu'on y écrit à la main ; rien de secret n'y passe (fileRefusal).
const WORK_MODE = '644'

async function setAside($: any, folder: string, name: string, text: string) {
  const base = `${folder}/_${name}.ecrase-${stamp(await $.clock.now())}`
  let path = `${base}.md`
  for (let n = 2; await $.fs.exists(path); n++) path = `${base}-${n}.md`
  await writeAtomic($, path, text)
  return path
}

async function syncFiles($: any, texts: Texts) {
  for (const group of await adoptedGroups($)) {
    const fiche = texts.docs[docId(group, 'fiche')]
    const place = fiche && !fiche.deleted ? await workFolder($, group, fiche.body) : undefined
    if (!place || 'refusal' in place) {
      if (place?.isAlert) await alertOnce($, `le dossier de travail du groupe « ${group} » : ${place.refusal} ; ses fichiers ne sont pas écrits.`)
      continue
    }
    try {
      await sessionFile($, group, place.root)
      for (const name of FILES) await syncFile($, texts, group, name, place)
    } catch (err: any) {
      await logOnce($, `yah : dossier de travail du groupe « ${group} » : ${clip(err?.message ?? err, DETAIL_MAX)}`)
    }
  }
}

async function syncFile($: any, texts: Texts, group: string, name: string, place: { folder: string; root: string }) {
  const id = docId(group, 'file', name)
  const doc = texts.docs[id]
  if (!doc) return
  const path = `${place.root}/${name}`
  const label = `${place.folder}/${name} (groupe « ${group} »)`
  const local = await placeOf($, path, place.root)
  if ('refusal' in local) {
    await alertOnce($, `${label} : ${local.refusal} ; le mod n'y écrit rien.`)
    return
  }
  const isChanged = local.text !== undefined && hashOf(local.text) !== texts.written[id]
  if (doc.deleted) {
    if (local.text === undefined) return
    if (local.isLink) {
      await alertOnce($, `${label} : supprimé dans yah (version ${doc.version}) ; c'est un lien, jamais retiré : à retirer à la main.`)
      return
    }
    const aside = isChanged ? await setAside($, place.root, name, local.text) : undefined
    await $.fs.remove(local.real)
    delete texts.written[id]
    await alert($, `${label} : supprimé dans yah (version ${doc.version}), retiré ici${aside ? ` ; la copie d'ici, changée, est gardée dans ${aside}` : ''}.`)
    return
  }
  if (local.text === doc.body) {
    texts.written[id] = hashOf(doc.body)
    return
  }
  const refusal = fileRefusal(name, doc.body)
  if (refusal) {
    await alertOnce($, `${label} : la ${originOf(doc)} n'est pas écrite ici (${refusal}).`)
    return
  }
  const aside = isChanged ? await setAside($, place.root, name, local.text!) : undefined
  await writeAtomic($, local.real, doc.body, WORK_MODE)
  texts.written[id] = hashOf(doc.body)
  if (aside) await alert($, `${label} : la copie d'ici ne disait pas ce que yah tient ; remplacée par la ${originOf(doc)}, la sienne gardée dans ${aside}. Ce fichier se change par l'outil role (edit ou write « ${group}/${name} »).`)
}

// Le texte de la dernière version vivante d'un texte supprimé, d'après son historique ; undefined sans elle.
export async function yahLastLive($: any, group: string, kind: Kind, name: string): Promise<string | undefined> {
  return waitLock($, async held => {
    const history = await call($, 'GET', `${urlOf(group, kind, name)}/history`, { held })
    if (history.status !== 200 || !Array.isArray(history.body?.versions)) throw new Error(`GET ${urlOf(group, kind, name)}/history : ${writeRefusal(history, kind)}`)
    const live = history.body.versions.find((one: any) => !one?.deleted && Number.isSafeInteger(one?.version))
    if (!live) return undefined
    const version = await call($, 'GET', `${urlOf(group, kind, name)}/versions/${live.version}`, { held })
    if (version.status !== 200 || typeof version.body?.body !== 'string') throw new Error(`GET ${urlOf(group, kind, name)}/versions/${live.version} : ${writeRefusal(version, kind)}`)
    return plainText(version.body.body)
  })
}
