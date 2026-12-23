// Un poste d'essai : un dossier personnel, une machine, et des sessions qui sont chacune le mod en modules neufs,
// comme des processus à part. serve répond à la place de yah, ou lui passe l'appel. Commun aux bancs qui en ont besoin.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const URL_HERE = 'http://127.0.0.1:9'
// L'heure du poste avance d'elle-même entre deux relèves et deux réveils. Un vrai yah refuse une heure de plus de
// cinq minutes dans le futur : isReal la fait à peine avancer, et rend chaque passage dû autrement.
export const clock = { late: 0, isReal: false }
export const key = (name: string) => name.normalize('NFC').toLowerCase()
export const readJson = (path: string) => JSON.parse(fs.readFileSync(path, 'utf8'))
type Reply = { status: number; body?: unknown }
type Serve = (method: string, path: string, body: any, headers: Record<string, string>) => Reply | Promise<Reply>

let ok = 0, bad = 0
export function check(label: string, cond: boolean, detail: unknown = '') {
  if (cond) { ok++; console.log('OK  ', label) } else { bad++; console.log('FAIL', label, '→', typeof detail === 'string' ? detail : JSON.stringify(detail)) }
}
export async function run(work: () => Promise<void>) {
  await work().catch((err: any) => { bad++; console.log('ERREUR', err?.stack ?? err) })
  console.log(`\n${ok} OK, ${bad} échec(s).`)
  process.exit(bad ? 1 : 0)
}

;(globalThis as any).h = (type: any, props: any, ...children: any[]) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
;(globalThis as any).React = { createElement: (globalThis as any).h, Fragment: 'Fragment' }

export function poste(B: string, MACHINE: string, serve: Serve) {
  const base = B + '/.local/state/claude-pool'
  for (const d of [B + '/.config/yah', B + '/.claude', base + '/yah', base + '/sessions', base + '/sessions-archive', base + '/tasks', B + '/projet', B + '/transcripts']) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(B + '/.config/yah/client.json', JSON.stringify({ url: URL_HERE, machine: MACHINE, token: 'essai', workspaceRoot: B }), { mode: 0o600 })
  fs.writeFileSync(base + '/yah/adopted.json', JSON.stringify({ groups: ['essai'] }))
  // L'adaptateur de terminal note ce qu'il ouvre ; le fichier « panne » le fait échouer, « tard » échouer après avoir ouvert.
  const adapter = B + '/adaptateur'
  // Un « claude » connecté, celui de claude-helper : avant d'ouvrir une session, le mod demande la connexion de son profil.
  fs.mkdirSync(B + '/bin', { recursive: true })
  fs.writeFileSync(B + '/bin/claude', `#!/bin/sh\necho '{"loggedIn": true}'\n`, { mode: 0o755 }); fs.writeFileSync(B + '/bin/claude-helper', '#!/bin/sh\n', { mode: 0o755 })
  process.env.PATH = `${B}/bin:${process.env.PATH}`
  fs.writeFileSync(adapter, `#!/bin/sh\n[ "$1" = open ] || exit 1\n[ -e ${B}/panne ] && { echo "pas de terminal" >&2; exit 1; }\ncat >> ${B}/ouvertures.jsonl\necho >> ${B}/ouvertures.jsonl\n[ -e ${B}/tard ] && { echo "délai dépassé" >&2; exit 1; }\necho "dans essai"\n`, { mode: 0o755 })

  const seen = { contexts: 0 }
  let version = 0
  const versions = new Map<string, number>()
  const signed: string[] = [], toasts: string[] = [], asked: string[] = []
  const make = (): any => ({
    state: new Map(),
    fs: {
      stat: async (p: string) => { const s = fs.statSync(p); return { kind: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', mtimeMs: s.mtimeMs, size: s.size } },
      read: async (p: string, o?: any) => (o ? fs.readFileSync(p).subarray(o.offset, o.offset + o.length).toString('utf8') : fs.readFileSync(p, 'utf8')),
      // ifVersion : écrire ou retirer seulement à cette version (0 : seulement si le fichier n'existe pas).
      write: async (p: string, t: string, o?: any) => {
        if (o && (fs.existsSync(p) ? versions.get(p) : 0) !== o.ifVersion) return { isSet: false }
        fs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); fs.writeFileSync(p, t)
        versions.set(p, ++version)
        return { isSet: true, version }
      },
      exists: async (p: string) => fs.existsSync(p),
      list: async (p: string) => fs.readdirSync(p, { withFileTypes: true }).map(d => ({ name: d.name, kind: d.isFile() ? 'file' : 'dir', mtimeMs: fs.statSync(p + '/' + d.name).mtimeMs })),
      remove: async (p: string, o?: any) => { if (o && versions.get(p) !== o.ifVersion) return { isDeleted: false }; fs.rmSync(p, { force: true }); return { isDeleted: true } },
      rename: async (a: string, b: string) => fs.renameSync(a, b),
      mkdir: async (p: string) => fs.mkdirSync(p, { recursive: true }),
    },
    process: { run: async (argv: string[], o: any = {}) => { const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', input: o.stdin }); return { exitCode: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' } }, hookEnv: async () => ({ CLAUDE_PLUGIN_ROOT: process.env.BENCH_MOD! }) },
    clock: { now: async () => Date.now() + clock.late, sleep: async (ms: number) => new Promise(r => setTimeout(r, ms)), after: (ms: number, fn: () => void) => setTimeout(fn, ms) },
    env: { get: async (name: string) => (name === 'SESSION_TERMINAL' ? adapter : undefined) },
    http: { fetch: async (url: string, o: any) => {
      if (o.headers['Yah-Role']) signed.push(decodeURIComponent(o.headers['Yah-Role']))
      const { status, body } = await serve(o.method, url.slice(URL_HERE.length), o.body && JSON.parse(o.body), o.headers)
      return { status, text: JSON.stringify(body) }
    } },
    session: { info: async () => ({ transcriptPath: '' }) },
    prompt: { submit: async (o: any) => { asked.push(o.text) } },
    ui: { toast: (text: string) => toasts.push(text), invalidate: (what: string) => { if (what === 'prompt.context') seen.contexts++ }, ask: async (text: string) => { asked.push(text); return 'Annuler' },
      resolve: () => ({ Box: 'Box', Text: 'Text', Button: 'Button', Input: 'Input' }) },
  })
  // Une session : le mod en modules neufs, comme un processus à part.
  let count = 0
  async function session(sid: string, extra: any = {}) {
    const dir = `${B}/processus-${++count}`
    fs.cpSync(process.env.BENCH_MOD!, dir, { recursive: true })
    const M = dir + '/hooks', $ = make()
    const { S, G } = await import(M + '/state')
    const load = async (name: string) => import(`${M}/${name}`)
    Object.assign(S, { home: B, base, sid, pid: process.pid, isOneShot: false, isStarted: true, cwd: B + '/projet', machine: MACHINE, profile: 'claude', transcript: '', ...extra })
    const [yah, roles, cards, tasks, registry, wake, identity, directory, groups, twins, store, threadsMod] = await Promise.all(
      ['yah', 'roles', 'cards', 'tasks', 'registry', 'wake', 'identity', 'directory', 'groups', 'twins', 'store', 'threads'].map(load))
    await yah.yahState($)
    return { $, S, G, yah, roles, cards, tasks, registry, wake, identity, directory, groups, twins, store, threads: threadsMod }
  }
  // Un tour de la relève : le vrai battement réseau, 31 s plus tard.
  async function pull(one: Awaited<ReturnType<typeof session>>) {
    clock.late += clock.isReal ? 11_000 : 31_000
    if (clock.isReal) await one.yah.yahSoon(one.$)
    const now = Date.now() + clock.late
    await one.yah.yahBeat(one.$, now)
    for (let i = 0; i < 100; i++) {
      await new Promise(r => setTimeout(r, 20))
      if (fs.existsSync(base + '/yah/reservations.json') && fs.statSync(base + '/yah/reservations.json').mtimeMs > pulled) break
    }
    pulled = fs.statSync(base + '/yah/reservations.json').mtimeMs
    await new Promise(r => setTimeout(r, 60))
  }
  let pulled = 0
  const opened = (): string[] => (fs.existsSync(B + '/ouvertures.jsonl') ? fs.readFileSync(B + '/ouvertures.jsonl', 'utf8').split('\n').filter(Boolean) : [])
  const errors = (): string => (fs.existsSync(base + '/errors.log') ? fs.readFileSync(base + '/errors.log', 'utf8') : '')
  // Une session fermée depuis des jours, avec ou sans sa conversation sur le disque.
  function closed(role: string, days: number, hasTranscript = true) {
    const sid = crypto.randomUUID(), at = Date.now() - days * 24 * 3600_000, transcript = `${B}/transcripts/${sid}.jsonl`
    if (hasTranscript) {
      fs.writeFileSync(transcript, `${JSON.stringify({ type: 'custom-title', customTitle: role })}\n`)
      fs.utimesSync(transcript, at / 1000, at / 1000)
    }
    fs.writeFileSync(`${base}/sessions/${sid}.json`, JSON.stringify({ sid, role, name: role, group: 'essai', cwd: B + '/projet', profile: 'claude', transcript, busy: false, closedAt: at, at, pid: 999999, plugin: 'yah' }))
    return sid
  }
  // Une session se ferme : son inscription part dans un processus à part.
  async function close(one: Awaited<ReturnType<typeof session>>) {
    await one.registry.closeEntry(one.$, Date.now() + clock.late)
    for (let i = 0; i < 100 && !readJson(`${one.S.base}/sessions/${one.S.sid}.json`).closedAt; i++) await new Promise(r => setTimeout(r, 20))
  }
  // Des passages du réveil, chacun une minute après l'autre ; les sessions ouvertes du poste battent.
  async function wake(one: Awaited<ReturnType<typeof session>>, passes: number, others: Awaited<ReturnType<typeof session>>[] = []) {
    Object.assign(one.wake.WAKE, { maxOpen: 100, minFreeGb: 0.001 })
    for (let i = 0; i < passes; i++) {
      if (clock.isReal) { one.S.wakeScanAt = 0; fs.rmSync(base + '/wake-at', { force: true }) } else clock.late += 61_000
      for (const open of [one, ...others]) await open.registry.writeEntry(open.$)
      await one.wake.wakeForThreads(one.$, Date.now() + clock.late)
    }
  }
  return { B, base, seen, signed, toasts, asked, session, pull, opened, errors, closed, close, wake }
}
export type Poste = ReturnType<typeof poste>
export type Session = Awaited<ReturnType<Poste['session']>>
