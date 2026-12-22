import { entries, isAlive, SID } from './registry'
import { S } from './state'
import { yahDir } from './store'
import { terminal } from './terminal'
import { readJson, writeAtomic } from './util'
import { call, isLeaseHolder, isUnreachable, logOnce, yahMachine } from './yah'

// ---------- Copie d'écran ----------
// Depuis le site de yah, la personne regarde l'écran d'une session, en lecture seule. Le poste seul le permet :
// coupée par défaut, la copie ne part que si son réglage local l'active (screenCopy, dans LOCAL_FILE ; yah ne
// le voit ni ne le change). La session qui tient le bail de la machine demande alors à chaque battement
// lesquelles elle regarde (GET /machines/{m}/screens) ;
// tant qu'il y en a, toutes les SCREEN_MS, elle prend le texte visible du terminal de chacune de cette
// machine, par l'adaptateur (commande screen), et l'envoie (PUT /machines/{m}/screens/{sid}) ; 409 : plus
// personne ne la regarde. Aucune touche n'est jamais envoyée au terminal. Le texte ne passe que par la
// mémoire : rien sur le disque, rien au journal, ni lui ni un extrait (il peut porter un secret). Un yah
// qui ne connaît pas les copies (404) n'est redemandé que toutes les OLD_MS, sans le dire comme une panne.
// Un terminal que l'adaptateur ne sait pas copier : sa session est ignorée. Les sessions dont l'écran vient de
// partir sont notées dans le cache de la machine (WATCHED_FILE) : chacune le montre sous son invite tant
// qu'elle est regardée.

const SCREEN_MS = 2500
export const SCREEN_MAX = 65_536
const OLD_MS = 10 * 60_000
// La liste des regardées vieillit sans battement pour la redemander (le mod rechargé : la boucle de
// l'ancien chargement s'arrête d'elle-même).
const WATCHED_STALE_MS = 15_000

const W = { watched: [] as string[], askedAt: 0, oldAt: 0, isAsking: false, isRunning: false, isShown: false }

// Le réglage du poste, à côté de client.json, que le poste seul décide : {"screenCopy": true}. Un fichier à part :
// client.json refuse un champ inconnu, et les versions en service s'y couperaient.
const LOCAL_FILE = 'local.json'
const LOCAL_FIELDS = ['screenCopy']
const LOCAL = { seen: '', isOn: false }
const WATCHED_FILE = 'regardees.json'

function localPath() {
  return `${S.home}/.config/yah/${LOCAL_FILE}`
}

function watchedPath() {
  return `${yahDir()}/${WATCHED_FILE}`
}

// La copie d'écran permise par le poste : screenCopy vaut true dans LOCAL_FILE. Absent, illisible, autre chose
// que true, ou un fichier que d'autres que son propriétaire peuvent écrire : coupée (dit une fois). Un champ
// inconnu est dit une fois sans rien couper, pour qu'un réglage d'une version plus récente n'arrête pas celle-ci.
async function isScreenCopyOn($: any): Promise<boolean> {
  const path = localPath()
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat?.kind !== 'file') {
    LOCAL.seen = ''
    return (LOCAL.isOn = false)
  }
  const seen = `${stat.mtimeMs}:${stat.size}`
  if (seen !== LOCAL.seen) {
    LOCAL.seen = seen
    LOCAL.isOn = await readScreenCopy($, path)
  }
  return LOCAL.isOn
}

async function readScreenCopy($: any, path: string): Promise<boolean> {
  const listed = await $.process.run(['ls', '-lLn', path])
  const mode = String(listed.stdout).split(/\s+/)[0] ?? ''
  if (listed.exitCode !== 0 || mode[5] !== '-' || mode[8] !== '-' || mode.endsWith('+')) {
    await logOnce($, `copie d'écran coupée : ${path} ne doit être modifiable que par son propriétaire (mode ${mode || 'illisible'} ; chmod 644 ${path})`)
    return false
  }
  const raw = await readJson($, path)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    await logOnce($, `copie d'écran coupée : ${path} n'est pas un objet JSON lisible`)
    return false
  }
  const unknown = Object.keys(raw).filter(one => !LOCAL_FIELDS.includes(one))
  if (unknown.length) await logOnce($, `${path} : champs inconnus de cette version, ignorés : ${unknown.join(', ')}`)
  if (raw.screenCopy !== undefined && typeof raw.screenCopy !== 'boolean') {
    await logOnce($, `copie d'écran coupée : ${path}, screenCopy : true ou false attendu`)
    return false
  }
  return raw.screenCopy === true
}

// Cette session est regardée en ce moment : la session du bail vient d'envoyer son écran.
export async function isWatched($: any): Promise<boolean> {
  const seen = await readJson($, watchedPath())
  return !!seen && Array.isArray(seen.sids) && seen.sids.includes(S.sid) && typeof seen.at === 'number'
    && (await $.clock.now()) - seen.at < WATCHED_STALE_MS
}

async function noteWatched($: any, now: number, sids: string[]) {
  if (!sids.length && !W.isShown) return
  W.isShown = sids.length > 0
  await writeAtomic($, watchedPath(), JSON.stringify({ at: now, sids }))
}

// Au battement, la session tenant le bail : qui regarde quoi, et la boucle des copies si quelqu'un regarde.
export function screensBeat($: any, now: number) {
  if (W.isAsking || (W.oldAt && now - W.oldAt < OLD_MS)) return
  W.isAsking = true
  void askWatched($, now)
    .catch((err: any) => (isUnreachable(err) ? undefined : logOnce($, `copie d'écran : ${err?.message ?? err}`)))
    .finally(() => { W.isAsking = false })
}

async function askWatched($: any, now: number) {
  const machine = yahMachine()
  if (!machine) return
  if (!(await isScreenCopyOn($))) {
    W.watched = []
    return noteWatched($, now, [])
  }
  const reply = await call($, 'GET', `/machines/${machine}/screens`)
  if (reply.status === 404) return stopAll(now)
  W.oldAt = 0
  if (reply.status !== 200 || !Array.isArray(reply.body?.watched)) throw new Error(`GET /machines/${machine}/screens : réponse inattendue (${reply.status})`)
  W.watched = reply.body.watched.filter((one: unknown) => typeof one === 'string' && SID.test(one))
  W.askedAt = now
  if (W.watched.length && !W.isRunning) {
    W.isRunning = true
    void round($)
  }
}

function stopAll(now: number) {
  W.oldAt = now
  W.watched = []
}

async function round($: any) {
  try {
    const now = await $.clock.now()
    if (now - W.askedAt > WATCHED_STALE_MS || !(await isLeaseHolder($)) || !(await isScreenCopyOn($))) W.watched = []
    await noteWatched($, now, W.watched.length ? await sendScreens($, now) : [])
  } catch (err: any) {
    if (!isUnreachable(err)) await logOnce($, `copie d'écran : ${err?.message ?? err}`).catch(() => undefined)
  }
  if (!W.watched.length) {
    W.isRunning = false
    return
  }
  $.clock.after(SCREEN_MS, () => void round($))
}

// Les écrans regardés, envoyés ; rend les sessions dont l'écran est parti.
async function sendScreens($: any, now: number): Promise<string[]> {
  const sent: string[] = []
  const machine = yahMachine()
  if (!machine) return sent
  const here = (await entries($)).filter(one => isAlive(one, now) && one.closedAt === undefined && one.term?.place)
  for (const sid of [...W.watched]) {
    const entry = here.find(one => one.sid === sid)
    if (!entry) continue
    let text: string
    try {
      text = plainScreen(await terminal($, 'screen', entry.term!.place))
    } catch (err: any) {
      // Le message de l'adaptateur, jamais l'écran : la session est ignorée.
      await logOnce($, `copie d'écran : le terminal de la session ${sid} ne se copie pas (${String(err?.message ?? err).slice(0, 200)})`)
      continue
    }
    const reply = await call($, 'PUT', `/machines/${machine}/screens/${sid}`, { body: { text }, isWrite: true })
    if (reply.status === 409) W.watched = W.watched.filter(one => one !== sid)
    else if (reply.status === 404) {
      stopAll(now)
      return sent
    } else if (reply.status !== 204) throw new Error(`PUT /machines/${machine}/screens/${sid} : réponse inattendue (${reply.status})`)
    else sent.push(sid)
  }
  return sent
}

// Le texte brut d'un écran : sans séquence de couleur ni caractère de contrôle (hors saut de ligne et
// tabulation), sans blancs en fin de ligne ni lignes vides au bas ; trop long, sa fin (le bas de l'écran).
export function plainScreen(raw: string): string {
  const text = raw
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n+$/, '')
  const chars = [...text]
  return chars.length > SCREEN_MAX ? chars.slice(-SCREEN_MAX).join('') : text
}
