import { atom, read, update } from 'claude-code'
import { forPerson, noteAnnounced, newsLine } from './fils'
import { S, T } from './state'
import type { Task, TaskStatus } from './state'
import { bandPlace, viewsOf } from './threads'
import type { BandPlace, Header, Message, Thread } from './threads'
import { NAME_MAX, SUBJECT_MAX, clip, oneLine } from './util'
import { PERSON, ThreadRefused, alert, boitePage, closeThread, isUnanswered, reflect, unreflect, logOnce, mailPause, threadHeaders, writeThread, yahThreadRead, yahThreads } from './yah'

// ---------- Les fils à l'écran ----------
// L'affichage du mod (bandeau, vue d'ensemble, panneau des tâches) lit des tâches (state.ts, Task).
// Pour une session qui tient un rôle, elles viennent des fils : « maintenant » et « plus tard » de ses
// vues, et ce que le rôle a posé à la personne (questions ouvertes, infos qu'elle n'a pas lues). Leur
// numéro est celui du fil. Une session sans rôle n'a que sa liste du poste.

// Le texte d'une question ou d'une info du bandeau (tous ses messages écrits), le dernier message du fil
// au moment de la relève (upTo de la réponse : yah la refuse si un autre a écrit depuis) et la machine
// d'où le bandeau vaut la personne : relevés à part (le bandeau n'en a que l'en-tête), gardés tant que
// le fil ne bouge pas.
const bodies = new Map<number, { last: number; text: string; place: BandPlace }>()

// Le numéro d'une demande tel que la personne le voit : « n° » et ses trois derniers chiffres, ceux
// qu'elle dit à la session (« termine 852 » ; outils task, ask et send). Entier quand une autre demande
// de l'écran (files, bandeau, réponses à relire, among : les lignes de l'historique) finit par les mêmes
// trois chiffres. Les sessions et les outils gardent le numéro entier.
export function shortNumber(id: number, among: { id: number }[] = []): string {
  const tail = (n: number) => String(n).padStart(3, '0').slice(-3)
  const isShared = [...T.mine, ...T.news, ...T.later, ...T.awaited, ...T.band, ...T.reread, ...among].some(one => one.id !== id && tail(one.id) === tail(id))
  return `n° ${isShared ? id : tail(id)}`
}

// Ce que le bandeau montre d'un fil : son premier message, puis chaque message écrit après, avec son auteur.
function bandText(thread: Thread): string {
  const [first, ...rest] = thread.messages
  const said = (one: Message) => one.author === PERSON ? 'toi' : one.author === null ? 'yah' : `« ${one.author} »`
  return [first?.text ?? '', ...rest.filter(one => one.text).map(one => `— ${said(one)} (n° ${one.id}) : ${one.text}`)].join('\n\n')
}

// Ce que la session a écrit dans le tour juste avant de poser sa question (askedAfter) : montré sous la
// question dans la vue d'ensemble, jamais renvoyé à la session. Dans son état, par numéro de fil.
const askedContexts = atom({ plugin: 'yah', key: 'askedContexts' } as const, {} as Record<string, string>, { shape: 'asked-contexts-1' })

export async function noteAskedContext($: any, id: number, context: string | undefined) {
  if (context) await update($, askedContexts, (known: Record<string, string>) => ({ ...known, [String(id)]: context }))
}

// Les réponses proposées d'une question, telles que le bandeau les montre : une ligne chacune.
function optionsOf(one: Header): string[] {
  return (one.options ?? []).map(option => oneLine(option, NAME_MAX))
}

function asTask(one: Header, status: TaskStatus): Task {
  return {
    id: one.id, thread: one.id, subject: oneLine(one.subject, SUBJECT_MAX), status, by: one.author === PERSON ? 'la personne' : (one.author ?? '?'),
    createdAt: one.at, updatedAt: one.changedAt,
    ...(one.channel === 'invite' ? { isRequest: true } : {}),
    ...(one.priority ? { priority: one.priority } : {}), ...(one.due ? { due: one.due } : {}),
    ...(one.ref ? { ref: one.ref } : {}), ...(one.owner ? { owner: oneLine(one.owner, NAME_MAX) } : {}),
    ...(one.blocking ? { blocking: true } : {}), ...(one.starred ? { starred: true } : {}),
    ...(one.urgency ? { urgency: one.urgency } : {}), ...(one.returnsOn ? { returnsOn: one.returnsOn } : {}),
    ...(one.reminders?.length ? { reminders: one.reminders } : {}),
  }
}

// Ce qui empêche la personne de répondre d'ici, dit à la place des boutons ; undefined : elle le peut.
function heldOf(one: Header, body: { place: BandPlace } | undefined, waiting: BandGesture | undefined): string | undefined {
  if (waiting) return `Ta réponse « ${clip(waiting.said, 80)} » n'est pas encore partie : yah ne répond pas. Elle repart seule.`
  if (!body) return 'Texte en cours de relève : un instant.'
  return elsewhere(body.place, one.kind === 'info')
}

// Le bandeau ne vaut pas la personne sur ce fil depuis cette machine (bandPlace) : où répondre ; undefined, ici.
function elsewhere(place: BandPlace, isInfo: boolean): string | undefined {
  const gesture = isInfo ? '« Lu »' : 'réponds'
  if (place.passedBy) return `Passée à toi depuis la machine ${place.passedBy} : ${gesture} sur ${boitePage()}.`
  if (place.machine === S.machine) return undefined
  return `${isInfo ? 'Écrite' : 'Posée'} depuis la machine ${place.machine ?? '?'} : ${gesture} sur ${boitePage()}.`
}

// Ce que l'affichage montre d'un rôle : ses tâches en « maintenant » (hors demandes tapées, qui sont le
// tour lui-même), ses Nouvelles, son « plus tard », son « J'attends » (avec le rôle qui porte chacune),
// et le bandeau (questions d'abord, puis infos).
export async function screenOf($: any): Promise<{ mine: Task[]; news: Task[]; later: Task[]; awaited: Task[]; band: Task[] } | undefined> {
  if (!S.role) return undefined
  const views = viewsOf(S.role, await threadHeaders($))
  const contexts = await read($, askedContexts)
  const pending = await read($, pendingBand)
  const band = (await forPerson($))
    .sort((a, b) => Number(b.kind === 'demande') - Number(a.kind === 'demande') || a.id - b.id)
    .map(one => {
      const body = bodies.get(one.id)
      const held = heldOf(one, body, pending.find(item => item.id === one.id))
      return {
        ...asTask(one, one.kind === 'demande' ? 'to_you' : 'to_read'),
        result: body?.text ?? '(texte en cours de relève)',
        ...(one.options ? { options: optionsOf(one) } : {}),
        ...(contexts[String(one.id)] ? { context: contexts[String(one.id)] } : {}),
        ...(held ? { held } : {}),
      }
    })
  // Les contextes des questions qui ne sont plus au bandeau sont oubliés.
  const live = new Set(band.map(one => String(one.id)))
  if (Object.keys(contexts).some(id => !live.has(id))) {
    await update($, askedContexts, (known: Record<string, string>) => Object.fromEntries(Object.entries(known).filter(([id]) => live.has(id))))
  }
  return {
    mine: views.now.filter(one => one.channel !== 'invite').map(one => asTask(one, 'pending')),
    news: views.news.map(one => asTask(one, 'pending')),
    later: views.later.map(one => asTask(one, 'pending')),
    awaited: views.waiting.map(one => ({ ...asTask(one, 'pending'), ...(one.assignee ? { carrier: one.assignee } : {}) })),
    band,
  }
}

// Relève les corps manquants du bandeau (au battement, hors du dessin).
export async function fetchBandBodies($: any) {
  if (!S.role || !S.isStarted) return
  const wanted = (await forPerson($)).filter(one => bodies.get(one.id)?.last !== (one.last?.id ?? one.id))
  if (!wanted.length) return
  const found = await yahThreads($, wanted.slice(0, 50).map(one => one.id))
  for (const one of found) {
    bodies.set(one.id, { last: one.messages.at(-1)?.id ?? one.id, text: bandText(one), place: bandPlace(one) })
  }
}

// ---------- Les gestes de la personne dans le bandeau ----------

// La réponse « écarter » : la question est close sans réponse.
export const NO_ANSWER = 'pas de réponse : la personne a écarté la question. Ne la repose pas ; avance sans, ou laisse tomber ce qui en dépendait.'

// Un geste de la personne au bandeau, tel qu'il part à yah : sa clé et le dernier message qu'elle avait
// sous les yeux (upTo). Il ne naît que d'une touche de la personne et ne se perd jamais : sans réponse
// de yah, il est gardé dans l'état de la session (jamais dans un fichier qu'une autre session pourrait
// écrire), rejoué sous la même clé, et le bandeau le montre comme pas encore parti ; un reflet dans
// yah/file dit sa perte si la session se ferme avant.
type BandGesture = {
  id: number; key: string; at: number; subject: string; said: string; upTo: number
  gesture: 'read' | 'choice' | 'close'; choice?: number; status?: 'faite' | 'abandonnee'; result?: string; version?: number
}
const pendingBand = atom({ plugin: 'yah', key: 'pendingBand' } as const, [] as BandGesture[], { shape: 'pending-band-1' })
// Au-delà, yah peut avoir oublié sa clé (7 jours) : le geste est abandonné, et dit.
const BAND_KEEP_MS = 7 * 86400000
// Le rejeu des gestes gardés, au plus souvent.
const BAND_REPLAY_MS = 30_000
const replay = { at: 0, isRunning: false }

function sendGesture($: any, one: BandGesture): Promise<Header | void> {
  const options = { channel: 'bandeau' as const, idempotencyKey: one.key }
  if (one.gesture === 'read') return yahThreadRead($, one.id, one.upTo, 'bandeau')
  if (one.gesture === 'choice') return writeThread($, one.id, { choice: one.choice, upTo: one.upTo }, options)
  if (one.version === undefined) throw new Error(`n° ${one.id} : clôture gardée sans sa version.`)
  return closeThread($, one.id, one.status!, one.result!, { ...options, version: one.version, upTo: one.upTo })
}

async function keepGesture($: any, one: BandGesture) {
  if ((await read($, pendingBand)).some(item => item.key === one.key)) return
  await update($, pendingBand, (list: BandGesture[]) => [...list, one])
  await reflect($, { key: one.key, at: one.at, where: 'la session (réponse de la personne au bandeau)', subject: clip(`Réponse : ${one.subject}`, 120) })
}

async function dropGesture($: any, one: BandGesture) {
  await update($, pendingBand, (list: BandGesture[]) => list.filter(item => item.key !== one.key))
  await unreflect($, one)
}

// Ce qui suit un geste accepté : la réponse entre dans la session par un tour ; sa clôture n'est pas
// annoncée une seconde fois, et le rôle l'a lue. Un « Lu » n'a pas de suite.
async function afterGesture($: any, one: BandGesture, after: Header | void) {
  if (one.gesture === 'read') return
  const upTo = after?.last?.id ?? one.id
  await noteAnnounced($, { [String(one.id)]: upTo })
  await yahThreadRead($, one.id, upTo).catch((err: any) => logOnce($, `yah : ${err?.message ?? err}`))
  $.clock.after(100, () => void $.prompt.submit({ text: `La personne a répondu depuis le bandeau :\n- n° ${one.id} « ${one.subject} » : ${one.said}` })
    .catch((err: any) => $.ui.toast(`Réponse non transmise à la session (elle est dans yah) : ${err?.message ?? err}`)))
}

// Envoie un geste du bandeau : true s'il est parti, false s'il est gardé (yah sans réponse). Un refus de
// yah lève une erreur qui le dit ; thread_moved : rien ne part, le bandeau remontre la demande à jour.
async function trySend($: any, one: BandGesture): Promise<boolean> {
  let after: Header | void
  try {
    after = await sendGesture($, one)
  } catch (err: any) {
    if (isUnanswered(err)) {
      await keepGesture($, one)
      return false
    }
    await dropGesture($, one)
    if (err instanceof ThreadRefused && err.code === 'thread_moved') {
      bodies.delete(one.id)
      void fetchBandBodies($).catch((later: any) => logOnce($, `yah : ${later?.message ?? later}`))
      throw new Error(`Le ${shortNumber(one.id)} a changé depuis que tu l'as lu : relis-le, puis réponds. Ta réponse « ${one.said} » n'est pas partie.`)
    }
    throw err
  }
  await dropGesture($, one)
  await afterGesture($, one, after)
  return true
}

// Lu (une info), répondu (un choix ou un texte libre) ou écarté (NO_ANSWER) : le geste part à yah, canal
// bandeau, puis la réponse à la session, comme un tour.
export async function bandAct($: any, id: number, answer: string | undefined) {
  const header = (await forPerson($)).find(one => one.id === id)
  if (!header) throw new Error(`${shortNumber(id)} n'est plus au bandeau.`)
  // Le texte montré, et le dernier message qu'il couvre : la réponse ne couvre que lui.
  const body = bodies.get(id)
  if (!body) throw new Error(`Le texte du ${shortNumber(id)} n'est pas encore relevé : réessaie dans un instant.`)
  const refused = elsewhere(body.place, header.kind === 'info')
  if (refused) throw new Error(refused)
  if ((await read($, pendingBand)).some(one => one.id === id)) throw new Error(`Ta réponse au ${shortNumber(id)} attend encore yah : elle repart seule.`)
  const base = { id, key: crypto.randomUUID(), at: await $.clock.now(), subject: oneLine(header.subject, SUBJECT_MAX), upTo: body.last }
  // Le bouton choisi, par sa place parmi ceux que le bandeau montre.
  const choice = answer === undefined ? -1 : optionsOf(header).indexOf(answer)
  const one: BandGesture = header.kind === 'info'
    ? { ...base, gesture: 'read', said: 'Lu' }
    : answer === undefined || answer === NO_ANSWER
      ? { ...base, gesture: 'close', said: NO_ANSWER, status: 'abandonnee', result: 'écartée sans réponse', version: header.version }
      : choice >= 0
        ? { ...base, gesture: 'choice', said: answer, choice }
        : { ...base, gesture: 'close', said: answer, status: 'faite', result: answer, version: header.version }
  if (!(await trySend($, one))) $.ui.toast(`yah ne répond pas : ta réponse au ${shortNumber(id)} est gardée ici et repart seule ; le bandeau la montre en attente.`)
}

// Au battement : les gestes gardés repartent, du plus ancien au plus récent, sous leur clé ; yah encore
// sans réponse, la suite au prochain passage. À côté du battement, qu'un envoi lent ne retient pas.
export function replayBand($: any, now: number) {
  if (!S.role || replay.isRunning || now - replay.at < BAND_REPLAY_MS) return
  replay.at = now
  replay.isRunning = true
  void (async () => {
    for (const one of [...(await read($, pendingBand))].sort((a, b) => a.at - b.at)) {
      if (now - one.at > BAND_KEEP_MS) {
        await dropGesture($, one)
        await alert($, `ta réponse au n° ${one.id} (« ${clip(one.subject, 120)} ») n'a pas joint yah en 7 jours : abandonnée, jamais partie.`)
        continue
      }
      try {
        if (!(await trySend($, one))) return
      } catch (err: any) {
        $.ui.toast(`Ta réponse au ${shortNumber(one.id)} : ${err?.message ?? err}`)
      }
    }
  })().catch((err: any) => logOnce($, `bandeau, rejeu : ${err?.message ?? err}`)).finally(() => { replay.isRunning = false })
}

// Depuis la vue d'ensemble : le commentaire de la personne sur une tâche de l'une des quatre files,
// envoyé à la session comme un tour ; la tâche reste ouverte.
export async function commentThread($: any, id: number, text: string) {
  const task = [...T.mine, ...T.news, ...T.later].find(one => one.id === id)
  const awaited = task ? undefined : T.awaited.find(one => one.id === id)
  if (!task && !awaited) throw new Error(`La demande n° ${id} n'est plus dans tes files.`)
  const said = task
    ? `La personne commente ta tâche n° ${id} « ${task.subject} » : ${text}`
    : `La personne commente ta demande n° ${id} « ${awaited!.subject} », portée par « ${awaited!.carrier ?? '?'} » : ${text}`
  $.clock.after(100, () => void $.prompt.submit({ text: said })
    .catch((err: any) => $.ui.toast(`Commentaire non transmis : ${err?.message ?? err}`)))
}

// ---------- La ligne et le rappel ----------
// Rien n'entre en silence dans le contexte : une ligne, soumise comme un tour quand la session est au
// repos, annonce les fils nouveaux ; une seule entre deux tours. Le rappel des tâches (« maintenant »
// et trois comptes) n'est soumis qu'à trois moments : l'ouverture, la reprise, et la fin du tour qui
// suit un résumé de la conversation. S'il y a aussi des Nouvelles, un seul tour porte les deux.

// La session a-t-elle eu son rappel d'ouverture ? Dans son état : un rechargement du mod le garde, un
// redémarrage (reprise) non.
const opened = atom({ plugin: 'yah', key: 'opened' } as const, false as boolean, { shape: 'opened-1' })
const R: { isDue: boolean; isLineOut: boolean; star: StarState } = { isDue: false, isLineOut: false, star: { phase: 'idle' } }

// Le rappel des étoilées : « elle lui est rappelée à chaque fin de tour
// jusqu'à ce qu'elle soit finie ». Après la fin d'un tour venu d'ailleurs (la personne, un message),
// armé ; il part STAR_DELAY_MS plus tard si la session est toujours au repos : la personne qui répond
// à la session a le temps de taper, et son tour réarme. Le tour lancé par le rappel n'en lance pas
// d'autre (sinon la session tournerait seule sans fin) ; un tour interrompu (Échap) non plus. Rien en
// pause, ni tant qu'une question de la session attend la personne.
type StarState = { phase: 'idle' } | { phase: 'armed' } | { phase: 'due'; at: number } | { phase: 'out' }
const STAR_DELAY_MS = 2 * 60 * 1000

// Au démarrage (session.start, qui revient à chaque rechargement du mod) : le rappel est dû une fois.
export async function noteStart($: any) {
  if (await read($, opened)) return
  await update($, opened, () => true)
  R.isDue = true
}

// Un résumé de la conversation vient d'être posé : le rappel part à la fin du tour suivant.
export function noteCompacted() {
  R.isDue = true
}

// La fin d'un tour : la ligne soumise a eu son tour ; la suivante peut partir. Le rappel des étoilées
// s'arme, sauf après le tour qu'il a lancé lui-même ou un tour interrompu.
export function noteTurnEnd(isAborted = false) {
  R.isLineOut = false
  R.star = R.star.phase === 'out' || isAborted ? { phase: 'idle' } : { phase: 'armed' }
}

// Les étoilées de « maintenant », une ligne chacune ; undefined s'il n'y en a pas, ou si le rappel
// n'est pas dû.
async function starText($: any, now: number): Promise<string | undefined> {
  if (R.star.phase === 'armed') R.star = { phase: 'due', at: now + STAR_DELAY_MS }
  if (R.star.phase !== 'due' || now < R.star.at || !S.role) return undefined
  const starred = viewsOf(S.role, await threadHeaders($)).now.filter(one => one.starred)
  if (!starred.length) {
    R.star = { phase: 'idle' }
    return undefined
  }
  if ((await forPerson($)).some(one => one.kind === 'demande')) return undefined
  return `★ ${starred.length > 1 ? 'Priorités' : 'Priorité'} de la personne, ${starred.length > 1 ? 'rappelées' : 'rappelée'} jusqu'à ce qu'${starred.length > 1 ? 'elles soient finies' : 'elle soit finie'} :\n`
    + starred.map(one => `— n° ${one.id} « ${oneLine(one.subject, SUBJECT_MAX)} » : continue-la, ou dis à la personne ce qui te bloque (outil ask).`).join('\n')
}

async function remindText($: any): Promise<string | undefined> {
  if (!S.role) return undefined
  const views = viewsOf(S.role, await threadHeaders($))
  const now = views.now.map((one, i) => `${i + 1}. n° ${one.id}${one.priority ? ` (${one.priority})` : ''} ${oneLine(one.subject, SUBJECT_MAX)}`)
  if (!now.length && !views.news.length && !views.later.length && !views.waiting.length) return undefined
  return `Rappel de tes tâches (« ${S.role} ») :\n${now.length ? `Maintenant :\n${now.join('\n')}` : 'Maintenant : rien.'}\n`
    + `Nouvelles : ${views.news.length} · Plus tard : ${views.later.length} · J'attends : ${views.waiting.length} (outil task, action list).`
}

// Au battement, la session au repos : la ligne des Nouvelles et le rappel dû, en un seul tour. Rien en
// pause (le rappel attend la fin de la pause), ni pendant un tour, ni tant que la ligne d'avant n'a pas
// eu le sien.
export async function deliverLine($: any) {
  if (S.busy || S.isOneShot || !S.isStarted || !S.role || R.isLineOut) return
  if (await mailPause($)) return
  const news = await newsLine($)
  const remind = R.isDue ? await remindText($) : undefined
  R.isDue = false
  const star = await starText($, await $.clock.now())
  if (!news && !remind && !star) return
  const text = [news?.text, remind, star].filter(Boolean).join('\n\n')
  R.isLineOut = true
  // Le tour qui porte le rappel des étoilées ne le réarme pas à sa fin.
  if (star) R.star = { phase: 'out' }
  if (news) await noteAnnounced($, news.marks)
  // Sans attendre : la remise attend que la session soit libre, et le battement ne doit jamais rester
  // suspendu à un tour. La ligne n'est pas une lecture : perdue, le fil reste en Nouvelles.
  void $.prompt.submit({ text: news ? text : `✉ ${text}` }).catch((err: any) => {
    R.isLineOut = false
    if (star) R.star = { phase: 'armed' }
    $.ui.toast(`session : ligne non remise (${String(err)})`)
  })
}
