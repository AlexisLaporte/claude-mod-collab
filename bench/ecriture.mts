// Banc d'une session dont le dossier a disparu, et d'une écriture qui échoue : la session reste inscrite, le journal
// s'écrit, et aucun fichier temporaire ne reste dans le registre.
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { check, clock, poste, readJson, run } from './poste.mts'
import { addRole, serve } from './yah-simule.mts'

const at = poste(process.env.BENCH_HOME!, 'ici', serve)
const left = () => fs.readdirSync(`${at.base}/sessions`).filter(name => name.includes('.tmp-'))
const reason = (work: Promise<unknown>) => work.then(() => undefined, (err: any) => String(err?.message ?? err))

await run(async () => {
  addRole('essai dev', null)
  const sid = randomUUID(), gone = `${at.B}/temporaire`
  const one = await at.session(sid, { role: 'essai dev', name: 'essai dev' })
  const util = await import(`${at.B}/processus-1/hooks/util`)
  const entry = () => readJson(`${at.base}/sessions/${sid}.json`)
  // Comme Claude Code : sans dossier donné, un programme part de celui de la session, et ne démarre pas s'il n'existe plus.
  let breakMove: undefined | 'code' | 'rejet'
  const $ = { ...one.$, process: { ...one.$.process, run: async (argv: string[], o: any = {}) => {
    if (argv[0] === 'mv' && breakMove === 'code') return { exitCode: 1, stdout: '', stderr: 'mv: plus de place' }
    const r = argv[0] === 'mv' && breakMove === 'rejet' ? { error: new Error('mv ne démarre pas') } : spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', input: o.stdin, cwd: o.cwd ?? gone })
    if (r.error) throw r.error
    return { exitCode: (r as any).status, stdout: (r as any).stdout ?? '', stderr: (r as any).stderr ?? '' }
  } } }
  fs.mkdirSync(gone)
  await one.registry.writeEntry($)
  const first = entry().at

  fs.rmdirSync(gone)
  clock.late += 61_000
  const failed = await reason(one.registry.writeEntry($))
  check('le dossier de la session disparaît : elle reste inscrite', !failed && entry().at > first, failed)
  check('le journal s\'écrit encore', !(await reason(one.yah.logLine($, 'essai du journal'))) && at.errors().includes('essai du journal'), at.errors())
  check('aucun fichier temporaire', !left().length, left())

  for (const how of ['code', 'rejet'] as const) {
    breakMove = how
    clock.late += 61_000
    const before = entry().at, why = await reason(one.registry.writeEntry($))
    check(`renommage impossible (${how}) : l'erreur est dite, l'ancienne inscription reste`, !!why && /plus de place|ne démarre pas/.test(why) && entry().at === before, why)
    check(`renommage impossible (${how}) : aucun fichier temporaire`, !left().length, left())
  }
  breakMove = undefined
  const path = `${at.base}/sessions/essai.json`
  check('écriture dont on ne veut plus : rien d\'écrit, aucun fichier temporaire', (await util.writeAtomic($, path, '{}', undefined, () => false)) === false && !fs.existsSync(path) && !left().length, left())
  const none = await reason(util.writeAtomic({ ...$, fs: { ...$.fs, write: async () => { throw new Error('disque plein') } } }, path, '{}'))
  check('fichier temporaire jamais écrit : l\'erreur d\'origine est dite', none === 'disque plein', none)
})
