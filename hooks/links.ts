import { S } from './state'
import { readJson, writeAtomic } from './util'

// ---------- Les tâches du bandeau et leur message dans yah ----------
// Une question ou une information pour la personne est une tâche du bandeau (to_you, to_read) et un
// message adressé à « personne » dans yah. Le lien, tâche → numéro du message, est gardé à côté de la
// liste (tasks/<propriétaire>.mail.json) : il fait partir la réponse du bandeau vers yah, et retirer du
// bandeau ce que la personne a clos ailleurs (/boite, un autre poste).

// La tâche d'un propriétaire de liste (taskOwner) ; le message lui est relié une fois parti (il peut
// attendre dans la file de yah).
export type Link = { owner: string; task: number }

function linksPath(owner: string) {
  return `${S.base}/tasks/${encodeURIComponent(owner)}.mail.json`
}

// Le fichier absent : aucun lien. Illisible : une erreur, jamais des liens perdus en silence.
export async function readLinks($: any, owner: string): Promise<Map<number, number>> {
  const path = linksPath(owner)
  if (!(await $.fs.exists(path))) return new Map()
  const raw = await readJson($, path)
  if (!Array.isArray(raw) || !raw.every(one => Array.isArray(one) && one.length === 2 && one.every(Number.isSafeInteger))) {
    throw new Error(`${path} illisible : les liens entre le bandeau et yah sont perdus ; à réparer ou à retirer.`)
  }
  return new Map(raw)
}

export async function writeLinks($: any, owner: string, links: Map<number, number>) {
  await writeAtomic($, linksPath(owner), JSON.stringify([...links]))
}

export async function linkMail($: any, link: Link, mail: number) {
  const links = await readLinks($, link.owner)
  links.set(link.task, mail)
  await writeLinks($, link.owner, links)
}
