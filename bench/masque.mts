// Banc du message masqué : un message d'un autre, pas lu, est annoncé une fois, même si le rôle écrit juste après
// dans le même fil. Sur un yah simulé, avec le vrai comptage des non lus (les messages d'un autre après le dernier lu).
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { check, poste, run } from './poste.mts'
import type { Session } from './poste.mts'
import { addRole, serve } from './yah-simule.mts'

const at = poste(process.env.BENCH_HOME!, 'ici', serve), ME = 'essai dev', OTHER = 'chief alpha', PERSON = 'personne'
type Said = { id: number; author: string; kind: string }
type Fil = { id: number; assignee: string; status: string; messages: Said[]; upTo: Record<string, number>; more: any }
let id = 100
let fils: Fil[] = []
const say = (one: Fil, author: string, kind = 'message') => { one.messages.push({ id: ++id, author, kind }) }
const reads = (one: Fil, who = ME) => { one.upTo[who] = one.messages.at(-1)!.id }
// Une demande de author à assignee ; le rôle a lu ce qui s'y est dit, sauf neuve.
const open = (author: string, assignee: string, isNew = false, more: any = {}): Fil => {
  const one: Fil = { id: ++id, assignee, status: 'ouverte', messages: [], upTo: { [ME]: 0, [author === ME ? assignee : author]: 0 }, more }
  one.messages.push({ id: one.id, author, kind: 'message' })
  if (!isNew) reads(one)
  fils.push(one)
  return one
}
const header = (one: Fil) => ({ id: one.id, seq: id, version: 1, kind: 'demande', subject: `essai ${one.id}`, author: one.messages[0]!.author, channel: 'session', to: { actor: one.assignee }, assignee: one.assignee, status: one.status,
  queue: one.status === 'ouverte' ? 'now' : null, rank: one.id, starred: false, priority: null, blocking: false, due: null, reminders: [], returnsOn: null, urgency: 'low', ref: null, owner: null, options: null, about: null, task: null,
  at: 1, changedAt: 1, closedAt: null, last: { ...one.messages.at(-1)!, channel: 'session', at: 1 },
  readers: Object.entries(one.upTo).map(([actor, upTo]) => ({ actor, upTo, unread: one.messages.filter(said => said.id > upTo && said.author !== actor).length })), ...one.more })
const put = () => fs.writeFileSync(at.base + '/yah/fils.json', JSON.stringify({ source: 'http://127.0.0.1:9|ici', shape: 2, seq: id, fullAt: Date.now(), threads: fils.map(header) }))
const start = async (): Promise<Session> => {
  const one = await at.session(randomUUID(), { role: ME, name: ME, busy: false })
  await one.registry.writeEntry(one.$)
  return one
}
// Ce que la session reçoit en trois battements au repos ; chaque ligne ouvre un tour, qui finit.
async function heard(one: Session): Promise<string[]> {
  const vues = await import(`${at.B}/processus-${sessions.indexOf(one) + 1}/hooks/vues`), before = at.asked.length
  put()
  for (let i = 0; i < 3; i++) { await vues.deliverLine(one.$); await new Promise(r => setTimeout(r, 5)); vues.noteTurnEnd() }
  return at.asked.slice(before)
}
const sessions: Session[] = []
const begin = async () => { fils = []; const one = await start(); sessions.push(one); await heard(one); return one }
const about = (lines: string[], one: Fil, words: string) => lines.length === 1 && lines[0]!.includes(`n° ${one.id}`) && lines[0]!.includes(words)

await run(async () => {
  addRole(OTHER, null); addRole(ME, OTHER)

  for (const [who, author, assignee] of [['auteur', ME, OTHER], ['porteur', OTHER, ME]] as const) {
    const one = await begin(), fil = open(author, assignee)
    check(`${who} : tout lu, rien`, (await heard(one)).length === 0)
    say(fil, OTHER); say(fil, ME)
    let got = await heard(one)
    check(`${who} : écrit sans avoir lu : annoncé une fois, sans se nommer`, about(got, fil, '1 message non lu sur « ') && !got[0]!.includes(`de « ${ME} »`) && got[0]!.includes('pas la personne'), got)
    say(fil, ME); say(fil, ME, 'rangee')
    check(`${who} : écrit encore sans lire : rien`, (got = await heard(one)).length === 0, got)
    say(fil, OTHER); say(fil, ME)
    check(`${who} : un autre message, masqué aussi : une annonce`, about(got = await heard(one), fil, '2 messages non lus sur « '), got)
    reads(fil); say(fil, ME)
    check(`${who} : lu, puis il écrit : rien`, (got = await heard(one)).length === 0, got)
    say(fil, OTHER); say(fil, ME)
    check(`${who} : après la lecture, un nouveau masqué : annoncé`, about(got = await heard(one), fil, '1 message non lu sur « '), got)
  }

  // ---------- Ce qui a déjà été annoncé ----------
  const one = await begin(), told = open(ME, OTHER)
  say(told, OTHER)
  let got = await heard(one)
  check('dernier mouvement d\'un autre : la ligne d\'avant', about(got, told, `message de « ${OTHER} » sur « `), got)
  say(told, ME)
  check('annoncé, puis il écrit sans lire : pas redit', (got = await heard(one)).length === 0, got)
  say(told, OTHER)
  check('un autre message ensuite : annoncé', about(got = await heard(one), told, `message de « ${OTHER} »`), got)
  const mine = open(OTHER, ME)
  mine.status = 'faite'; say(mine, ME, 'faite')
  check('sa propre clôture, tout lu : rien', (got = await heard(one)).length === 0, got)
  const closed = open(OTHER, ME)
  say(closed, OTHER); closed.status = 'faite'; say(closed, ME, 'faite')
  check('close sans avoir lu la précision : annoncé', about(got = await heard(one), closed, '1 message non lu'), got)
  const typed = open(PERSON, ME, true, { channel: 'invite' })
  say(typed, ME)
  check('tapée à l\'invite : jamais annoncée', (got = await heard(one)).length === 0, got)

  // ---------- Au chargement de cette version, et au réveil ----------
  const old = await begin(), hidden = open(ME, OTHER), known = open(ME, OTHER)
  say(hidden, OTHER); say(hidden, ME); say(known, OTHER)
  // Ce que la version d'avant gardait : les deux fils notés, sans leur compte de non lus.
  const atoms: Map<string, any> = old.$.state
  atoms.set('yah/announced', Object.fromEntries([hidden, known].map(fil => [fil.id, fil.messages.at(-1)!.id])))
  atoms.delete('yah/toldUnread')
  check('déjà masqué avant la mise à jour : ressort une fois, seul', about(got = await heard(old), hidden, '1 message non lu') && !got[0]!.includes(`n° ${known.id}`), got)
  say(known, ME)
  check('annoncé avant la mise à jour : pas redit', (got = await heard(old)).length === 0, got)

  fils = []
  const sid = at.closed('essai ops', 1), masked = open('essai ops', OTHER)
  masked.upTo = { 'essai ops': masked.id, [OTHER]: masked.id }
  addRole('essai ops', OTHER)
  say(masked, OTHER); say(masked, 'essai ops')
  put()
  await at.wake(old, 2)
  check('session fermée, message masqué : elle est rouverte, une fois', at.opened().filter(line => line.includes(sid)).length === 1, [at.opened(), at.errors()])
  const back = await at.session(sid, { role: 'essai ops', name: 'essai ops', busy: false })
  sessions.push(back)
  check('rouverte : le message lui est annoncé', about(got = await heard(back), masked, '1 message non lu'), got)
})
