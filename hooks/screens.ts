import { entries, isAlive, SID } from './registry'
import { terminal } from './terminal'
import { call, isLeaseHolder, isUnreachable, logOnce, yahMachine } from './yah'

// ---------- Copie d'écran ----------
// Depuis le site de yah, la personne regarde l'écran d'une session, en lecture seule. La session qui tient
// le bail de la machine demande à chaque battement lesquelles elle regarde (GET /machines/{m}/screens) ;
// tant qu'il y en a, toutes les SCREEN_MS, elle prend le texte visible du terminal de chacune de cette
// machine, par l'adaptateur (commande screen), et l'envoie (PUT /machines/{m}/screens/{sid}) ; 409 : plus
// personne ne la regarde. Aucune touche n'est jamais envoyée au terminal. Le texte ne passe que par la
// mémoire : rien sur le disque, rien au journal, ni lui ni un extrait (il peut porter un secret). Un yah
// qui ne connaît pas les copies (404) n'est redemandé que toutes les OLD_MS, sans le dire comme une panne.
// Un terminal que l'adaptateur ne sait pas copier : sa session est ignorée.

const SCREEN_MS = 2500
export const SCREEN_MAX = 65_536
const OLD_MS = 10 * 60_000
// La liste des regardées vieillit sans battement pour la redemander (le mod rechargé : la boucle de
// l'ancien chargement s'arrête d'elle-même).
const WATCHED_STALE_MS = 15_000

const W = { watched: [] as string[], askedAt: 0, oldAt: 0, isAsking: false, isRunning: false }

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
    if (now - W.askedAt > WATCHED_STALE_MS || !(await isLeaseHolder($))) W.watched = []
    if (W.watched.length) await sendScreens($, now)
  } catch (err: any) {
    if (!isUnreachable(err)) await logOnce($, `copie d'écran : ${err?.message ?? err}`).catch(() => undefined)
  }
  if (!W.watched.length) {
    W.isRunning = false
    return
  }
  $.clock.after(SCREEN_MS, () => void round($))
}

async function sendScreens($: any, now: number) {
  const machine = yahMachine()
  if (!machine) return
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
    else if (reply.status === 404) return stopAll(now)
    else if (reply.status !== 204) throw new Error(`PUT /machines/${machine}/screens/${sid} : réponse inattendue (${reply.status})`)
  }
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
