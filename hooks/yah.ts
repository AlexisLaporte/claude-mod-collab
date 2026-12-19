import { rootRolesDir } from './cards'
import { isManagerOf, loadGroups } from './groups'
import { MACHINE, SHORT, SID, entries, inboxDir, isAlive, isWaiting, saneRemote, who } from './registry'
import { G, S } from './state'
import type { Entry, Group, Letter, Wake } from './state'
import { hashOf, isFiche, key, kindOf, plainText, readJson, writeAtomic } from './util'

// ---------- yah : le service partagé entre les machines ----------
// yah (https://yah.oto.zone, dépôt AlexisLaporte/yah) remplace le relais SSH (bin/relay) entre
// les machines de la personne (le portable, le serveur vps-0) : la liste des sessions de chaque
// machine, le courrier d'une machine à l'autre, les textes de groupe (description, chantier, fiche),
// les fiches de rôle et les fichiers du dossier de travail d'un groupe (CLAUDE.md, .mcp.json).
//
// Le client ne tourne que si ~/.config/yah/client.json existe (url, machine, token, accessId,
// accessSecret ; mode 600, sans ACL) : sans lui, rien ne change. Dès qu'il existe, le relais ne sert
// plus jamais : illisible ou incomplet, il est dit une fois, et un envoi vers une autre machine échoue.
//
// Une seule session de la machine parle à yah : celle qui tient le bail (yah/leader.json). Chaque
// échange se fait sous un verrou commun à la machine (yah/lock : sa session, son processus, un jeton),
// rafraîchi entre deux appels avec le bail, et retiré seulement par qui le tient ; un cycle sous le
// verrou dure CYCLE_MS au plus. La session qui tient le bail :
// - publie la liste des sessions de la machine (tout de suite quand elle change, au moins toutes
//   les PUBLISH_MS : yah tient pour fermée une machine muette depuis 5 min) ;
// - toutes les SYNC_MS, lit les sessions des autres machines (yah/sessions.json, que toutes les
//   sessions d'ici lisent pour adresser une lettre), relève le courrier et synchronise les textes.
// Chaque étape a sa propre erreur : une étape qui échoue n'empêche pas les suivantes.
// Seule exception : le chantier d'un groupe ne s'écrit dans yah que par un rôle manager du groupe ;
// c'est donc une session de ce rôle qui envoie un chantier changé ici (chantierCheck).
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
// groups.json (l'état de la synchro des textes) est lu aussi par origin.ts, pour la provenance.
const MAX_SESSIONS = 200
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
// Les groupes synchronisés : les noms que yah admet. « _ » (TRANSVERSE) n'a que des fiches de rôle.
const GROUP = /^[a-z0-9][a-z0-9_-]{0,62}$/
const TRANSVERSE = '_'
// Un dossier de fiches que yah remplit est un « .claude/roles » ou l'un de ses sous-dossiers : la ligne
// « Fiches : » vient d'une description que yah a pu écrire, elle ne mène jamais ailleurs
// (~/.claude/commands, par exemple) : un seul segment « .claude », suivi de « roles », et aucun autre
// segment caché (pas de ~/.claude/commands/.claude/roles). Absent, il n'est créé que sous /data ou le
// dossier personnel.
function isCardsFolder(folder: string) {
  const parts = folder.split('/')
  const at = parts.indexOf('.claude')
  return folder.startsWith('/') && at > 0 && parts[at + 1] === 'roles' && parts.every((one, i) => i === 0 || (one !== '' && (i === at || !one.startsWith('.'))))
}
// Les fichiers du dossier de travail d'un groupe que yah tient : rien d'autre ne s'y lit ni ne s'y écrit.
const FILES = ['CLAUDE.md', '.mcp.json']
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
type Kind = 'description' | 'chantier' | 'fiche' | 'role' | 'file'
// Un texte synchronisé : un texte de groupe (role vide), la fiche d'un rôle (group « _ » : transverse),
// ou un fichier du dossier de travail du groupe (kind « file », role : son nom, l'un de FILES).
type Text = { group: string; kind: Kind; role: string }
// Où vit ici un texte : son fichier, le dossier réel sous lequel il doit rester, et où poser à côté.
type Spot = { path: string; root: string; asideDir: string; asideName: string }
// Ce qu'on sait d'un texte : la dernière version vue dans yah (0 : aucune), si c'est une
// suppression, l'empreinte du fichier local à cette version (absente : il ne lui correspond pas),
// aside : vue quand son groupe n'existait pas ici ; kept : l'empreinte d'un fichier local gardé tel
// quel et pas envoyé tant qu'il ne change pas (première synchro, suppression dans yah, trop long,
// hors du dossier) ; refused : la marque d'une version locale que yah a refusée (403, 409, 412, 422),
// à ne pas renvoyer tant qu'elle ne change pas (refusalMark) ; path, from : le fichier d'ici et d'où vient
// la version qu'il porte (machine et rôle qui l'ont écrite), pour la provenance des textes injectés (yahOrigin).
type Known = { version: number; deleted?: true; hash?: string; aside?: true; kept?: string; refused?: string; path?: string; from?: string }
type GroupsState = { source: string; since: number; fullAt: number; texts: Record<string, Known> }
// Une synchro : les groupes de cette machine, et ce qui se relit à la demande (les fichiers de
// groupe, relus après qu'une description a changé ici ; le dossier racine des fiches).
type Pass = { here: Set<string>; now: number; groups?: Group[]; rolesRoot?: string; isDescribed: boolean; isAgain: boolean }
// delivered : [numéro de la lettre dans yah, quand elle a été déposée ou mise en quarantaine].
type MailState = { source: string; since: number; fullAt: number; delivered: [number, number][] }
type Reply = { status: number; body: any }
// Le verrou que tient cette session : son jeton, sa version ($.fs), la fin permise du cycle.
type Held = { token: string; version: number; deadline: number; keptAt: number; isLeader: boolean }
type CallOptions = { body?: unknown; headers?: Record<string, string>; isWrite?: boolean; isSigned?: boolean; held?: Held; isForbiddenAnswer?: boolean }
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
class Outside extends Error {}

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
  isPushing: false,
  chantierAt: 0,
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
  // Le chantier changé ici d'abord : la relecture de yah qui suit le trouve déjà parti.
  await chantierCheck($, now)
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
// isSigned : false pour ne pas déclarer le rôle de la session (elle relaie, elle n'est pas l'autrice).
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
    const role = options.isSigned === false ? undefined : headerRole()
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
      [isPull, () => syncGroups($, held, now)],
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
// (at) lisible est omise. sig : ce qui la change, hors du battement des sessions ouvertes, qui bouge sans cesse.
async function snapshotOf($: any, now: number) {
  const sessions = (await entries($))
    .filter(one => typeof one.sid === 'string' && SID.test(one.sid) && time(one.at) !== null)
    .map(one => sessionOf(one, now))
    .sort((a, b) => (Number(a.closedAt !== null) - Number(b.closedAt !== null)) || b.at - a.at)
    .slice(0, MAX_SESSIONS)
  const sig = JSON.stringify(sessions.map(one => ({ ...one, at: one.closedAt === null ? 0 : one.at })))
  return { sessions, sig }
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
        },
      })
    }
  }
  return saneRemote($, found)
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
  if (!Y.config) throw new Error(`Lettre non envoyée à ${where} : ${Y.told || 'le client yah est coupé.'} Rien n'est parti, et le relais ne sert pas tant que ${configPath()} existe.`)
  const bytes = utf8Length(text)
  if (bytes > MAX_TEXT) throw new Error(`Lettre pour ${where} trop longue : ${bytes} octets UTF-8, yah en prend ${MAX_TEXT} au plus. Rien n'est parti.`)
  const fromName = S.name && SHORT.test(S.name) ? S.name : undefined
  const body = { to: target.sid, text, ...(fromName ? { fromName } : {}) }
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
  const state = reply.body?.to?.open ? `${where} (ouverte) : elle le lira à son prochain moment libre` : `${where} est fermée : elle le lira à sa réouverture`
  return `Envoyé par yah à ${state}. Sa machine relève son courrier toutes les 30 s environ.` +
    (wake ? ' Pas de réveil possible d\'une machine à l\'autre pour l\'instant.' : '')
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

// ---------- Textes de groupe et fiches de rôle ----------
// La copie locale reste ~/.claude/groups/<g>.md (description), <g>/chantier.md, que le mod lit,
// <g>/fiche.md (la fiche du groupe : ce qu'il faut pour le faire tourner sur une machine, lue à la
// demande), et les fiches de rôle : <dossier>/<rôle>.md, le dossier étant le premier de la ligne
// « Fiches : » du fichier de groupe, ou, pour les rôles transverses (groupe « _ » de yah), le dossier
// racine des fiches (rootRolesDir). Rien d'autre (ni _README.md, ni _DIRECTORY.md, ni _TEMPLATE.md, ni
// _archive, ni les sous-dossiers de rangement ; les listes de tâches, que yah tient aussi, pas encore).
// Descendante, page par page : une version de yah plus récente que la dernière vue remplace le fichier
// local, réduite à du texte brut (plainText), 256 Kio au plus. Un groupe que cette machine n'a pas
// (ni <g>.md ni <g>/) n'est jamais créé : son texte est posé à côté, en _<g>[.<kind>].nouveau-<date>.md,
// et dit ; créer <g>.md (vide, ou ce fichier renommé) l'adopte, et ses textes et ses fiches arrivent.
// Montante : un fichier changé ici depuis la dernière synchro part avec If-Match, ou If-None-Match: *
// sans version connue ; un texte supprimé dans yah n'y renaît jamais d'ici. Une fiche monte sous le
// Yah-Role de la session du bail (yah l'exige) ; une description ou une fiche de groupe, sans rôle.
// Sans état connu (première synchro), rien n'est écrasé : un texte qui diffère des deux côtés garde
// la version d'ici, celle de yah posée à côté. Ensuite, un conflit (changé des deux côtés, ou 412)
// garde la version de yah, celle d'ici posée à côté. Les fichiers « _… » posés à côté, le mod ne les
// lit pas. Rien n'est lu ni écrit hors du dossier réel du texte, aucun lien n'est créé ni retiré.
// Un fichier vide ou effacé ici ne supprime rien dans yah.
// Les fichiers du dossier de travail (FILES) suivent les mêmes règles, dans le dossier que déclare la
// fiche du groupe ici (workFolder) : il doit exister, il n'est jamais créé. Ils montent sous un Yah-Role,
// et ne passent ni dans un sens ni dans l'autre s'ils ne sont pas de la forme que yah admet (fileRefusal).
// Le mod écrit lui-même <dossier>/.claude/session.json, qui rattache le dossier au groupe (sessionFile).

function groupsStatePath() {
  return `${dir()}/groups.json`
}

async function readGroupsState($: any): Promise<GroupsState> {
  const raw = await readJson($, groupsStatePath())
  if (raw?.source === source() && Number.isSafeInteger(raw.since) && typeof raw.fullAt === 'number' && raw.texts && typeof raw.texts === 'object') return raw
  return { source: source(), since: 0, fullAt: 0, texts: {} }
}

function newPass(here: string[], now: number): Pass {
  return { here: new Set(here), now, isDescribed: false, isAgain: false }
}

function idOf(text: Text) {
  if (text.kind === 'file') return `${text.group}/file/${text.role}`
  return text.kind === 'role' ? `${text.group}/role/${key(text.role)}` : `${text.group}/${text.kind}`
}

function labelOf(text: Text) {
  if (text.kind === 'file') return `le fichier ${text.role} du dossier de travail du groupe « ${text.group} »`
  if (text.kind === 'role') return `la fiche du rôle « ${text.role} »${text.group === TRANSVERSE ? ' (transverse)' : ` (groupe « ${text.group} »)`}`
  return `${text.kind === 'chantier' ? 'le chantier' : `la ${text.kind}`} du groupe « ${text.group} »`
}

function urlOf(text: Text) {
  if (text.kind === 'file') return `/groups/${text.group}/files/${encodeURIComponent(text.role)}`
  return text.kind === 'role' ? `/groups/${text.group}/roles/${encodeURIComponent(text.role)}` : `/groups/${text.group}/${text.kind}`
}

function textPath(group: string, kind: 'description' | 'chantier' | 'fiche') {
  return kind === 'description' ? `${G.groupsDir}/${group}.md` : `${G.groupsDir}/${group}/${kind}.md`
}

async function realOf($: any, path: string): Promise<string | undefined> {
  const real: string | undefined = (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath
  return real?.replace(/\/+$/, '')
}

// Les fichiers de groupe de cette machine, relus quand une description vient d'y changer.
async function groupsOf($: any, pass: Pass): Promise<Group[]> {
  pass.groups ??= await loadGroups($)
  return pass.groups
}

// Le dossier où vit un texte, et le dossier réel sous lequel il doit rester. Pour une fiche : le
// premier dossier « Fiches : » de son groupe (ou le dossier racine des fiches pour « _ »), qui doit
// être un dossier .claude/roles ; absent, il est créé (isCreating) s'il est sous /data ou le dossier
// personnel. undefined : le groupe n'existe pas ici ; refusal : pas de place ici, et pourquoi
// (isAlert : à dire en toast, une fois ; sinon au journal).
async function folderOf($: any, text: Text, pass: Pass, isCreating: boolean): Promise<{ folder: string; root: string } | { refusal: string; isAlert: boolean } | undefined> {
  if (text.kind === 'file') return pass.here.has(text.group) ? workFolder($, text.group) : undefined
  if (text.kind !== 'role') {
    const root = await realOf($, G.groupsDir)
    return root ? { folder: G.groupsDir, root } : { refusal: `dossier des groupes ${G.groupsDir} introuvable`, isAlert: false }
  }
  let folder: string
  if (text.group === TRANSVERSE) {
    pass.rolesRoot ??= await rootRolesDir($)
    if (!pass.rolesRoot) return { refusal: `aucun dossier .claude/roles au-dessus de ${S.cwd}, celui des fiches transverses`, isAlert: false }
    folder = pass.rolesRoot
  } else {
    if (!pass.here.has(text.group)) return undefined
    const group = (await groupsOf($, pass)).find(one => one.name === text.group)
    if (!group?.folders[0]) {
      if (pass.isDescribed) pass.isAgain = true
      return { refusal: `le fichier du groupe « ${text.group} » ici n'a pas de ligne « Fiches : »`, isAlert: false }
    }
    folder = group.folders[0].replace(/\/+$/, '')
  }
  if (!folder.startsWith('/') || folder.split('/').includes('..') || !isCardsFolder(folder)) {
    return { refusal: `le dossier des fiches ${folder} n'est pas un dossier .claude/roles : rien n'y est écrit`, isAlert: true }
  }
  let root = await realOf($, folder)
  if (!root && isCreating) {
    // Sous /data ou le dossier personnel, tel qu'il s'écrit et là où mène son plus proche parent existant.
    const home = await realOf($, S.home)
    const isUnder = (path: string, top: string | undefined) => !!top && (path === top || path.startsWith(`${top}/`))
    let above = folder.replace(/\/[^/]*$/, '')
    while (above && !(await $.fs.exists(above))) above = above.replace(/\/[^/]*$/, '')
    const real = above ? await realOf($, above) : undefined
    const isPlace = (path: string, top: string | undefined) => isUnder(path, '/data') || isUnder(path, top)
    if (!isPlace(folder, S.home) || !real || !isPlace(real, home)) {
      return { refusal: `le dossier des fiches ${folder} n'existe pas ici, et n'est ni sous /data ni sous ${S.home} : il n'est pas créé`, isAlert: true }
    }
    const made = await $.process.run(['mkdir', '-p', folder])
    if (made.exitCode !== 0) return { refusal: `le dossier des fiches ${folder} n'a pas pu être créé (${clip(made.stderr, DETAIL_MAX)})`, isAlert: true }
    root = await realOf($, folder)
    if (root) await logLine($, `yah : dossier des fiches ${folder} créé`)
  }
  if (!root) return { refusal: `le dossier des fiches ${folder} n'existe pas ici`, isAlert: false }
  return { folder, root }
}

// Le dossier de travail d'un groupe, que déclare sa fiche ici (<g>/fiche.md) : un seul titre
// « ## Dossier de travail : <chemin> », un chemin sous /data (WORK_DIR), tel qu'il s'écrit et là où il
// mène ; il doit exister ici, il n'est jamais créé. undefined : la fiche n'en déclare pas.
async function workFolder($: any, group: string): Promise<{ folder: string; root: string } | { refusal: string; isAlert: boolean } | undefined> {
  const fiche = textPath(group, 'fiche')
  const text: string = (await $.fs.stat(fiche).catch(() => undefined))?.kind === 'file' ? String(await $.fs.read(fiche)) : ''
  const declared = [...text.matchAll(WORK_LINE)].map(one => one[1]!)
  if (!declared.length) return undefined
  if (declared.length > 1) return { refusal: `la fiche du groupe (${fiche}) déclare ${declared.length} dossiers de travail`, isAlert: true }
  const folder = declared[0]!.replace(/\/+$/, '')
  if (!WORK_DIR.test(folder)) return { refusal: `le dossier de travail ${clip(folder, 80)} n'est pas un chemin sous /data, sans dossier caché ni « .. »`, isAlert: true }
  const root = await realOf($, folder)
  if (!root) return { refusal: `le dossier de travail ${folder} n'existe pas ici (il n'est jamais créé)`, isAlert: false }
  if (!WORK_DIR.test(root)) return { refusal: `le dossier de travail ${folder} mène à ${root}, hors de /data`, isAlert: true }
  return { folder, root }
}

// <dossier>/.claude/session.json rattache le dossier de travail à son groupe : écrit s'il manque ;
// présent pour un autre groupe, il reste tel quel, et c'est dit.
async function sessionFile($: any, group: string, place: { folder: string; root: string }) {
  const path = `${place.root}/.claude/session.json`
  if (await $.fs.exists(path)) {
    const own = (await readJson($, path))?.group
    if (typeof own !== 'string' || key(own) !== key(group)) await alertOnce($, `${path} rattache le dossier de travail du groupe « ${group} » à ${typeof own === 'string' ? `« ${clip(own, 80)} »` : 'rien de lisible'} : il reste tel quel.`)
    return
  }
  const made = await $.process.run(['mkdir', '-p', `${place.root}/.claude`])
  if (made.exitCode !== 0) throw new Error(`${place.root}/.claude n'a pas pu être créé (${clip(made.stderr, DETAIL_MAX)})`)
  if ((await realOf($, `${place.root}/.claude`)) !== `${place.root}/.claude`) throw new Outside(`${place.root}/.claude mène hors du dossier de travail`)
  await writeAtomic($, path, `${JSON.stringify({ group })}\n`)
  await logLine($, `yah : ${path} écrit (groupe « ${group} »)`)
}

// Ce qui empêche un texte de passer, dans un sens ou dans l'autre : une clé privée, partout ; pour un
// fichier du dossier de travail, ce que yah refuse aussi (même règle, reprise ici).
function textRefusal(text: Text, body: string): string | undefined {
  if (PRIVATE_KEY.test(body)) return 'il contient une clé privée'
  if (text.kind !== 'file') return undefined
  if (text.role === 'CLAUDE.md') return SECRETS.some(one => one.test(body)) ? 'il contient ce qui ressemble à une clé (sk-, ghp_, xoxb-, AKIA, -----BEGIN, Bearer)' : undefined
  let json: any
  try {
    json = JSON.parse(body)
  } catch {
    return 'ce n\'est pas du JSON'
  }
  const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  if (!isObject(json) || Object.keys(json).join() !== 'mcpServers' || !isObject(json.mcpServers)) return 'il doit être {"mcpServers": {…}} et rien d\'autre'
  for (const [name, server] of Object.entries(json.mcpServers)) {
    if (!MCP_NAME.test(name)) return `le nom de serveur « ${clip(name, 80)} » n'est pas admis`
    const isUrl = isObject(server) && typeof server.url === 'string' && /^https:\/\/[^\s]+$/.test(server.url)
    if (!isObject(server) || Object.keys(server).sort().join() !== 'type,url' || !['http', 'sse'].includes(server.type as string) || !isUrl) {
      return `le serveur « ${name} » doit n'avoir que type (http ou sse) et url (https) : ni command, ni headers, ni env`
    }
  }
  return undefined
}

// Où vit ici un texte (voir folderOf) ; une fiche : le fichier de ce rôle dans son dossier, quelle que
// soit la casse de son nom, sinon <dossier>/<rôle>.md.
async function spotOf($: any, text: Text, pass: Pass, isCreating: boolean): Promise<Spot | { refusal: string; isAlert: boolean } | undefined> {
  const place = await folderOf($, text, pass, isCreating)
  if (!place || 'refusal' in place) return place
  if (text.kind === 'file') return { path: `${place.folder}/${text.role}`, root: place.root, asideDir: place.folder, asideName: `_${text.role}` }
  if (text.kind !== 'role') {
    return { path: textPath(text.group, text.kind), root: place.root, asideDir: G.groupsDir, asideName: `_${text.group}${text.kind === 'description' ? '' : `.${text.kind}`}` }
  }
  let name = `${text.role}.md`
  for (const one of await $.fs.list(place.folder)) {
    if (one.name.endsWith('.md') && key(one.name.slice(0, -3)) === key(text.role)) name = one.name
  }
  return { path: `${place.folder}/${name}`, root: place.root, asideDir: place.folder, asideName: `_${text.role}` }
}

// Où mène vraiment un chemin, s'il reste un .md sous le dossier réel root ; sinon pourquoi pas.
// Un fichier absent : son dossier, résolu, et son nom.
async function confined($: any, path: string, root: string): Promise<{ real: string } | { refusal: string }> {
  const own = await $.fs.stat(path, { resolve: true }).catch((err: any) => (/ENOENT$/.test(String(err?.message ?? err)) ? undefined : {}))
  let real: string | undefined = own?.realPath
  if (!own) {
    const cut = path.lastIndexOf('/')
    const parent = await realOf($, path.slice(0, cut))
    real = parent === undefined ? undefined : `${parent}/${path.slice(cut + 1)}`
  }
  if (real === undefined) return { refusal: `${path} ne mène à rien de lisible` }
  if (!real.startsWith(`${root}/`) || !(real.endsWith('.md') || real === `${root}/.mcp.json`)) return { refusal: `${path} mène hors de son dossier (${real})` }
  return { real }
}

// Le texte local ; undefined sans fichier, vide, ou mené hors de son dossier (jamais lu pour yah, dit une fois).
async function readLocal($: any, spot: Spot): Promise<string | undefined> {
  const stat = await $.fs.stat(spot.path).catch(() => undefined)
  if (stat?.kind !== 'file') return undefined
  const place = await confined($, spot.path, spot.root)
  if ('refusal' in place) {
    await logOnce($, `yah : ${place.refusal} : ni lu ni écrit pour yah`)
    return undefined
  }
  const text = String(await $.fs.read(place.real))
  return text.trim() ? text : undefined
}

// Écrit à travers un lien qui reste dans le dossier réel du texte (un groupe tenu ailleurs dans ce
// dossier garde son lien) ; hors de lui, ou pas un .md : Outside.
async function writeLocal($: any, path: string, root: string, text: string) {
  const place = await confined($, path, root)
  if ('refusal' in place) throw new Outside(place.refusal)
  await writeAtomic($, place.real, text)
}

// Le dossier <g>/ d'un groupe qui n'a ici que sa description, pour son chantier ou sa fiche.
async function ensureGroupDir($: any, group: string, root: string) {
  if (await $.fs.stat(`${G.groupsDir}/${group}`).catch(() => undefined)) return
  await $.process.run(['mkdir', `${root}/${group}`])
}

function stamp(ms: number) {
  const date = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
}

// Un texte posé à côté, sous un nom « _… » que le mod ne lit pas (<nom>.<why>-<date>.md, dans le
// dossier des groupes, ou celui de la fiche), jamais par-dessus un autre.
async function setAside($: any, spot: Spot, why: 'conflit' | 'nouveau' | 'supprime', text: string, now: number) {
  const name = `${spot.asideDir}/${spot.asideName}.${why}-${stamp(now)}`
  let path = `${name}.md`
  for (let n = 2; await $.fs.exists(path); n++) path = `${name}-${n}.md`
  await writeLocal($, path, spot.root, text)
  return path
}

function authorOf(doc: any) {
  const machine = typeof doc.author?.machine === 'string' && MACHINE.test(doc.author.machine) ? doc.author.machine : undefined
  const role = typeof doc.author?.role === 'string' && SHORT.test(doc.author.role) ? doc.author.role : undefined
  return machine ? `, écrite sur ${machine}${role ? ` par « ${role} »` : ''}` : ''
}

// Un rôle dont la fiche se synchronise : un nom que yah admet, qui ne commence ni par « _ »
// (_TEMPLATE.md, _archive) ni par « . ».
function isCardName(role: unknown): role is string {
  return typeof role === 'string' && SHORT.test(role) && !/^[_.]/.test(role)
}

// Le texte que désigne un document de yah, s'il est de ceux qui se synchronisent.
function textOfDoc(doc: any): Text | undefined {
  if (!doc || !Number.isSafeInteger(doc.version) || doc.version <= 0 || typeof doc.deleted !== 'boolean') return undefined
  if (!doc.deleted && typeof doc.body !== 'string') return undefined
  if (doc.kind === 'role') {
    if ((doc.group !== TRANSVERSE && !(typeof doc.group === 'string' && GROUP.test(doc.group))) || !isCardName(doc.role)) return undefined
    return { group: doc.group, kind: 'role', role: doc.role.normalize('NFC') }
  }
  // Un autre nom (.claude/session.json, retiré de yah) n'est pas de ceux qui se synchronisent.
  if (doc.kind === 'file') return typeof doc.group === 'string' && GROUP.test(doc.group) && FILES.includes(doc.name) ? { group: doc.group, kind: 'file', role: doc.name } : undefined
  if (!['description', 'chantier', 'fiche'].includes(doc.kind) || typeof doc.group !== 'string' || !GROUP.test(doc.group)) return undefined
  return { group: doc.group, kind: doc.kind, role: '' }
}

// Ce qu'on sait d'un texte pris de yah tel quel (body : undefined pour une suppression).
function seen(version: number, body: string | undefined, path?: string, from?: string): Known {
  return body === undefined ? { version, deleted: true } : { version, hash: hashOf(body), ...(path ? { path, from } : {}) }
}

// D'où vient une version : la machine et le rôle qui l'ont écrite dans yah.
function fromOf(machine: unknown, role: unknown) {
  const where = typeof machine === 'string' && MACHINE.test(machine) ? machine : undefined
  const who = typeof role === 'string' && SHORT.test(role) ? role : undefined
  return where ? `écrite sur ${where}${who ? ` par « ${who} »` : ''}` : 'd\'auteur inconnu'
}

// La version de yah vue, le fichier d'ici gardé tel quel et pas envoyé tant qu'il ne change pas.
function keepLocal(state: GroupsState, id: string, doc: any, local: string | undefined) {
  state.texts[id] = { version: doc.version, ...(doc.deleted ? { deleted: true as const } : {}), ...(local === undefined ? {} : { kept: hashOf(local) }) }
}

// Une version de yah plus récente que la dernière vue.
async function takeRemote($: any, state: GroupsState, doc: any, text: Text, pass: Pass) {
  const id = idOf(text)
  const isHere = text.group === TRANSVERSE || pass.here.has(text.group)
  // Vue quand son groupe n'existait pas ici : maintenant qu'il existe, elle est reprise.
  const known = state.texts[id]?.aside && isHere ? undefined : state.texts[id]
  if (known && doc.version <= known.version) return
  const label = labelOf(text)
  const from = `version ${doc.version}${authorOf(doc)}`
  if (!doc.deleted && utf8Length(doc.body) > MAX_TEXT) {
    const spot = isHere ? await spotOf($, text, pass, false) : undefined
    keepLocal(state, id, doc, spot && !('refusal' in spot) ? await readLocal($, spot) : undefined)
    await alert($, `${label} : la ${from} dépasse ${MAX_TEXT} octets ; elle n'est pas prise, le fichier d'ici ne change pas.`)
    return
  }
  const body: string | undefined = doc.deleted ? undefined : plainText(doc.body)
  const refusal = body === undefined ? undefined : textRefusal(text, body)
  if (refusal) {
    const spot = isHere ? await spotOf($, text, pass, false) : undefined
    keepLocal(state, id, doc, spot && !('refusal' in spot) ? await readLocal($, spot) : undefined)
    await alert($, `${label} : la ${from} n'est pas prise (${refusal}) ; le fichier d'ici ne change pas.`)
    return
  }
  if (!isHere) {
    state.texts[id] = { ...seen(doc.version, body), aside: true }
    // Un groupe que cette machine n'a pas n'est pas créé ; ses fiches et ses fichiers arrivent quand il l'est.
    if (text.kind === 'role' || text.kind === 'file' || body === undefined) return
    const place = await folderOf($, text, pass, false)
    if (!place || 'refusal' in place) return
    const spot: Spot = { path: '', root: place.root, asideDir: G.groupsDir, asideName: `_${text.group}${text.kind === 'description' ? '' : `.${text.kind}`}` }
    const aside = await setAside($, spot, 'nouveau', body, pass.now)
    await alert($, `${label} : ce groupe n'existe pas ici ; la ${from} est posée à côté, dans ${aside}, que le mod ne lit pas. Pour l'adopter : créer ${G.groupsDir}/${text.group}.md (vide, ou la description posée à côté).`)
    return
  }
  const spot = await spotOf($, text, pass, body !== undefined)
  if (!spot || 'refusal' in spot) {
    // Pas de place ici (pas encore de dossier de fiches) : rien n'est noté, la relecture complète la reprend.
    if (spot?.isAlert) await alertOnce($, `${label} : ${spot.refusal} ; elle n'arrive pas ici.`)
    else if (spot) await logOnce($, `yah : ${label} : ${spot.refusal} ; elle n'arrive pas ici`)
    return
  }
  const local = await readLocal($, spot)
  const origin = fromOf(doc.author?.machine, doc.author?.role)
  if (local === body) {
    state.texts[id] = seen(doc.version, body, spot.path, origin)
    return
  }
  try {
    if (!known && local !== undefined) {
      // Première synchro : rien n'est écrasé.
      keepLocal(state, id, doc, local)
      if (body === undefined) {
        await alert($, `${label} : suppression dans yah (${from}) ; le fichier d'ici, jamais synchronisé, reste tel quel et n'y est pas renvoyé.`)
      } else {
        const aside = await setAside($, spot, 'conflit', body, pass.now)
        await alert($, `${label} : différent ici et dans yah (${from}) à la première synchro ; rien n'est écrasé : la version de yah est posée à côté, dans ${aside} ; celle d'ici reste, et ne part dans yah que si elle change.`)
      }
      return
    }
    const isLocalChanged = local !== undefined && hashOf(local) !== known?.hash
    const aside = isLocalChanged ? await setAside($, spot, 'conflit', local!, pass.now) : undefined
    const kept = aside ? ` ; la version d'ici est gardée dans ${aside}` : ''
    if (body === undefined) {
      if (local === undefined) {
        state.texts[id] = seen(doc.version, undefined)
        return
      }
      // Un lien n'est jamais retiré : sa cible est copiée à côté, et c'est dit.
      if ((await $.fs.stat(spot.path).catch(() => undefined))?.isLink) {
        const copy = aside ?? await setAside($, spot, 'supprime', local, pass.now)
        keepLocal(state, id, doc, local)
        await alert($, `${label} : suppression dans yah (${from}) ; le fichier d'ici est un lien, jamais retiré : sa cible est copiée dans ${copy}. Retirer le lien à la main pour suivre yah.`)
        return
      }
      await $.fs.remove(spot.path)
      state.texts[id] = seen(doc.version, undefined)
      await alert($, `${label} : suppression dans yah (${from}), le fichier d'ici est retiré${kept}.`)
      return
    }
    if (text.kind === 'chantier' || text.kind === 'fiche') await ensureGroupDir($, text.group, spot.root)
    await writeLocal($, spot.path, spot.root, body)
    state.texts[id] = seen(doc.version, body, spot.path, origin)
    // Une fiche de groupe changée ici peut déclarer un dossier de travail : ses fichiers, vus plus tôt
    // dans la relève, sont repris par une relecture complète au prochain cycle.
    if (text.kind === 'fiche') pass.isAgain = true
    // Une description changée ici : les fichiers de groupe sont relus (ses « Fiches : » pour la suite).
    if (text.kind === 'description') {
      pass.groups = undefined
      pass.isDescribed = true
    }
    if (aside) await alert($, `${label} : changements ici et dans yah (${from}), la version de yah est posée ici${kept}.`)
  } catch (err) {
    if (!(err instanceof Outside)) throw err
    keepLocal(state, id, doc, local)
    await alert($, `${label} : ${err.message} ; la ${from} n'y est pas écrite.`)
  }
}

// Ce qui marque un refus : l'empreinte du texte local ; pour un chantier, avec la version de la
// description dans yah, dont l'arbre dit les managers : une autre description, et il est renvoyé.
function refusalMark(state: GroupsState, text: Text, hash: string) {
  return text.kind === 'chantier' ? `${hash}@${state.texts[`${text.group}/description`]?.version ?? 0}` : hash
}

// Ce qui a changé dans yah depuis le dernier repère, page par page (tout, de loin en loin, quand un
// groupe posé à côté existe désormais ici, ou isForced). Chaque document pour lui-même.
async function pullGroups($: any, state: GroupsState, pass: Pass, held: Held, isForced: boolean) {
  const isAdopted = Object.entries(state.texts).some(([id, known]) => known.aside && pass.here.has(id.split('/')[0]!))
  if (isForced || isAdopted || pass.now - state.fullAt >= FULL_MS) {
    state.since = 0
    state.fullAt = pass.now
  }
  for (;;) {
    const reply = await call($, 'GET', `/sync?since=${state.since}&limit=${PAGE}`, { held })
    if (reply.status === 304) break
    const { seq, documents, more } = reply.body ?? {}
    if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(documents)) {
      throw new Error(`GET /sync : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
    }
    for (const doc of documents) {
      const text = textOfDoc(doc)
      if (!text) continue
      try {
        await takeRemote($, state, doc, text, pass)
      } catch (err: any) {
        await logOnce($, `yah : ${idOf(text)} version ${doc.version} non prise : ${clip(err?.message ?? err, DETAIL_MAX)}`)
      }
    }
    state.since = seq
    if (more !== true || !documents.length) break
  }
  // Des fiches sans dossier pendant qu'une description arrivait : relecture complète au prochain cycle.
  if (pass.isAgain) state.fullAt = 0
}

// Un texte changé ici part dans yah. « conflict » : yah a une autre version (412), que la relecture
// complète qui suit pose ici (settleConflicts) ; un refus (403, 409, 422…) est dit, et la version locale reste.
async function pushText($: any, state: GroupsState, text: Text, spot: Spot, held: Held): Promise<'same' | 'sent' | 'conflict' | 'refused'> {
  const id = idOf(text)
  const local = await readLocal($, spot)
  if (local === undefined) return 'same'
  const hash = hashOf(local)
  const known = state.texts[id]
  const mark = refusalMark(state, text, hash)
  if (known?.hash === hash || known?.kept === hash || known?.refused === mark) return 'same'
  const label = labelOf(text)
  if (known?.deleted) {
    state.texts[id] = { ...known, kept: hash }
    await alert($, `${label} : suppression dans yah (version ${known.version}) ; le fichier d'ici n'y est pas renvoyé, il reste local.`)
    return 'refused'
  }
  const bytes = utf8Length(local)
  if (bytes > MAX_TEXT) {
    state.texts[id] = { ...(known ?? { version: 0 }), kept: hash }
    await alert($, `${label} : ${bytes} octets, yah en prend ${MAX_TEXT} au plus ; la version d'ici reste locale.`)
    return 'refused'
  }
  const refusal = textRefusal(text, local)
  if (refusal) {
    state.texts[id] = { ...(known ?? { version: 0 }), kept: hash }
    await alert($, `${label} : ${refusal} ; la version d'ici ne part pas dans yah, elle reste locale.`)
    return 'refused'
  }
  const headers: Record<string, string> = known?.version ? { 'If-Match': `"${known.version}"` } : { 'If-None-Match': '*' }
  // Une fiche de rôle, un chantier, un fichier de dossier : sous le rôle de la session ; une description,
  // une fiche de groupe : relayées.
  const isSigned = text.kind === 'role' || text.kind === 'chantier' || text.kind === 'file'
  // Un 403 sur un chantier ou une fiche de groupe (dont le dossier de travail ne change que par un
  // manager) est la réponse de yah à ce texte, pas un accès refusé : le reste continue de passer.
  const reply = await call($, 'PUT', urlOf(text), { body: { body: local }, headers, isWrite: true, isSigned, held, isForbiddenAnswer: text.kind === 'chantier' || text.kind === 'fiche' })
  if (reply.status === 200 && Number.isSafeInteger(reply.body?.version)) {
    state.texts[id] = { version: reply.body.version, hash, path: spot.path, from: fromOf(Y.config!.machine, isSigned ? headerRole() : undefined) }
    return 'sent'
  }
  state.texts[id] = { ...(known ?? { version: 0 }), refused: mark }
  if (reply.status === 412) return 'conflict'
  const why = reply.status === 403 && text.kind === 'chantier' ? 'seul un rôle manager du groupe l\'écrit dans yah' : detailOf(reply)
  await alert($, `${label} : la version d'ici est refusée par yah (${reply.status} : ${why}) ; elle reste ici, non partagée.`)
  return 'refused'
}

// Après un 412 : la relecture complète pose la version de yah et met celle d'ici à côté (takeRemote,
// qui le dit) ; un 412 qu'elle n'explique pas (rien de plus récent dans yah) est dit aussi.
async function settleConflicts($: any, state: GroupsState, conflicts: Text[], pass: Pass, held: Held) {
  const before = new Map(conflicts.map(text => [idOf(text), state.texts[idOf(text)]?.version ?? 0]))
  await pullGroups($, state, pass, held, true)
  for (const text of conflicts) {
    if ((state.texts[idOf(text)]?.version ?? 0) !== before.get(idOf(text))) continue
    await alert($, `${labelOf(text)} : yah refuse la version d'ici (412 : il en tient une autre version) et sa relecture n'en rend pas de plus récente ; la version d'ici reste locale, renvoyée quand elle change.`)
  }
}

// Les groupes de cette machine : ceux qui ont ici une description (<g>.md) ou un dossier (<g>/).
async function localGroups($: any): Promise<string[]> {
  if (!G.groupsDir || !(await $.fs.exists(G.groupsDir))) return []
  const names = new Set<string>()
  for (const one of await $.fs.list(G.groupsDir)) {
    if (one.name.startsWith('_') || one.name.startsWith('.')) continue
    const kind = await kindOf($, G.groupsDir, one)
    const group = (kind === 'file' && one.name.endsWith('.md') ? one.name.slice(0, -3) : kind === 'dir' ? one.name : '').normalize('NFC')
    if (!group) continue
    if (GROUP.test(group)) names.add(group)
    else await logOnce($, `yah : le groupe « ${clip(group, 80)} » n'est pas synchronisé (yah veut un nom en minuscules, chiffres, « _ » et « - »)`)
  }
  return [...names]
}

// Les fiches de rôle d'un dossier de fiches (pas ses sous-dossiers, ni les fichiers « _… »).
async function cardsIn($: any, folder: string, group: string): Promise<Text[]> {
  if (!(await $.fs.exists(folder))) return []
  const found: Text[] = []
  for (const one of await $.fs.list(folder)) {
    if (!(await isFiche($, folder, one))) continue
    const role = one.name.slice(0, -3).normalize('NFC')
    if (isCardName(role)) found.push({ group, kind: 'role', role })
    else await logOnce($, `yah : la fiche ${folder}/${clip(one.name, 80)} n'est pas synchronisée (yah veut un nom de 80 caractères au plus : lettres, chiffres, espace et « _.@- »)`)
  }
  return found
}

// Ce qui monte d'ici : la description et la fiche de chaque groupe, les fiches de rôle de son dossier
// « Fiches : », et celles du dossier racine (transverses), s'il n'est pas déjà celui d'un groupe.
async function localTexts($: any, pass: Pass): Promise<Text[]> {
  const texts: Text[] = []
  for (const group of pass.here) for (const kind of ['description', 'fiche'] as const) texts.push({ group, kind, role: '' })
  const folders = new Set<string>()
  for (const group of await groupsOf($, pass)) {
    const folder = group.folders[0]?.replace(/\/+$/, '')
    if (!folder || !GROUP.test(group.name) || !isCardsFolder(folder)) continue
    folders.add(folder)
    texts.push(...(await cardsIn($, folder, group.name)))
  }
  pass.rolesRoot ??= await rootRolesDir($)
  if (pass.rolesRoot && !folders.has(pass.rolesRoot)) texts.push(...(await cardsIn($, pass.rolesRoot, TRANSVERSE)))
  // Les fichiers du dossier de travail de chaque groupe qui en déclare un, existant ici.
  for (const group of pass.here) {
    const place = await workFolder($, group)
    if (!place || 'refusal' in place) {
      if (place?.isAlert) await alertOnce($, `le dossier de travail du groupe « ${group} » : ${place.refusal} ; ses fichiers ne passent pas.`)
      continue
    }
    try {
      await sessionFile($, group, place)
    } catch (err: any) {
      await logOnce($, `yah : session.json du groupe « ${group} » : ${clip(err?.message ?? err, DETAIL_MAX)}`)
    }
    for (const name of FILES) texts.push({ group, kind: 'file', role: name })
  }
  return texts
}

// La synchro de la session qui tient le bail : descendante, puis ce qui a changé ici, chaque texte
// pour lui-même. Les chantiers montent par une session manager de leur groupe (chantierCheck).
async function syncGroups($: any, held: Held, now: number) {
  const state = await readGroupsState($)
  try {
    const pass = newPass(await localGroups($), now)
    await pullGroups($, state, pass, held, false)
    const conflicts: Text[] = []
    for (const text of await localTexts($, pass)) {
      try {
        if ((text.kind === 'role' || text.kind === 'file') && !headerRole()) {
          await logOnce($, 'yah : la session du bail n\'a pas de rôle : les fiches de rôle et les fichiers de dossier d\'ici ne montent pas (yah les veut sous un Yah-Role)')
          continue
        }
        const spot = await spotOf($, text, pass, false)
        if (!spot || 'refusal' in spot) continue
        if ((await pushText($, state, text, spot, held)) === 'conflict') conflicts.push(text)
      } catch (err: any) {
        if (err instanceof Unreachable || err instanceof Stop) throw err
        await logOnce($, `yah : ${idOf(text)} non envoyé : ${clip(err?.message ?? err, DETAIL_MAX)}`)
      }
    }
    if (conflicts.length) await settleConflicts($, state, conflicts, pass, held)
  } finally {
    await writeAtomic($, groupsStatePath(), JSON.stringify(state))
  }
}

// Le chantier du groupe de la session, changé ici, part dans yah sous son rôle, s'il en est manager.
async function chantierCheck($: any, now: number) {
  if (Y.isPushing || !S.role || !S.group || now - Y.chantierAt < SYNC_MS || now < Y.retryAt) return
  Y.chantierAt = now
  const group = (await loadGroups($)).find(one => key(one.name) === key(S.group!))
  if (!group || !GROUP.test(group.name) || !isManagerOf(group, S.role)) return
  const text: Text = { group: group.name, kind: 'chantier', role: '' }
  const pass = newPass([group.name], now)
  const spot = await spotOf($, text, pass, false)
  if (!spot || 'refusal' in spot) return
  const local = await readLocal($, spot)
  if (local === undefined) return
  const known = await readGroupsState($)
  // Pas avant que la description du groupe soit dans yah : son arbre dit qui écrit le chantier.
  const description = known.texts[`${group.name}/description`]
  if (!description?.version || description.deleted) return
  const hash = hashOf(local)
  const chantier = known.texts[idOf(text)]
  if (chantier?.hash === hash || chantier?.kept === hash || chantier?.refused === refusalMark(known, text, hash)) return
  Y.isPushing = true
  void withLock($, async held => {
    const state = await readGroupsState($)
    try {
      if ((await pushText($, state, text, spot, held)) === 'conflict') {
        await settleConflicts($, state, [text], newPass(await localGroups($), now), held)
      }
    } finally {
      await writeAtomic($, groupsStatePath(), JSON.stringify(state))
    }
    return true
  }, false)
    // Le verrou pris ailleurs (la session du bail) : nouvel essai au battement suivant.
    .then(done => (done ? recovered($) : void (Y.chantierAt = 0)))
    .catch((err: any) => trouble($, [err], now))
    .catch((err: any) => $.ui.toast(`yah : journal d'erreurs inaccessible (${clip(err?.message ?? err, DETAIL_MAX)})`))
    .finally(() => { Y.isPushing = false })
}
