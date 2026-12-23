import { MACHINE, SHORT, SID, entries, isAlive, isWaiting, readEntry, registryEntries, saneRemote } from './registry'
import { GROUP, TRANSVERSE, actorRows, adoptedGroups, followRenames, projectRow, relevePath, renamer } from './store'
import type { ActorRow, Feed, ProjectRow, Releve, Text } from './store'
import { S } from './state'
import type { Entry, Join, Place } from './state'
import { key, plainText, readJson, writeAtomic } from './util'
import { MOD_VERSION, diskMod, isNewer, loadedMod } from './version'
import { PERSON, isLive } from './threads'
import type { Header, Thread } from './threads'
import { LINK } from './link'

// ---------- yah : le service partagé entre les machines ----------
// yah (dépôt AlexisLaporte/yah-server) relie les machines de la personne (un portable et un serveur, par
// exemple) : la liste des sessions de chaque machine, les fils (messages et demandes, entre
// sessions et avec la personne), les rôles et les groupes, leurs fiches, briefs et en cours.
//
// yah tient les rôles, les groupes et leurs textes : aucun fichier n'en est la source. Le mod les lit
// dans un cache privé (store.ts), relevé par GET /texts, /actors et /projects.
//
// Les quatre outils des sessions (send, role, task, ask) vivent dans yah : leurs consignes (GET /tools,
// gardées sur le poste dans yah/outils.json), leurs contrôles et leurs réponses (POST /tools/{nom}).
// Le mod les déclare tels quels et transmet chaque appel (outils.ts).
//
// Le client ne tourne que si ~/.config/yah/client.json existe (url, machine, token, workspaceRoot,
// et accessId avec accessSecret derrière Cloudflare Access ; mode 600, sans ACL) : sans lui, la
// machine n'a ni rôles, ni groupes, ni fils.
// Illisible ou incomplet, il est dit une fois, et tout envoi échoue.
//
// Une seule session de la machine parle à yah : celle qui tient le bail (yah/leader.json). Chaque
// échange se fait sous un verrou commun à la machine (yah/lock : sa session, son processus, un jeton),
// rafraîchi entre deux appels avec le bail, et retiré seulement par qui le tient ; un cycle sous le
// verrou dure CYCLE_MS au plus. La session qui tient le bail :
// - publie la liste des sessions de la machine (tout de suite quand elle change, au moins toutes
//   les PUBLISH_MS : yah tient pour fermée une machine muette depuis 5 min) ;
// - toutes les SYNC_MS (tout de suite après un geste d'une session d'ici), lit les sessions des autres
//   machines (yah/sessions.json), la pause, les en-têtes des fils (yah/fils.json), les textes, les rôles
//   et les groupes (yah/releve.json).
// Chaque étape a sa propre erreur : une étape qui échoue n'empêche pas les suivantes.
//
// Chaque geste sur un fil (ouvrir, écrire, ranger, passer, clore, rouvrir, lire) part de la session qui
// le fait, sous son rôle, avec une Idempotency-Key, et rend l'en-tête du fil, porté aussitôt dans le
// cache ; yah injoignable, rien ne part et l'outil le dit. Les corps ne se lisent qu'à la demande
// (GET /threads?ids). Une réponse de la personne au bandeau que yah n'a pas encore reçue est gardée par
// sa session ; son reflet dans yah/file dit ce qu'une session fermée a perdu.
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
// Un geste sans réponse sûre est rejoué sous sa clé : MAYBE_TRIES envois en tout, à MAYBE_GAP_MS d'écart.
const MAYBE_TRIES = 3
const MAYBE_GAP_MS = 1000
// Les échecs réseau où la requête n'est pas partie du poste.
const NEVER_SENT = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|connection refused/i
// Une panne plus longue est dite en toast ; plus courte, elle ne va qu'au journal.
const OUTAGE_MS = 10 * 60_000
// yah tient pour fermées les sessions d'une machine qui n'a pas publié depuis ce délai.
const MACHINE_STALE_MS = 5 * 60_000
// Les sessions d'une machine que yah prend au plus.
const MAX_SESSIONS = 1000
// Les machines de rendu d'une session : quelques clients tmux au plus.
const MAX_RENDERS = 8
// Le dossier de travail d'une session, publié dans yah.
const CWD_MAX = 1024
// Ce que yah admet au plus, en octets UTF-8 : le seul texte d'une lettre, le corps d'un texte.
const MAX_TEXT = 256 * 1024
// Une page de relève, en éléments ; yah en rend aussi 2 Mio au plus, et dit more: true s'il en reste.
const PAGE = 100
const ALERTS_MAX = 1024 * 1024
// Ce qu'un toast ou le journal montre au plus de ce que dit le serveur.
const DETAIL_MAX = 200
// Le dossier de travail d'un groupe : la règle de yah (sous YAH_WORKSPACE_ROOT, le workspaceRoot de
// client.json), reprise ici, et vraie aussi du chemin réel (pas de lien vers le dossier personnel).
const WORK_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/
// Cloudflare refuse les agents génériques (erreur 1010).
const USER_AGENT = 'yah-client'
// accessId et accessSecret : le jeton de service de Cloudflare Access, les deux ou aucun.
const REQUIRED = ['url', 'machine', 'token', 'workspaceRoot'] as const
const ACCESS = ['accessId', 'accessSecret'] as const
const FIELDS = [...REQUIRED, ...ACCESS] as const
const URL_FORM = /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/

type Config = { url: string; machine: string; token: string; workspaceRoot: string; access?: { id: string; secret: string } }
export type Reply = { status: number; body: any }
// Le verrou que tient cette session : son jeton, sa version ($.fs), la fin permise du cycle.
export type Held = { token: string; version: number; deadline: number; keptAt: number; isLeader: boolean }
// channel : la personne, par le bandeau.
type CallOptions = {
  body?: unknown; headers?: Record<string, string>; isWrite?: boolean; isSession?: boolean; isSigned?: boolean; signAs?: string; held?: Held; isForbiddenAnswer?: boolean
  channel?: 'bandeau' | 'invite'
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

// yah injoignable (réseau, délai, erreur du serveur) : la suite plus tard.
export function isUnreachable(err: unknown): boolean {
  return err instanceof Unreachable && !(err instanceof Refused)
}

// yah n'a pas donné de réponse à ce geste (injoignable, accès refusé, réponse perdue) : il est à rejouer.
export function isUnanswered(err: unknown): boolean {
  return err instanceof Unreachable
}

// yah a-t-il pu enregistrer la requête sans qu'on le sache (délai dépassé, connexion coupée, 5xx) ?
export function isMaybeDone(err: unknown): boolean {
  return isUnreachable(err) && (err as Unreachable).isMaybeDone
}

// Le cycle s'arrête (durée dépassée, verrou repris) : la suite au prochain.
class Stop extends Error {}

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
// Rend vrai quand cette session tient le bail de la machine.
export async function yahBeat($: any, now: number): Promise<boolean> {
  if (S.isOneShot || !S.base || !S.sid) return false
  await refreshConfig($, now, false)
  if (!Y.config) return false
  await showAlerts($)
  if (!(await holdsLease($, now))) return false
  await leaderCycle($, now)
  return true
}

// Le nom de la machine dans yah ; undefined, client coupé.
export function yahMachine(): string | undefined {
  return Y.config?.machine
}

// Cette session tient-elle le bail, d'après le fichier (sans le prendre ni le renouveler) ?
export async function isLeaseHolder($: any): Promise<boolean> {
  return (await readJson($, leasePath()))?.sid === S.sid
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
  const missing = REQUIRED.filter(one => typeof raw[one] !== 'string' || !raw[one])
  if (missing.length) throw new Error(`est incomplet : il manque ${missing.join(', ')}`)
  const access = ACCESS.filter(one => raw[one] !== undefined)
  if (access.length === 1) throw new Error(`accessId et accessSecret vont ensemble : il manque ${ACCESS.find(one => !access.includes(one))} (sans Cloudflare Access, retirer les deux)`)
  const empty = access.filter(one => typeof raw[one] !== 'string' || !raw[one])
  if (empty.length) throw new Error(`${empty.join(', ')} : un texte non vide attendu`)
  // Des valeurs d'en-tête HTTP : ASCII visible, sans espace.
  const bad = ['url', 'machine', 'token', ...access].filter(one => !/^[\x21-\x7e]+$/.test(raw[one]))
  if (bad.length) throw new Error(`a des valeurs hors de l'ASCII visible : ${bad.join(', ')}`)
  if (!URL_FORM.test(raw.url)) throw new Error(`url : https://<hôte>[/chemin] attendu (http seulement vers localhost), pas ${clip(JSON.stringify(raw.url), 100)}`)
  if (!MACHINE.test(raw.machine)) throw new Error(`machine : un nom comme « laptop » ou « server-1 », pas ${clip(JSON.stringify(raw.machine), 100)}`)
  const root = raw.workspaceRoot.replace(/\/+$/, '')
  if (!root.startsWith('/') || root.split('/').includes('..') || /[\x00-\x1f\x7f]/.test(root)) {
    throw new Error(`workspaceRoot : le dossier absolu où vivent les projets, le même que YAH_WORKSPACE_ROOT du serveur, autre que la racine, pas ${clip(JSON.stringify(raw.workspaceRoot), 100)}`)
  }
  return {
    url: raw.url.replace(/\/+$/, ''), machine: raw.machine, token: raw.token, workspaceRoot: root,
    ...(access.length ? { access: { id: raw.accessId, secret: raw.accessSecret } } : {}),
  }
}

// Le dossier des projets de client.json ; undefined, client coupé.
export function workspaceRoot(): string | undefined {
  return Y.config?.workspaceRoot
}

// Un dossier de travail sous le dossier des projets : un à six niveaux, sans dossier caché ni « .. ».
export function isWorkDir(path: string, root: string) {
  if (!path.startsWith(`${root}/`)) return false
  const segments = path.slice(root.length + 1).split('/')
  return segments.length <= 6 && segments.every(one => WORK_SEGMENT.test(one))
}

// Le client actif, la machine porte le nom que yah lui connaît : « rôle@server-1 » désigne la même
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

export async function logLine($: any, text: string) {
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
export async function alert($: any, text: string) {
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
// l'ASCII, et yah le décode (« api données » part en « api%20donn%C3%A9es »).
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
    ...(config.access ? { 'CF-Access-Client-Id': config.access.id, 'CF-Access-Client-Secret': config.access.secret } : {}),
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    ...options.headers,
  }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  // isSession : une lecture faite au nom de la session (GET /threads?ids : yah dit ce qu'elle peut voir).
  if (options.isWrite || options.isSession) {
    headers['Yah-Session'] = S.sid
    // Le bandeau parle pour la personne seule ; à l'invite, la personne parle au rôle de la session, que yah lit.
    const role = options.channel === 'bandeau' || options.isSigned === false ? undefined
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
    // La requête n'a pas quitté le poste (nom introuvable, connexion refusée) : rien n'est parti. Tout
    // autre échec (délai, coupure) laisse le doute : yah a pu l'enregistrer.
    const said = `${err?.message ?? err} ${err?.cause?.code ?? ''} ${err?.cause?.message ?? ''}`
    throw new Unreachable(`${method} ${path} : ${clip(said.trim(), DETAIL_MAX)}`, !NEVER_SENT.test(said), true)
  }
  const status: number = answer.status
  if (status === 304 || status === 204) return { status, body: undefined }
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
      [isPull, () => pullThreads($, held, now)],
      [isPull, () => pullReleve($, held, now)],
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
    // Sur quelles machines de rendu ; absent : fermée, ou hors d'un terminal connu.
    renders: isOpen ? rendersOf(entry.term, machine) : undefined,
    // Comment la rejoindre sur sa machine ; null : fermée, ou hors d'un terminal connu.
    terminal: isOpen ? joinOf(entry.term?.join) : null,
    // La version du mod qu'elle a chargée ; null : fermée, ou un mod d'avant la 0.69.0.
    mod: isOpen && typeof entry.mod === 'string' && MOD_VERSION.test(entry.mod) ? entry.mod : null,
    // Son adresse dans Claude (pilotage à distance) ; absent : fermée, ou elle n'en a pas.
    link: isOpen && typeof entry.link === 'string' && LINK.test(entry.link) ? entry.link : undefined,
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
// fermée de chaque rôle (la page « équipe » de yah propose de la reprendre ; le réveil de l'autre machine la
// compare à la sienne) ; une inscription sans battement (at) lisible est omise. Une session ouverte y est même
// avant son premier message ; la dernière fermée d'un rôle, même sans transcript, avec resumable: false ; les
// autres fermées, seulement avec leur transcript. Ses lettres et ses demandes, yah les tire des fils.
// sig : ce qui la change, hors du battement des sessions ouvertes, qui bouge sans cesse.
export async function snapshotOf($: any, now: number) {
  const order = (a: { session: { closedAt: number | null; at: number } }, b: typeof a) =>
    (Number(a.session.closedAt !== null) - Number(b.session.closedAt !== null)) || b.session.at - a.session.at
  const sorted = (await registryEntries($))
    .filter(({ entry }) => typeof entry.sid === 'string' && SID.test(entry.sid) && time(entry.at) !== null)
    .map(({ entry, hasTranscript }) => ({ entry, hasTranscript, session: sessionOf(entry, now, Y.config!.machine) }))
    .sort(order)
  const lastClosed = new Map<string, (typeof sorted)[number]>()
  for (const one of sorted) {
    if (one.session.closedAt === null || !one.entry.role) continue
    const known = lastClosed.get(key(one.entry.role))
    if (!known || one.session.closedAt > known.session.closedAt!) lastClosed.set(key(one.entry.role), one)
  }
  const kept = new Set(lastClosed.values())
  const listed = [...sorted.filter(one => one.session.closedAt === null), ...kept, ...sorted.filter(one => one.session.closedAt !== null && !kept.has(one) && one.hasTranscript)]
    .slice(0, MAX_SESSIONS)
    .sort(order)
  const sessions = []
  for (const { entry, hasTranscript, session } of listed) {
    const cwd = await cwdOf($, entry, session.closedAt === null)
    sessions.push({ ...session, ...(cwd ? { cwd } : {}), ...(session.closedAt !== null && !hasTranscript ? { resumable: false } : {}) })
  }
  // La version tirée sur la machine : celle de son disque.
  const { version: mod } = await diskMod($)
  const sig = JSON.stringify({ mod, sessions: sessions.map(one => ({ ...one, at: one.closedAt === null ? 0 : one.at })) })
  return { mod, sessions, sig }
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
  const { seq, machines, departures } = reply.body ?? {}
  if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(machines)) {
    throw new Error(`GET /sessions : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
  }
  const others = machines.filter((one: any) => one?.machine !== Y.config!.machine)
  await writeAtomic($, sessionsPath(), JSON.stringify({ source: source(), seq, fullAt: isFull ? now : cache.fullAt, machines: others, departures }))
}

// Les départs que yah a constatés, toutes machines confondues (departs.ts), crus dans leur forme seulement ;
// aucun d'un yah qui ne les rend pas.
export async function yahDepartures($: any): Promise<{ role: string; at: number; sid: string; machine: string }[]> {
  if (!Y.config) return []
  const cache = await readJson($, sessionsPath())
  if (cache?.source !== source() || !Array.isArray(cache.departures)) return []
  const soon = (await $.clock.now()) + MACHINE_STALE_MS
  return cache.departures.filter((one: any) => typeof one?.role === 'string' && SHORT.test(one.role) && typeof one.at === 'number' && one.at <= soon
    && typeof one.sid === 'string' && SID.test(one.sid) && typeof one.machine === 'string' && MACHINE.test(one.machine))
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
  const current = await renamer($)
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
          sid: one.sid, role: typeof one.role === 'string' ? current(one.role) : undefined, name: one.name ?? undefined,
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
// fiche l'emporte ; sans fiche, le groupe que yah donne au rôle actif de ce nom, adopté ici ou non.
export async function roleReservedElsewhere($: any, name: string, ficheGroup: string | undefined): Promise<string | undefined> {
  if (ficheGroup !== undefined) return reservedElsewhere($, ficheGroup)
  const actor = (await actorRows($)).find(one => one.status === 'active' && key(one.name) === key(name))
  return actor?.group ? reservedElsewhere($, actor.group) : undefined
}

// ---------- Courrier ----------

// yah garde une Idempotency-Key 7 jours : au-delà, un message de la file n'est plus renvoyé.
const QUEUE_MS = 7 * 24 * 3600_000
const SUBJECT_MAX = 120
// L'adresse de la personne, et l'expéditrice de ce qu'elle écrit (définie avec les fils).
export { PERSON }

// Le reflet, sur le poste, d'une réponse de la personne au bandeau que sa session garde tant que yah
// ne l'a pas reçue (vues.ts) : si la session se ferme avant, la session du bail dit ce qui est perdu.
type Reflected = { key: string; at: number; sid: string; where: string; body: { subject: string } }

// Le reflet d'un geste gardé dans l'état d'une session (une réponse de la personne au bandeau) : jamais
// envoyé d'ici ; si la session se ferme avant de l'envoyer, la session du bail dit ce qui est perdu
// (sweepQueue).
export async function reflect($: any, one: { key: string; at: number; where: string; subject: string }) {
  await writeAtomic($, `${queueDir()}/${one.at}-${one.key}.json`, JSON.stringify({ key: one.key, at: one.at, sid: S.sid, where: one.where, body: { subject: one.subject } }))
}

export async function unreflect($: any, one: { key: string; at: number }) {
  await $.fs.remove(`${queueDir()}/${one.at}-${one.key}.json`).catch(() => undefined)
}

function queueDir() {
  return `${dir()}/file`
}

// Un geste vient de changer un fil : la session qui tient le bail relève les fils à son prochain
// battement, sans attendre SYNC_MS (la destinataire peut être une session d'ici).
function soonPath() {
  return `${dir()}/tot`
}

export async function yahSoon($: any) {
  await writeAtomic($, soonPath(), '')
}

// Les reflets de la file sur le poste : ce qu'une session fermée laisse ne partira plus (sa file vivait
// dans son état) ; dit à la personne, puis retiré. Un fichier qui n'a pas la forme d'un reflet est mis
// de côté, et dit. Rien n'est jamais envoyé d'ici.
async function sweepQueue($: any, now: number) {
  if (!(await $.fs.exists(queueDir()))) return
  const names = (await $.fs.list(queueDir())).filter((one: any) => one.kind === 'file' && one.name.endsWith('.json')).map((one: any) => one.name).sort()
  for (const name of names) {
    const path = `${queueDir()}/${name}`
    const one: Reflected | undefined = await readJson($, path)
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

// ---------- Fils ----------
// La session du bail relève les en-têtes des fils de toute la machine (sans les corps) et garde ce qui
// vit encore ; chaque session en calcule ses vues (threads.ts). Relève complète (since=0) de loin en
// loin : un fil qui ne vit plus en sort.

function threadsPath() {
  return `${dir()}/fils.json`
}

// La forme des en-têtes gardés : 2 depuis que yah rend reminders, returnsOn et urgency. Un cache d'une autre
// forme est relevé en entier, une fois : aucun en-tête d'avant ne reste sans eux.
const THREADS_SHAPE = 2
type ThreadsCache = { source: string; shape: number; seq: number; fullAt: number; threads: Header[] }

export async function pullThreads($: any, held: Held, now: number) {
  const saved: ThreadsCache | undefined = await readJson($, threadsPath())
  const isKnown = saved?.source === source() && saved?.shape === THREADS_SHAPE && Number.isSafeInteger(saved?.seq)
  const isFull = !isKnown || now - (saved.fullAt ?? 0) >= FULL_MS
  const kept = new Map<number, Header>(isFull ? [] : saved!.threads.map(one => [one.id, one]))
  const since = isFull ? 0 : saved!.seq
  let after = 0
  for (;;) {
    const reply = await call($, 'GET', `/threads?since=${since}&limit=${PAGE}${after ? `&after=${after}` : ''}`, { held })
    if (reply.status === 304) {
      // Rien depuis le repère. Sur une relève complète (since=0), rien ne vit : le cache est vide, mais relevé.
      if (isFull) await writeAtomic($, threadsPath(), JSON.stringify({ source: source(), shape: THREADS_SHAPE, seq: since, fullAt: now, threads: [] }))
      return
    }
    const { seq, more, threads } = reply.body ?? {}
    if (reply.status !== 200 || !Number.isSafeInteger(seq) || !Array.isArray(threads)) {
      throw new Error(`relève des fils : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
    }
    for (const one of threads) {
      if (!isHeader(one)) {
        await logOnce($, `yah : en-tête de fil hors forme, ignoré (${clip(JSON.stringify(one), 200)})`)
        continue
      }
      if (isLive(one)) kept.set(one.id, one)
      else kept.delete(one.id)
      after = Math.max(after, one.seq)
    }
    if (more === true && threads.length) continue
    await writeAtomic($, threadsPath(), JSON.stringify({ source: source(), shape: THREADS_SHAPE, seq, fullAt: isFull ? now : saved!.fullAt, threads: [...kept.values()] }))
    return
  }
}

function isHeader(one: any): one is Header {
  return !!one && Number.isSafeInteger(one.id) && Number.isSafeInteger(one.seq) && Number.isSafeInteger(one.version)
    && (one.kind === 'info' || one.kind === 'demande') && typeof one.subject === 'string' && Array.isArray(one.readers)
}

// Un en-tête rendu par un geste de cette session, porté aussitôt dans le cache, sans toucher à son repère :
// la relève suivante le redonne de toute façon. Un en-tête plus ancien que celui du cache ne le remplace pas.
export async function noteHeader($: any, header: Header) {
  const saved: ThreadsCache | undefined = await readJson($, threadsPath())
  if (saved?.source !== source()) return
  const known = saved.threads.find(one => one.id === header.id)
  if (known && known.seq >= header.seq) return
  const others = saved.threads.filter(one => one.id !== header.id)
  await writeAtomic($, threadsPath(), JSON.stringify({ ...saved, threads: isLive(header) ? [...others, header] : others }))
}

// Les en-têtes relevés sur ce poste (vide tant que la session du bail n'a rien relevé).
export async function threadHeaders($: any): Promise<Header[]> {
  if (!Y.config) return []
  const saved: ThreadsCache | undefined = await readJson($, threadsPath())
  if (saved?.source !== source()) return []
  // Un en-tête relevé juste avant un renommage porte encore l'ancien nom.
  const current = await renamer($)
  return saved.threads.map(one => ({
    ...one, author: current(one.author), assignee: current(one.assignee), to: one.to && 'actor' in one.to ? { actor: current(one.to.actor) } : one.to,
    last: one.last && { ...one.last, author: current(one.last.author) }, readers: one.readers.map(reader => ({ ...reader, actor: current(reader.actor) })),
  }))
}

// Des fils avec leurs messages, ceux que cette session peut lire (les autres manquent) ; yah injoignable
// ou un refus : une erreur.
export async function yahThreads($: any, ids: number[]): Promise<Thread[]> {
  if ((await yahState($)) !== 'ready') throw new Error(`pas de client yah : ${Y.told || 'coupé'}`)
  const wanted = [...new Set(ids)]
  if (!wanted.length || wanted.length > 50 || !wanted.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('il faut 1 à 50 numéros de fil')
  const reply = await call($, 'GET', `/threads?ids=${wanted.join(',')}`, { isSession: true, isForbiddenAnswer: true })
  if (reply.status !== 200 || !Array.isArray(reply.body?.threads)) throw new Error(`yah ne rend pas les fils ${wanted.join(', ')} (${reply.status}) : ${detailOf(reply)}`)
  return reply.body.threads.filter((one: any): one is Thread => isHeader(one) && Array.isArray((one as any).messages))
}

// L'historique (GET /history) : les demandes closes et les infos, du plus récent au plus ancien, chacune
// avec son résultat (400 caractères au plus) ; yah n'y rend que ce à quoi le rôle de la session, ou un
// rôle sous lui, a pris part. next : le repère de la page suivante (before), null à la fin.
export type Finished = Header & { result: string | null }
export type HistoryAsk = { q?: string; actor?: string; since?: number; until?: number; before?: string; limit?: number }
export async function yahHistory($: any, ask: HistoryAsk): Promise<{ threads: Finished[]; next: string | null }> {
  if ((await yahState($)) !== 'ready') throw new Error(`pas de client yah : ${Y.told || 'coupé'}`)
  const query = Object.entries(ask).filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join('&')
  const reply = await call($, 'GET', `/history${query ? `?${query}` : ''}`, { isSession: true, isForbiddenAnswer: true })
  if (reply.status !== 200 || !Array.isArray(reply.body?.threads)) throw new Error(`yah ne rend pas l'historique (${reply.status}) : ${detailOf(reply)}`)
  const next = reply.body.next
  if (next !== null && typeof next !== 'string') throw new Error(`yah rend un repère de page illisible : ${clip(JSON.stringify(next), 60)}`)
  return { threads: reply.body.threads.filter(isHeader), next }
}

// L'accusé de lecture d'un fil jusqu'à ce message, posé quand son corps vient d'entrer dans le contexte
// (outil read). Une erreur est dite, sans retenir : le fil reste en Nouvelles, et sera relu.
export async function yahThreadRead($: any, id: number, upTo: number, channel?: 'bandeau'): Promise<void> {
  const reply = await call($, 'POST', `/threads/${id}/read`, { body: { upTo }, isWrite: true, channel, isForbiddenAnswer: true })
  if (reply.status !== 200) throw new Error(`accusé de lecture du fil ${id} refusé (${reply.status}) : ${detailOf(reply)}`)
}

// Les gestes sur les fils. Chacun rend l'en-tête du fil après le geste ; un refus de yah lève une erreur
// qui le dit (Unreachable si yah ne répond pas : l'appelant décide de garder ou non).
export type Opening = {
  kind: 'demande'; to: { actor: string }; subject: string; text?: string
  priority?: 'P1' | 'P2' | 'P3'; due?: string; ref?: string; owner?: string; queue?: 'now' | 'later'
}

// Un POST part toujours sous une Idempotency-Key. Sans réponse sûre (délai, coupure, 5xx), il est rejoué
// sous la même clé, MAYBE_TRIES fois en tout : yah ne le double pas. Le doute qui reste lève l'erreur
// d'origine (isMaybeDone) : l'appelant dit « peut-être parti ». Un PATCH n'est pas rejoué.
async function threadGesture($: any, method: string, path: string, body: unknown, options: { channel?: 'bandeau' | 'invite'; version?: number; idempotencyKey?: string } = {}): Promise<Header> {
  if ((await yahState($)) !== 'ready') throw new Error(`pas de client yah : ${Y.told || 'coupé'}`)
  const idempotencyKey = options.idempotencyKey ?? (method === 'POST' ? crypto.randomUUID() : undefined)
  const headers: Record<string, string> = {
    ...(options.version !== undefined ? { 'If-Match': `"${options.version}"` } : {}),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  }
  let reply: Reply
  for (let attempt = 1; ; attempt++) {
    try {
      reply = await call($, method, path, { body, headers, isWrite: true, channel: options.channel as any, isForbiddenAnswer: true })
      break
    } catch (err: any) {
      if (!idempotencyKey || !isMaybeDone(err) || attempt >= MAYBE_TRIES) throw err
      await $.clock.sleep(MAYBE_GAP_MS)
    }
  }
  if ((reply.status !== 200 && reply.status !== 201) || !isHeader(reply.body)) throw new ThreadRefused(reply.status, `${method} ${path} refusé par yah (${reply.status}) : ${detailOf(reply)}`, reply.body?.detail?.code)
  await noteHeader($, reply.body).catch((err: any) => logOnce($, `yah : cache des fils non mis à jour (${err?.message ?? err})`))
  await yahSoon($).catch((err: any) => logOnce($, `yah : relève avancée non demandée (${err?.message ?? err})`))
  return reply.body
}

// Un geste refusé par yah, avec son statut (412 : le fil a changé entre-temps).
export class ThreadRefused extends Error {
  status: number
  code?: string
  constructor(status: number, message: string, code?: unknown) {
    super(message)
    this.status = status
    if (typeof code === 'string') this.code = code
  }
}

export function openThread($: any, opening: Opening, options: { channel?: 'invite'; idempotencyKey?: string } = {}) {
  return threadGesture($, 'POST', '/threads', opening, options)
}
export function writeThread($: any, id: number, message: { text?: string; choice?: number; upTo?: number }, options: { channel?: 'bandeau'; idempotencyKey?: string } = {}) {
  return threadGesture($, 'POST', `/threads/${id}/messages`, message, options)
}
// yah exige la version lue (If-Match) pour clore un fil : 428 sans elle.
// upTo : pour la personne (canal bandeau), le dernier message qu'elle avait sous les yeux.
export function closeThread($: any, id: number, status: 'faite' | 'abandonnee', result: string, options: { channel?: 'bandeau'; version: number; idempotencyKey?: string; upTo?: number }) {
  const { upTo, ...rest } = options
  return threadGesture($, 'POST', `/threads/${id}/close`, { status, result, ...(upTo !== undefined ? { upTo } : {}) }, rest)
}
export function reopenThread($: any, id: number, text: string, options: { idempotencyKey?: string } = {}) {
  return threadGesture($, 'POST', `/threads/${id}/reopen`, { text }, options)
}

// ---------- Les outils des sessions ----------
// send, role, task et ask vivent dans yah. GET /tools rend leurs consignes (description, inputSchema) et here,
// les paramètres auxquels le mod répond lui-même sur sa machine ; la dernière réponse est gardée sur le poste,
// pour déclarer les outils quand yah ne répond pas au démarrage. POST /tools/{nom} exécute un appel.

export const TOOL_NAMES = ['send', 'role', 'task', 'ask'] as const
export type ToolName = typeof TOOL_NAMES[number]
export type ToolDef = { name: ToolName; description: string; inputSchema: Record<string, unknown>; here: string[] }
export type Tools = { version: string; tools: ToolDef[] }
// then : ce que le mod fait ensuite sur sa machine (prendre un rôle, adopter un groupe).
export type ToolReply = { text: string; threads: Header[]; then: { take?: string; adopt?: string }; version: string }
// L'issue d'un appel : la réponse ; un refus, la phrase de yah pour la session ; une question à poser à la personne.
export type ToolAnswer = { kind: 'done'; reply: ToolReply } | { kind: 'refused'; text: string } | { kind: 'confirm'; title: string; message: string; options: string[] }

function toolsPath() {
  return `${dir()}/outils.json`
}

// Les quatre outils, chacun une fois ; sinon une erreur qui dit ce qui manque.
function toolsOf(raw: any): Tools {
  const list: any[] = Array.isArray(raw?.tools) ? raw.tools : []
  const isDef = (one: any) => TOOL_NAMES.includes(one?.name) && typeof one.description === 'string' && one.description.trim() !== ''
    && !!one.inputSchema && typeof one.inputSchema === 'object' && Array.isArray(one.here) && one.here.every((name: unknown) => typeof name === 'string')
  const names = list.map(one => one?.name)
  if (typeof raw?.version !== 'string' || !raw.version || !list.every(isDef) || names.length !== TOOL_NAMES.length || !TOOL_NAMES.every(name => names.includes(name))) {
    throw new Error(`outils de yah hors forme (il faut version, et ${TOOL_NAMES.join(', ')} une fois chacun) : ${clip(JSON.stringify(raw), 200)}`)
  }
  return { version: raw.version, tools: list.map(one => ({ name: one.name, description: one.description, inputSchema: one.inputSchema, here: one.here })) }
}

// Les outils gardés sur le poste pour ce serveur ; undefined s'il n'y en a pas, ou sans client yah. Au
// démarrage, le client n'est pas encore lu : il l'est ici (un fichier local, sans réseau).
export async function savedTools($: any): Promise<Tools | undefined> {
  if ((await yahState($)) !== 'ready') return undefined
  const saved = await readJson($, toolsPath())
  return saved?.source === source() ? toolsOf(saved) : undefined
}

// Les outils tels que yah les donne à l'instant, gardés sur le poste.
export async function yahTools($: any): Promise<Tools> {
  if ((await yahState($)) !== 'ready') throw new Unreachable(`pas de client yah : ${Y.told || 'coupé'}`, false)
  const reply = await call($, 'GET', '/tools')
  if (reply.status !== 200) throw new Error(`GET /tools refusé par yah (${reply.status}) : ${detailOf(reply)}`)
  const tools = toolsOf(reply.body)
  await writeAtomic($, toolsPath(), JSON.stringify({ source: source(), ...tools }))
  return tools
}

// Un appel d'outil, au nom de la session (Yah-Role, Yah-Session), sous sa clé : sans réponse sûre, il est
// rejoué sous la même clé, MAYBE_TRIES envois en tout, et le doute qui reste lève l'erreur d'origine
// (isMaybeDone). Les en-têtes rendus vont aussitôt au cache, et la relève est avancée : un fil, un texte ou
// un rôle a pu changer.
export async function callTool($: any, name: ToolName, args: Record<string, unknown>, isConfirmed: boolean, idempotencyKey: string): Promise<ToolAnswer> {
  if ((await yahState($)) !== 'ready') throw new Unreachable(`pas de client yah : ${Y.told || 'coupé'}`, false)
  const body = { arguments: args, ...(isConfirmed ? { confirmed: true } : {}) }
  let reply: Reply
  for (let attempt = 1; ; attempt++) {
    try {
      reply = await call($, 'POST', `/tools/${name}`, { body, headers: { 'Idempotency-Key': idempotencyKey }, isWrite: true, isForbiddenAnswer: true })
      break
    } catch (err: any) {
      if (!isMaybeDone(err) || attempt >= MAYBE_TRIES) throw err
      await $.clock.sleep(MAYBE_GAP_MS)
    }
  }
  const detail = reply.body?.detail
  if (reply.status === 422 && typeof detail === 'string') return { kind: 'refused', text: detail }
  if (reply.status === 409 && detail?.code === 'confirm' && typeof detail.message === 'string' && Array.isArray(detail.options) && detail.options.length) {
    return { kind: 'confirm', title: String(detail.title ?? ''), message: detail.message, options: detail.options.map(String) }
  }
  const said = reply.body
  if (reply.status !== 200 || typeof said?.text !== 'string' || !Array.isArray(said.threads) || typeof said.version !== 'string' || !said.then || typeof said.then !== 'object') {
    throw new Error(`POST /tools/${name} refusé par yah (${reply.status}) : ${detailOf(reply)}`)
  }
  const threads: Header[] = said.threads.filter(isHeader)
  for (const one of threads) await noteHeader($, one).catch((err: any) => logOnce($, `yah : cache des fils non mis à jour (${err?.message ?? err})`))
  await yahSoon($).catch((err: any) => logOnce($, `yah : relève avancée non demandée (${err?.message ?? err})`))
  const then = { ...(typeof said.then.take === 'string' ? { take: said.then.take } : {}), ...(typeof said.then.adopt === 'string' ? { adopt: said.then.adopt } : {}) }
  return { kind: 'done', reply: { text: said.text, threads, then, version: said.version } }
}

// ---------- Remise et pause ----------

function deliveryPath() {
  return `${dir()}/remise.json`
}

// Une page du site du yah de ce poste.
function sitePage(path: string): string {
  if (!Y.config) throw new Error('pas de client yah')
  return `${Y.config.url.replace(/\/+$/, '')}${path}`
}

// La page /boite, où la personne répond de partout.
export function boitePage(): string {
  return sitePage('/boite')
}

// Un échange entier sur la page /historique, trouvé par son numéro.
export function historyPage(id: number): string {
  return sitePage(`/historique?voir=tout&q=${id}`)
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

// ---------- La relève ----------
// La session du bail relève dans le cache (store.ts) les textes (GET /texts, par pages), les rôles
// (GET /actors) et les groupes (GET /projects), chacun depuis son repère ; tout, de loin en loin
// (FULL_MS) : une relève complète remplace sa part du cache, une fois lue jusqu'au bout. Un texte est
// réduit à du texte brut (plainText), 256 Kio au plus.
// Le cache ne s'écrit qu'une fois chaque route lue en entier : jusque-là, les sessions gardent les
// consignes qu'elles ont (register.tsx). Ensuite, une route qui échoue laisse sa part telle quelle ;
// l'erreur va au journal, et un 404 (un yah qui ne sert pas encore la route) en alerte. Puis la session
// écrit le .claude/session.json des dossiers de travail des groupes adoptés (syncWorkFolders).

type Part = 'texts' | 'actors' | 'projects'

function emptyFeed<T>(): Feed<T> {
  return { since: 0, fullAt: 0, items: {} }
}

function readyReleve(raw: any): Releve {
  const feed = (one: any) => (Number.isSafeInteger(one?.since) && typeof one?.fullAt === 'number' && one?.items && typeof one.items === 'object' ? one : emptyFeed())
  if (raw?.source === source()) return { source: raw.source, texts: feed(raw.texts), actors: feed(raw.actors), projects: feed(raw.projects) }
  return { source: source(), texts: emptyFeed(), actors: emptyFeed(), projects: emptyFeed() }
}

function isCardName(name: unknown): name is string {
  return typeof name === 'string' && SHORT.test(name) && !/^[_.]/.test(name)
}

function isGroup(name: unknown): name is string {
  return typeof name === 'string' && GROUP.test(name)
}

// Ce que la relève fait d'un élément d'une route : [clé, valeur] à garder ; undefined, ce n'est pas de
// ceux que le mod lit ; une phrase, laissé, et dit au journal.
type Taken<T> = [string, T] | string | undefined

// Un texte de yah tel que le cache le garde. Trop long : laissé.
function takeText(raw: any): Taken<Text> {
  const kind = raw?.kind
  const owner = kind === 'card' ? raw.role : raw?.group
  if (!(kind === 'card' ? isCardName(owner) : (kind === 'brief' || kind === 'current') && isGroup(owner))) return undefined
  if (!Number.isSafeInteger(raw.version) || raw.version <= 0 || typeof raw.body !== 'string') return undefined
  if (utf8Length(raw.body) > MAX_TEXT) return `yah : ${kind} « ${owner} » version ${raw.version} dépasse ${MAX_TEXT} octets : pas pris`
  const author = raw.author ?? {}
  const text: Text = {
    kind, owner: owner.normalize('NFC'), version: raw.version, body: plainText(raw.body),
    ...(typeof author.machine === 'string' && MACHINE.test(author.machine) ? { machine: author.machine } : {}),
    ...(typeof author.role === 'string' && SHORT.test(author.role) ? { role: author.role } : {}),
    ...(typeof raw.at === 'number' ? { at: raw.at } : {}),
  }
  return [`${kind}/${key(text.owner)}`, text]
}

// Un rôle de yah (pas la personne), par sa clé.
function takeActor(raw: any): Taken<ActorRow> {
  if (raw?.kind !== 'role' || !isCardName(raw.name) || !(raw.group === null || isGroup(raw.group))) return undefined
  if (!(raw.manager === null || isCardName(raw.manager)) || (raw.status !== 'active' && raw.status !== 'archived') || typeof raw.manages !== 'boolean') return undefined
  // Absent : un yah qui ne sait pas renommer.
  if (raw.formerNames !== undefined && !(Array.isArray(raw.formerNames) && raw.formerNames.every(isCardName))) return `yah : anciens noms du rôle « ${raw.name} » hors forme : pas pris`
  const name = raw.name.normalize('NFC')
  return [key(name), { name, group: raw.group, manager: raw.manager === null ? null : raw.manager.normalize('NFC'), status: raw.status, manages: raw.manages, formerNames: raw.formerNames === undefined ? [] : raw.formerNames.map((one: string) => one.normalize('NFC')) }]
}

function takeProject(raw: any): Taken<ProjectRow> {
  if (!isGroup(raw?.name) || (raw.status !== 'active' && raw.status !== 'archived') || !(raw.folder === null || typeof raw.folder === 'string')) return undefined
  return [raw.name, { name: raw.name, status: raw.status, folder: raw.folder }]
}

// Une route, depuis le repère de sa part du cache, ou depuis 0 quand la relève complète est due. replaces : les
// clés que l'élément reçu remplace (un rôle renommé, ses anciens noms). Rend
// la part à jour ; une erreur la laisse telle quelle.
async function pullFeed<T>($: any, part: Part, feed: Feed<T>, take: (raw: any) => Taken<T>, held: Held, now: number, replaces: (one: T) => string[] = () => []): Promise<Feed<T>> {
  const isFull = !feed.fullAt || now - feed.fullAt >= FULL_MS
  const next: Feed<T> = isFull ? { since: 0, fullAt: now, items: {} } : { ...feed, items: { ...feed.items } }
  for (;;) {
    const path = `/${part}?since=${next.since}${part === 'texts' ? `&limit=${PAGE}` : ''}`
    const reply = await call($, 'GET', path, { held })
    if (reply.status === 304) break
    const list = reply.body?.[part]
    if (reply.status !== 200 || !Number.isSafeInteger(reply.body?.seq) || !Array.isArray(list)) {
      if (reply.status === 404) await alertOnce($, `yah ne sert pas GET /${part} (404) : ce yah est plus ancien que ce mod. Les sessions gardent les consignes qu'elles ont ; une session neuve n'en a pas.`)
      throw new Error(`GET /${part} : réponse inattendue (${reply.status}) : ${detailOf(reply)}`)
    }
    for (const raw of list) {
      const one = take(raw)
      if (typeof one === 'string') await logOnce($, one)
      else if (one) {
        for (const gone of replaces(one[1])) delete next.items[gone]
        next.items[one[0]] = one[1]
      }
    }
    next.since = reply.body.seq
    if (reply.body.more !== true || !list.length) break
  }
  return next
}

async function pullReleve($: any, held: Held, now: number) {
  const raw = await readJson($, relevePath())
  const releve = readyReleve(raw)
  const before = JSON.stringify(releve)
  let failure: unknown
  const steps: [Part, () => Promise<void>][] = [
    ['texts', async () => { releve.texts = await pullFeed($, 'texts', releve.texts, takeText, held, now) }],
    ['actors', async () => { releve.actors = await pullFeed($, 'actors', releve.actors, takeActor, held, now, one => (one.formerNames ?? []).map(key)) }],
    ['projects', async () => { releve.projects = await pullFeed($, 'projects', releve.projects, takeProject, held, now) }],
  ]
  for (const [, step] of steps) {
    try {
      await step()
    } catch (err) {
      failure ??= err
      if (err instanceof Stop || (err instanceof Unreachable && err.isNoAnswer)) break
      if (failure !== err) await logOnce($, `yah : ${clip((err as any)?.message ?? err, DETAIL_MAX)}`)
    }
  }
  followRenames(releve)
  const isWhole = releve.texts.fullAt && releve.actors.fullAt && releve.projects.fullAt
  if (isWhole && JSON.stringify(releve) !== before) await writeAtomic($, relevePath(), JSON.stringify(releve))
  if (isWhole) await syncWorkFolders($, releve)
  if (failure) throw failure
}

// ---------- Le client ----------

// Le client yah prêt, sinon une erreur qui dit pourquoi rien n'est écrit.
// ---------- Dossier de travail ----------
// Un groupe adopté peut avoir un dossier de travail (folder dans yah) : le mod y écrit seulement
// .claude/session.json, qui dit à une session de quel groupe elle est. Les fichiers de Claude Code
// (CLAUDE.md, .mcp.json) ne sont pas les siens : il ne les lit ni ne les écrit.

// Le dossier de travail d'un groupe : un chemin sous le dossier des projets (isWorkDir), tel qu'il
// s'écrit et là où il mène, comparé au chemin réel du dossier des projets ; il doit exister ici, il
// n'est jamais créé.
async function workFolder($: any, declared: string): Promise<{ folder: string; root: string } | { refusal: string; isAlert: boolean }> {
  const folder = declared.replace(/\/+$/, '')
  const base = Y.config?.workspaceRoot
  if (!base) return { refusal: 'le client yah est coupé', isAlert: false }
  if (!isWorkDir(folder, base)) return { refusal: `le dossier de travail ${clip(folder, 80)} n'est pas un chemin sous le dossier des projets ${base} (workspaceRoot de client.json), sans dossier caché ni « .. »`, isAlert: true }
  const root = await realOf($, folder)
  if (!root) return { refusal: `le dossier de travail ${folder} n'existe pas ici (il n'est jamais créé)`, isAlert: false }
  const realBase = await realOf($, base)
  if (!realBase) return { refusal: `le dossier des projets ${base} (workspaceRoot de client.json) n'existe pas ici`, isAlert: false }
  if (!isWorkDir(root, realBase)) return { refusal: `le dossier de travail ${folder} mène à ${root}, hors du dossier des projets ${realBase}`, isAlert: true }
  return { folder, root }
}

// Le dossier de travail d'un groupe sur cette machine, d'après le cache de yah : le groupe actif, son dossier
// déclaré et présent ici ; sinon pourquoi il n'y en a pas.
export async function groupFolder($: any, group: string): Promise<{ folder: string } | { refusal: string }> {
  const project = await projectRow($, group)
  if (!project) return { refusal: `le groupe « ${group} » n'est pas dans le cache de yah` }
  if (project.status !== 'active') return { refusal: `le groupe « ${group} » est archivé` }
  if (!project.folder) return { refusal: `le groupe « ${group} » n'a pas de dossier de travail dans yah` }
  const place = await workFolder($, project.folder)
  return 'refusal' in place ? { refusal: place.refusal } : { folder: place.folder }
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

async function syncWorkFolders($: any, releve: Releve) {
  for (const group of await adoptedGroups($)) {
    const project = releve.projects.items[group]
    if (project?.status !== 'active' || !project.folder) continue
    const place = await workFolder($, project.folder)
    if ('refusal' in place) {
      if (place.isAlert) await alertOnce($, `le dossier de travail du groupe « ${group} » : ${place.refusal} ; .claude/session.json n'y est pas écrit.`)
      continue
    }
    try {
      await sessionFile($, group, place.root)
    } catch (err: any) {
      await logOnce($, `yah : dossier de travail du groupe « ${group} » : ${clip(err?.message ?? err, DETAIL_MAX)}`)
    }
  }
}

