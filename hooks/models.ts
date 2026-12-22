import { ROLE_TOOL } from './state'
import { key } from './util'
import { call } from './yah'

// ---------- Modèles de rôle ----------
// yah propose quelques modèles de rôle (coo, cto, infra, ship, ui…) pour s'inspirer en écrivant une fiche
// ou en y ajoutant un travail : reliés à aucune fiche, reçus d'office par aucune session, ni recopiés dans
// le contexte. Peu nombreux, ils changent rarement : lus à la demande (GET /models), sans cache ni relève.

export type Model = { name: string; line: string; body: string }

const REMINDER = 'Si ce travail est déjà dans la fiche d\'un autre rôle du projet, retire-l\'en, ou dis-le à la personne.'

// Les modèles de yah ; undefined : yah ne les propose pas encore (serveur plus ancien, 404).
async function yahModels($: any): Promise<Model[] | undefined> {
  const reply = await call($, 'GET', '/models')
  if (reply.status === 404) return undefined
  const list = reply.body?.models
  const isModel = (one: any) => typeof one?.name === 'string' && one.name.trim() !== '' && typeof one.line === 'string' && typeof one.body === 'string'
  if (reply.status !== 200 || !Array.isArray(list) || !list.every(isModel)) throw new Error(`GET /models : réponse inattendue (${reply.status})`)
  return list
}

function listText(models: Model[]): string {
  if (!models.length) return 'yah ne propose aucun modèle de rôle pour l\'instant.'
  return `Modèles de rôle proposés par yah (outil ${ROLE_TOOL}, model « <nom> » pour en lire un) :\n${models.map(one => `- ${one.name} — ${one.line}`).join('\n')}`
}

// L'outil role, paramètre model : « * » la liste ; un nom, son texte entier et le rappel ; un nom inconnu, la liste.
export async function modelText($: any, asked: string): Promise<string> {
  const models = await yahModels($)
  if (!models) return 'yah ne propose pas encore de modèles de rôle (serveur plus ancien).'
  const wanted = asked.trim()
  if (wanted === '*' || !wanted) return listText(models)
  const found = models.find(one => key(one.name) === key(wanted))
  if (!found) return `Pas de modèle « ${wanted} ».\n\n${listText(models)}`
  return `${found.body.trimEnd()}\n\n${REMINDER}`
}

// Le modèle qui porte le dernier mot du nom d'un rôle (« ol ship » : ship), à lire avant d'écrire sa
// fiche ; undefined sans modèle de ce nom, ou yah sans modèles ou injoignable : le texte s'en passe.
export async function modelFor($: any, role: string): Promise<string | undefined> {
  const last = key(role.trim().split(/\s+/).at(-1) ?? '')
  if (!last) return undefined
  const models = await yahModels($).catch(() => undefined)
  return models?.find(one => key(one.name) === last)?.name
}
