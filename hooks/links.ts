import { S } from './state'
import { readTasks, taskOwner, writeTasks } from './tasks'
import { readJson } from './util'

// ---------- Les tâches du bandeau et leur message dans yah ----------
// Une question ou une information pour la personne est une tâche du bandeau (to_you, to_read) et un
// message adressé à « personne » dans yah. Le lien est dans la tâche (Task.mail) : il fait partir la
// réponse du bandeau vers yah, retirer du bandeau ce que la personne a clos ailleurs (/boite, un autre
// poste), et suit la liste du rôle d'une machine à l'autre.

// La tâche d'un propriétaire de liste (taskOwner) ; le message lui est relié une fois parti (il peut
// attendre dans la file de la session).
// createdAt : une liste posée depuis l'autre machine peut réutiliser le numéro d'une tâche (absent :
// un message mis en file par la 0.65).
export type Link = { owner: string; task: number; createdAt?: number }

// Relie le message à sa tâche, si elle attend encore la personne ; rend false sinon (retirée ou close
// entre-temps : l'appelant retire alors le message dans yah).
export async function linkMail($: any, link: Link, mail: number): Promise<boolean> {
  const list = await readTasks($, link.owner)
  const task = list.tasks.find(one => one.id === link.task && (link.createdAt === undefined || one.createdAt === link.createdAt))
  if (!task || (task.status !== 'to_you' && task.status !== 'to_read')) return false
  task.mail = mail
  await writeTasks($, list, link.owner)
  return true
}

// La 0.65 gardait le lien à côté de la liste (tasks/<propriétaire>.mail.json, [[tâche, message]]) :
// la session reprend le sien dans ses tâches, une fois par chargement du mod, puis retire le fichier.
// À retirer quand plus aucune machine n'a de tel fichier.
let isOldLinksDone = false

export async function adoptOldLinks($: any) {
  if (isOldLinksDone) return
  const owner = taskOwner()
  const path = `${S.base}/tasks/${encodeURIComponent(owner)}.mail.json`
  if (await $.fs.exists(path)) {
    const raw = await readJson($, path)
    if (!Array.isArray(raw) || !raw.every(one => Array.isArray(one) && one.length === 2 && one.every(Number.isSafeInteger))) {
      throw new Error(`${path} illisible : les liens entre le bandeau et yah n'en sont pas repris ; à réparer ou à retirer.`)
    }
    const list = await readTasks($, owner)
    for (const [id, mail] of raw) {
      const task = list.tasks.find(one => one.id === id)
      if (task && task.mail === undefined) task.mail = mail
    }
    await writeTasks($, list, owner)
    await $.fs.remove(path)
  }
  isOldLinksDone = true
}
