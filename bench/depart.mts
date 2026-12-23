// Banc d'un rôle quitté, sur deux machines : une session en prend un autre, et aucune conversation plus ancienne
// ne se rouvre pour l'ancien, ni ici ni ailleurs. Le yah d'ici est simulé : il constate les départs à chaque
// publication, comme le vrai, et les rend avec GET /sessions.
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { check, clock, poste, readJson, run } from './poste.mts'
import type { Poste, Session } from './poste.mts'
import { actors, addRole, demand, departures, next, now, serve, sim, texts, threads } from './yah-simule.mts'

const here = poste(process.env.BENCH_HOME! + '/ici', 'ici', serve), there = poste(process.env.BENCH_HOME! + '/ailleurs', 'ailleurs', serve)
const has = (at: Poste, sid: string) => at.opened().some(line => line.includes(sid))
const said = (at: Poste, role: string) => at.errors().split('\n').filter(line => line.includes(`« ${role} » n'est pas rouvert`)).length
const close = async (one: Session) => one.registry.writeEntry(one.$, now())
const start = async (at: Poste, role: string) => {
  const sid = randomUUID(), transcript = `${at.B}/transcripts/${sid}.jsonl`
  fs.writeFileSync(transcript, '{}\n')
  const one = await at.session(sid, { role, name: role, transcript })
  await one.roles.refreshFiche(one.$)
  await one.registry.writeEntry(one.$)
  return one
}

await run(async () => {
  addRole('chief alpha', null)
  for (const name of ['essai dev', 'essai règles', 'essai neuf', 'essai calculs', 'essai doc', 'essai pages', 'essai tard', 'essai soir', 'essai libre']) addRole(name, 'chief alpha')
  // Les deux postes, chacun avec une session qui réveille ; la vieille conversation du rôle est ailleurs.
  const boss = await start(here, 'chief alpha'), far = await start(there, 'chief alpha')
  const dev = await start(here, 'essai dev')
  const oldThere = there.closed('essai dev', 5)
  await here.pull(boss); await there.pull(far)
  demand('essai dev')
  await here.pull(boss); await there.pull(far)
  await here.wake(boss, 1, [dev]); await there.wake(far, 1)
  check('rôle tenu : rien ne se rouvre', !here.opened().length && !there.opened().length, [here.opened(), there.opened()])

  // ---------- Le départ ----------
  const taken = await dev.roles.chooseRole(dev.$, 'essai règles')
  check('la session prend un autre rôle', dev.S.role === 'essai règles', taken)
  await there.wake(far, 1)
  check('ailleurs, avant la relève : rien non plus', !there.opened().length, there.opened())
  await here.pull(boss); await there.pull(far)
  check('yah a constaté le départ', departures.get('essai dev')?.sid === dev.S.sid, [...departures.values()])
  await here.wake(boss, 2, [dev]); await there.wake(far, 2)
  check('ensuite, sur les deux machines : toujours fermée', !here.opened().length && !there.opened().length, [here.opened(), there.opened()])
  const other = await start(there, 'essai libre')
  await there.wake(other, 2, [far])
  check('le journal dit pourquoi, une fois, quelle que soit la session qui réveille', said(there, 'essai dev') === 1, there.errors())

  // ---------- Repris ----------
  const again = await start(there, 'essai dev')
  await there.pull(far); await here.pull(boss)
  await close(again)
  clock.late += 3 * 60_000
  for (const one of [boss, dev]) await one.registry.writeEntry(one.$)
  for (const one of [far, other]) await one.registry.writeEntry(one.$)
  await there.pull(far); await here.pull(boss)
  await there.wake(far, 2, [other]); await here.wake(boss, 2, [dev])
  check('repris puis fermé : sa nouvelle conversation se rouvre, la vieille non', has(there, again.S.sid) && !has(there, oldThere) && !here.opened().length, there.opened())

  // ---------- Conversation effacée : pas de session neuve non plus ----------
  const fresh = await start(here, 'essai neuf')
  there.closed('essai neuf', 40, false)
  await here.pull(boss); await there.pull(far)
  await fresh.roles.chooseRole(fresh.$, 'essai calculs')
  demand('essai neuf')
  await here.pull(boss); await there.pull(far)
  await there.wake(far, 2, [other])
  check('rôle quitté, conversation effacée : aucune session neuve', !there.opened().some(line => line.includes('--session-id')) && said(there, 'essai neuf') === 1, there.opened())

  // ---------- La vieille conversation sur le même poste, avant que yah ne sache ; puis le rôle renommé ----------
  const doc = await start(here, 'essai doc'), oldDoc = here.closed('essai doc', 1)
  demand('essai doc')
  await here.pull(boss)
  await doc.roles.chooseRole(doc.$, 'essai pages')
  await here.wake(boss, 2, [dev, doc, fresh])
  check('même poste, avant que yah ne le sache : la vieille conversation reste fermée', !has(here, oldDoc) && !departures.has('essai doc') && said(here, 'essai doc') === 1, [here.opened(), here.errors()])
  const row = actors.find(one => one.name === 'essai doc'), card = texts.find(one => one.role === 'essai doc')
  Object.assign(row, { name: 'essai notes', formerNames: ['essai doc'], seq: next() }); Object.assign(card, { role: 'essai notes', seq: next() })
  Object.assign(threads.at(-1), { assignee: 'essai notes', to: { actor: 'essai notes' }, seq: next() })
  demand('essai notes')
  sim.tellsDepartures = false
  await here.pull(boss)
  await here.wake(boss, 2, [dev, doc, fresh])
  check('renommé après le départ : le départ noté ici vaut sous le nouveau nom', !has(here, oldDoc) && said(here, 'essai notes') === 1, here.opened())
  sim.tellsDepartures = true

  // ---------- yah l'apprend bien plus tard ----------
  const late = await start(here, 'essai tard')
  await here.pull(boss)
  await late.roles.chooseRole(late.$, 'essai soir')
  const after = await start(here, 'essai tard')
  clock.late += 5_000
  await close(after)
  clock.late += 3 * 60_000
  demand('essai tard')
  for (const one of [boss, dev, doc, fresh, late]) await one.registry.writeEntry(one.$)
  await here.pull(boss)
  check('publié après la reprise : yah date le départ trop tard', departures.get('essai tard')?.at > readJson(`${here.base}/sessions/${after.S.sid}.json`).closedAt, departures.get('essai tard'))
  await here.wake(boss, 2, [dev, doc, fresh, late])
  check('l\'heure notée ici l\'emporte : la reprise se rouvre', has(here, after.S.sid), here.opened())

  // ---------- Un yah qui ne rend pas les départs ----------
  sim.tellsDepartures = false
  await there.pull(far)
  const oldRules = there.closed('essai pages', 3)
  await close(doc)
  demand('essai pages')
  await here.pull(boss); await there.pull(far)
  await there.wake(far, 2, [other])
  check('sans departures : une session fermée ici, plus récente, garde la main', !has(there, oldRules), there.opened())
  const alone = there.closed('essai libre2', 3)
  addRole('essai libre2', 'chief alpha'); demand('essai libre2')
  await there.pull(far); await there.wake(far, 2, [other])
  check('sans départ connu : le réveil marche comme avant', has(there, alone), there.opened())
  check('aucune autre erreur au journal', [here, there].every(at => at.errors().split('\n').filter(Boolean).every(line => /n'est pas rouvert|sans effet/.test(line))), [here.errors(), there.errors()])
})
