import { noteAnnounced } from './fils'
import { adoptGroup, takeRole } from './roles'
import { S } from './state'
import { GROUP, TRANSVERSE, adoptedGroups, projectRow, setAdopted, textOf } from './store'
import { askedAfter, todoTool } from './tasks'
import { key } from './util'
import { noteAskedContext } from './vues'
import { alertOnce, callTool, isMaybeDone, isUnreachable, logOnce, savedTools, yahTools } from './yah'
import type { ToolName, ToolReply, Tools } from './yah'

// ---------- Les quatre outils des sessions : yah répond ----------
// send, role, task et ask vivent dans yah (leurs consignes, leurs contrôles, leurs réponses). Le mod les
// déclare tels que yah les donne (GET /tools) et transmet chaque appel (POST /tools/{nom}) ; il ne répond
// lui-même qu'à ce qui se fait sur sa machine : les paramètres here de yah (role : prendre un rôle, adopter
// ou quitter un groupe), role sans paramètre, et la liste de tâches d'une session sans rôle, gardée sur
// le poste.

// Les outils déclarés dans cette session, et la fonction qui les déclare (register.tsx, où leurs noms sont
// écrits en toutes lettres) ; repartent vides à un rechargement du mod, qui les redéclare.
let declared: Tools | undefined
let declare: ((tools: Tools) => Promise<void>) | undefined
let isRefreshing = false

// Les paramètres de task qu'une session sans rôle n'a pas : sa liste reste sur le poste.
const ROLELESS_DENIED = ['assignee', 'blocking', 'reminders', 'role', 'since', 'until', 'q', 'before']

const CONFIRMED_SAID = 'confirmed : la personne seule confirme, quand yah lui pose la question ; ne le donne pas.'
const REFUSED_SAID = 'La personne a refusé : rien n\'est écrit.'

// Au démarrage : les outils gardés sur le poste, déclarés tout de suite, puis ceux de yah, à côté.
export async function startTools($: any, declareTools: (tools: Tools) => Promise<void>) {
  declare = declareTools
  const saved = await savedTools($).catch(async (err: any) => {
    await logOnce($, `yah : outils gardés illisibles, relus chez yah (${err?.message ?? err})`)
    return undefined
  })
  if (saved) await use(saved)
  void refreshTools($)
}

export function hasTools(): boolean {
  return !!declared
}

async function use(tools: Tools) {
  if (!declare) throw new Error('outils : startTools n\'a pas été appelé')
  await declare(tools)
  declared = tools
}

// Les outils de yah, redéclarés si leur version a changé. yah injoignable : la suite au prochain battement
// tant que rien n'est déclaré ; une réponse hors forme est dite.
export async function refreshTools($: any) {
  if (isRefreshing) return
  isRefreshing = true
  try {
    const tools = await yahTools($)
    if (tools.version !== declared?.version) await use(tools)
  } catch (err: any) {
    if (isUnreachable(err)) await logOnce($, `yah : outils des sessions pas relus (${err?.message ?? err})`)
    else await alertOnce($, `yah : outils des sessions : ${err?.message ?? err}`)
  } finally {
    isRefreshing = false
  }
}

// Un appel d'un des quatre outils : sa réponse, ou son refus avec la raison.
export async function toolCall($: any, tool: ToolName, params: Record<string, unknown>): Promise<{ result: string } | { deny: string }> {
  try {
    const local = await here($, tool, params)
    if (local !== undefined) return { result: local }
    if ('confirmed' in params) throw new Error(CONFIRMED_SAID)
    return { result: await relay($, tool, params) }
  } catch (err: any) {
    return { deny: err?.message ?? String(err) }
  }
}

function defOf(tool: ToolName) {
  const found = declared?.tools.find(one => one.name === tool)
  if (!found) throw new Error('Les outils de yah ne sont pas encore relus sur ce poste : réessaie dans un moment.')
  return found
}

// Ce que le mod fait sur sa machine ; undefined : l'appel part à yah.
async function here($: any, tool: ToolName, params: Record<string, unknown>): Promise<string | undefined> {
  if (tool === 'role') {
    const names = Object.keys(params)
    const local = names.filter(name => defOf('role').here.includes(name))
    if (names.length && !local.length) return checkNewRolePlace($, params)
    const [gesture] = local
    const others = names.filter(name => name !== gesture)
    if (others.length) throw new Error(`${others.join(', ')} : pas avec ${gesture}.`)
    if (gesture === 'adopt' || gesture === 'unadopt') return adoptGroup($, String(params[gesture] ?? ''), gesture === 'adopt')
    return takeRole($, String(params.name ?? ''))
  }
  if (tool === 'task' && !S.role) {
    const known = Object.keys((defOf('task').inputSchema as any).properties ?? {})
    const unknown = Object.keys(params).filter(name => !known.includes(name))
    if (unknown.length) throw new Error(`Paramètre inconnu pour l'outil task : ${unknown.join(', ')}. Ses paramètres : ${known.join(', ')}.`)
    for (const name of ROLELESS_DENIED) if (params[name] !== undefined) throw new Error(`${name} : pour une session qui tient un rôle (/role <nom>).`)
    return todoTool($, params)
  }
  return undefined
}

// Une fiche neuve dans un groupe que yah tient mais que cette machine n'a pas adopté : refusée avant
// l'envoi, car la session ne pourrait pas prendre le rôle ici (yah ne sait pas ce qu'une machine adopte).
// Un groupe que yah n'a pas, ou une fiche déjà écrite : l'appel part, yah répond.
async function checkNewRolePlace($: any, params: Record<string, unknown>): Promise<undefined> {
  const { write: name, group } = params
  if (typeof name !== 'string' || name.includes('/') || typeof group !== 'string' || group === TRANSVERSE) return undefined
  if (await textOf($, 'card', name)) return undefined
  if ((await projectRow($, group))?.status !== 'active') return undefined
  if (!(await adoptedGroups($)).includes(group)) throw new Error(`Le groupe « ${group} » n'est pas adopté sur cette machine : outil role, adopt, d'abord (la personne confirme).`)
  return undefined
}

// Le groupe neuf que la session crée, en écrivant son brief (role, write « <groupe>/brief ») ; undefined sinon.
// Seul ce geste fait adopter un groupe à la machine.
function groupCreated(tool: ToolName, params: Record<string, unknown>): string | undefined {
  if (tool !== 'role' || typeof params.write !== 'string') return undefined
  const [group, part, ...rest] = params.write.trim().split('/')
  return part === 'brief' && !rest.length && GROUP.test(group ?? '') ? group : undefined
}

function groupQuestion(group: string) {
  return `Créer le groupe « ${group} » dans yah et l'adopter sur cette machine ? Son brief devient une consigne pour ses sessions.`
}

// L'appel transmis à yah, sous une clé neuve. Une question pour la personne (409) lui est posée ; à sa
// première réponse, le même appel repart, confirmé, sous une autre clé. Un refus (422) revient tel quel.
// Pour un groupe neuf, la question est écrite ici, avec le nom que la session a demandé : son oui vaut aussi
// l'adoption sur cette machine.
async function relay($: any, tool: ToolName, params: Record<string, unknown>): Promise<string> {
  const group = groupCreated(tool, params)
  let isAdoptionAgreed = false
  let answer = await send($, tool, params, false)
  if (answer.kind === 'confirm') {
    const options = group ? ['Créer le groupe', 'Annuler'] : answer.options
    const choice = await $.ui.ask(group ? groupQuestion(group) : answer.message, { options, header: group ? 'Groupe' : answer.title }).catch(() => undefined)
    if (choice !== options[0]) throw new Error(REFUSED_SAID)
    isAdoptionAgreed = !!group
    answer = await send($, tool, params, true)
  }
  if (answer.kind === 'refused') throw new Error(answer.text)
  if (answer.kind === 'confirm') throw new Error(`yah redemande la confirmation après le oui de la personne : ${answer.message}`)
  const adoption = await adopt($, group, answer.reply.then.adopt, isAdoptionAgreed)
  await after($, tool, params, answer.reply)
  return adoption ? `${answer.reply.text}\n${adoption}` : answer.reply.text
}

// L'adoption que yah demande (then.adopt) : seulement celle du groupe que la session vient de créer, et avec
// l'accord de la personne, demandé ici s'il ne l'a pas été. Rend ce qui s'en dit, s'il y a lieu.
async function adopt($: any, group: string | undefined, asked: string | undefined, isAgreed: boolean): Promise<string | undefined> {
  if (asked === undefined) return undefined
  if (asked !== group) {
    await logOnce($, `yah : adoption du groupe « ${asked} » demandée hors de sa création par cette session : refusée`)
    return `yah demande d'adopter le groupe « ${asked} », qui n'est pas celui que cette session crée : rien n'est adopté sur cette machine.`
  }
  if (!isAgreed) {
    const choice = await $.ui.ask(`Adopter le groupe « ${group} » sur cette machine ? Son brief devient une consigne pour ses sessions.`, { options: ['Oui', 'Non'], header: 'Groupe' }).catch(() => undefined)
    if (choice !== 'Oui') return `Le groupe « ${group} » n'est pas adopté sur cette machine : la personne a refusé.`
  }
  await setAdopted($, group, true)
  return undefined
}

// yah muet : rien n'est parti, ou peut-être parti.
async function send($: any, tool: ToolName, params: Record<string, unknown>, isConfirmed: boolean) {
  try {
    return await callTool($, tool, params, isConfirmed, crypto.randomUUID())
  } catch (err) {
    if (isMaybeDone(err)) throw new Error(`${tool} : yah n'a pas répondu, même après trois envois ; le geste est peut-être parti. Vérifie (outil task, action list ou get) avant de le refaire.`)
    if (isUnreachable(err)) throw new Error(`${tool} : yah ne répond pas, rien n'est parti ; refais le geste dans un moment.`)
    throw err
  }
}

// Après la réponse : les fils qu'une lecture vient de montrer ne s'annoncent plus ; une question posée garde
// ce que la personne avait demandé (le bandeau le montre) ; then.take se fait sur la machine, seulement pour
// la fiche neuve qu'une session sans rôle vient d'écrire pour elle ; une autre version des consignes fait
// relire les outils.
async function after($: any, tool: ToolName, params: Record<string, unknown>, reply: ToolReply) {
  const isRead = (tool === 'send' && params.action === 'read') || (tool === 'task' && params.action === 'get')
  if (isRead) await noteAnnounced($, Object.fromEntries(reply.threads.map(one => [String(one.id), one.last?.id ?? 0])))
  const asked = tool === 'ask' && params.action === 'ask' ? reply.threads[0] : undefined
  if (asked) await noteAskedContext($, asked.id, await askedAfter($).catch(() => undefined))
  // Le rôle se prend au battement suivant, une fois sa fiche dans le cache (refreshFiche).
  const take = reply.then.take
  if (take && !S.role && typeof params.write === 'string' && key(params.write.trim()) === key(take)) S.creating = take
  else if (take) await logOnce($, `yah : prise du rôle « ${take} » demandée hors de la fiche neuve de cette session : refusée`)
  if (reply.version !== declared?.version) void refreshTools($)
}
