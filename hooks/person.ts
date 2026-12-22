import { S } from './state'
import type { MailKind, Task } from './state'
import { PERSON_HAS_IT, askedAfter, readTasks, refreshTasks, taskLine, taskOwner, writeTasks } from './tasks'
import { clip, plainText } from './util'
import { noteEcho } from './mail'
import { Moved, PERSON, keepBand, keptText, personStates, yahGesture, yahMessage, yahMoved, yahSend } from './yah'

// ---------- Ce que la session attend de la personne ----------
// Une question (ask) ou ce qu'elle doit lire (tell) est une tâche du bandeau (to_you, to_read) et un
// message adressé à « personne » dans yah, relié à la tâche (links.ts) : la personne le voit et y
// répond aussi bien sur /boite (navigateur, téléphone) que dans le bandeau du poste. Sa réponse dans le
// bandeau part à la session sur le moment, et à yah (canal « bandeau ») ; donnée sur /boite, elle
// revient à la session par le courrier, et la tâche quitte le bandeau. Ce qui est clos ailleurs
// (répondu, fermé, retiré) quitte le bandeau de la session au relevé suivant (syncBand).

// La réponse « écarter » du bandeau : la question est fermée dans yah, sans réponse.
export const NO_ANSWER = 'pas de réponse : la personne a écarté la question. Ne la repose pas ; avance sans, ou laisse tomber ce qui en dépendait.'
const TELL_KINDS: MailKind[] = ['info', 'bloque', 'fait']
const ABOUT = /^[a-z0-9][a-z0-9.-]{0,39}$/
const CLOSED = new Set(['répondu', 'fermé', 'retiré'])

export async function taskTool($: any, e: any): Promise<string> {
  const action = String(e.action ?? 'list')
  const now = await $.clock.now()
  const owner = taskOwner()
  const list = await readTasks($)
  if (action === 'ask' || action === 'tell') {
    const subject = plainText(String(e.subject ?? '')).replace(/\s+/g, ' ').trim()
    if (!subject || !e.text) throw new Error(`Il faut subject (le sujet, en une ligne) et text (${action === 'ask' ? 'ta question' : 'ce qu\'elle doit lire'}).`)
    const isAsk = action === 'ask'
    const options = Array.isArray(e.options) ? e.options.map(String).map((one: string) => one.trim()).filter(Boolean) : []
    if (isAsk && (options.length < 2 || options.length > 3 || new Set(options).size !== options.length)) {
      throw new Error('Une question se pose avec options : 2 ou 3 réponses distinctes, la recommandée d\'abord (le texte libre est ajouté d\'office).')
    }
    if (!isAsk && e.options !== undefined) throw new Error('options : seulement pour ask.')
    const kind: MailKind = isAsk ? 'question' : (e.kind === undefined ? 'info' : String(e.kind)) as MailKind
    if (isAsk ? e.kind !== undefined : !TELL_KINDS.includes(kind)) throw new Error(`kind : seulement pour tell, ${TELL_KINDS.join(', ')}.`)
    if (e.about !== undefined && (!isAsk || !ABOUT.test(String(e.about)))) throw new Error('about : pour ask, une clé courte et stable du sujet (minuscules, chiffres, « . » et « - », 40 au plus).')
    const task: Task = {
      id: list.next++, by: 'toi', createdAt: now, updatedAt: now, subject, status: isAsk ? 'to_you' : 'to_read', result: String(e.text),
      ...(isAsk ? { options, context: await askedAfter($) } : {}),
    }
    list.tasks.push(task)
    await writeTasks($, list)
    let sent: any
    try {
      sent = await yahSend($, {
        kind, subject: clip(subject, 120), to: PERSON, text: String(e.text),
        ...(isAsk ? { options: options.map((one: string) => clip(one, 80)) } : {}), ...(e.about !== undefined ? { about: String(e.about) } : {}),
      }, 'la personne', { link: { owner, task: task.id, createdAt: task.createdAt } })
    } catch (err) {
      // Fermée, jamais retirée : la liste a pu partir vers yah entre-temps, et yah refuse une liste
      // d'où sort une tâche ouverte.
      const again = await readTasks($)
      const kept = again.tasks.find(one => one.id === task.id)
      if (kept) Object.assign(kept, { status: 'dropped', result: 'non envoyée', updatedAt: await $.clock.now() })
      await writeTasks($, again)
      await refreshTasks($)
      throw err
    }
    await refreshTasks($)
    const where = sent ? 'au-dessus de son invite et sur sa page /boite (téléphone compris)'
      : yahMoved() ? 'au-dessus de son invite ; yah est passé aux fils, il part sur sa page /boite avec la mise à jour du mod'
      : 'au-dessus de son invite ; yah ne répond pas, il part sur sa page /boite à son retour'
    return isAsk
      ? `Question #${task.id} posée : elle s'affiche ${where}. Elle y répond quand elle veut ; continue ton travail.`
      : `#${task.id} affiché ${where}, jusqu'à ce qu'elle le marque lu.`
  }
  if (action === 'list') {
    const open = list.tasks.filter(one => PERSON_HAS_IT.includes(one.status))
    return open.length ? open.map(one => taskLine(one)).join('\n') : 'Rien n\'attend la personne.'
  }
  if (action === 'close') {
    const first = list.tasks.find(one => one.id === Number(e.id))
    if (!first) throw new Error(`Pas de #${e.id}.`)
    // La session retire ce qu'elle a posé : dans yah aussi, sauf si la personne y a déjà répondu.
    const note = first.mail === undefined ? '' : await yahGesture($, first.mail, 'withdraw')
      .then(isSent => isSent ? '' : ` (dans yah : ${keptText('le retrait')})`, (err: any) => ` (dans yah : ${err?.message ?? err})`)
    const again = await readTasks($)
    const task = again.tasks.find(one => one.id === first.id && one.createdAt === first.createdAt)
    if (!task) throw new Error(`#${e.id} n'est plus dans la liste${note}.`)
    task.status = 'completed'
    if (e.text) task.result = String(e.text)
    task.updatedAt = now
    await writeTasks($, again)
    await refreshTasks($)
    return `#${task.id} retiré du bandeau${note}.`
  }
  throw new Error(`Action inconnue « ${action} » : ask, tell, close, list.`)
}

// Le geste de la personne dans le bandeau : la fermer (answer absent), l'écarter (NO_ANSWER) ou lui
// répondre ; rend la ligne à transmettre à la session, s'il y en a une. Le geste part aussi à yah,
// canal « bandeau » : il ne naît que d'ici, d'une touche de la personne, jamais d'un outil de session.
async function answerTask($: any, id: number, answer: string | undefined): Promise<string | undefined> {
  const first = (await readTasks($)).tasks.find(one => one.id === id)
  if (!first) throw new Error(`La tâche #${id} n'est plus dans la liste.`)
  // Une question posée sur une autre machine (la liste du rôle l'a suivie) : yah n'admet la réponse du
  // bandeau que sur la machine de la question ; elle reste ouverte ici, pour /boite. yah injoignable :
  // la réponse va à la session, et toYah le dit.
  const asked = first.mail === undefined ? undefined : await yahMessage($, first.mail).catch(() => undefined)
  if (asked && asked.fromMachine !== S.machine) {
    throw new Error(`Question posée depuis la machine ${asked.fromMachine} : réponds sur https://yah.oto.zone/boite (elle reste ici jusque-là).`)
  }
  const list = await readTasks($)
  const task = list.tasks.find(one => one.id === id && one.createdAt === first.createdAt)
  if (!task) throw new Error(`La tâche #${id} n'est plus dans la liste.`)
  const now = await $.clock.now()
  task.updatedAt = now
  // Un geste dans le bandeau : la personne est là, ce qui était à l'écran est vu.
  list.unseen = undefined
  // Lue, ou répondue : la réponse part à la session, la tâche quitte le bandeau.
  task.status = 'completed'
  if (answer !== undefined) task.notes = [...(task.notes ?? []), { at: now, text: answer }]
  await writeTasks($, list)
  await refreshTasks($)
  if (task.mail !== undefined) void toYah($, task.mail, task, answer, asked)
  return answer === undefined ? undefined : `- #${id} « ${task.subject} » : ${answer}`
}

// La réponse ou la fermeture, dans yah ; sans attendre (le bandeau ne reste pas suspendu au réseau).
// Elle ne passe jamais par la file : yah injoignable, ou un refus, est dit en toast.
async function toYah($: any, mail: number, task: Task, answer: string | undefined, known: any) {
  try {
    // Le lien vient d'un fichier du poste : avant de parler au nom de la personne, yah doit confirmer
    // que ce message lui est adressé et vient de cette session (ou de son rôle). yah passé aux fils
    // (route_moved) : le geste est gardé sans être envoyé ; le mod des fils refait la vérification.
    let asked = known
    if (!asked) {
      try {
        asked = await yahMessage($, mail)
      } catch (err: any) {
        if (!(err instanceof Moved)) throw err
      }
    }
    if (!asked) {
      await keepAnswer($, mail, task, answer)
      return
    }
    if (!asked.to?.person || !(asked.fromSid === S.sid || (S.role && asked.from === S.role))) {
      throw new Error(`le message ${mail} relié à #${task.id} n'est pas une question de cette session à la personne : rien n'est parti`)
    }
    // yah n'admet du bandeau que les réponses aux questions de sa machine.
    if (asked.fromMachine !== S.machine) {
      throw new Error(`la question ${mail} vient de la machine ${asked.fromMachine} : réponds sur https://yah.oto.zone/boite ; rien n'est parti`)
    }
    if (answer === undefined || answer === NO_ANSWER) {
      await yahGesture($, mail, 'close', 'bandeau')
      return
    }
    const choice = task.options?.indexOf(answer) ?? -1
    const sent = await yahSend($, {
      kind: 'reponse', subject: clip(`Réponse : ${task.subject}`, 120), replyTo: mail, text: answer, ...(choice >= 0 ? { choice } : {}),
    }, 'la session qui a posé la question', { channel: 'bandeau' })
    if (Number.isSafeInteger(sent?.id)) await noteEcho($, sent.id)
  } catch (err: any) {
    $.ui.toast(`Réponse transmise à la session, mais pas à yah (elle reste ouverte sur /boite, à fermer là) : ${err?.message ?? err}`)
  }
}

// La réponse ou la fermeture de la personne, gardée sans être envoyée : sa question n'a pas pu être
// vérifiée chez yah, passé aux fils.
async function keepAnswer($: any, mail: number, task: Task, answer: string | undefined) {
  if (answer === undefined || answer === NO_ANSWER) return keepBand($, mail, undefined)
  const choice = task.options?.indexOf(answer) ?? -1
  await keepBand($, mail, { kind: 'reponse', subject: clip(`Réponse : ${task.subject}`, 120), replyTo: mail, text: answer, ...(choice >= 0 ? { choice } : {}) })
}

// Depuis le bandeau : la réponse part aussitôt, juste après le geste (pas depuis lui).
export async function bandAct($: any, id: number, answer: string | undefined) {
  const said = await answerTask($, id, answer)
  if (said) $.clock.after(100, () => void $.prompt.submit({ text: `La personne a répondu sur ta tâche, depuis le bandeau :\n${said}` })
    .catch((err: any) => $.ui.toast(`Réponse non transmise : ${err?.message ?? err}`)))
}

// Ce que la personne a clos ailleurs (sur /boite, ou depuis le bandeau d'un autre poste) quitte le
// bandeau : la tâche est faite. Une réponse arrive à la session par le courrier ; une question fermée
// sans réponse lui est dite comme l'« Écarter » du bandeau.
export async function syncBand($: any) {
  if (!S.isStarted || !S.base) return
  const list = await readTasks($)
  if (!list.tasks.some(one => one.mail !== undefined)) return
  const states = await personStates($)
  if (!states.size) return
  const now = await $.clock.now()
  let isChanged = false
  const dismissed: Task[] = []
  for (const task of list.tasks) {
    const state = task.mail === undefined ? undefined : states.get(task.mail)
    if (state === undefined || !CLOSED.has(state)) continue
    // Clos dans yah : le lien n'a plus d'objet.
    delete task.mail
    isChanged = true
    if (!PERSON_HAS_IT.includes(task.status)) continue
    task.status = 'completed'
    task.updatedAt = now
    task.notes = [...(task.notes ?? []), { at: now, text: `${state} ailleurs que dans ce bandeau` }]
    if (state === 'fermé' && task.status === 'completed' && task.options) dismissed.push(task)
  }
  if (isChanged) {
    await writeTasks($, list)
    await refreshTasks($)
  }
  for (const task of dismissed) {
    void $.prompt.submit({ text: `La personne a répondu sur ta tâche, depuis sa page /boite :\n- #${task.id} « ${task.subject} » : ${NO_ANSWER}` })
      .catch((err: any) => $.ui.toast(`Fermeture non transmise : ${err?.message ?? err}`))
  }
}
