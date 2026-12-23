// Un yah simulé, dans la forme de ses échanges : il constate les départs à chaque publication des sessions, comme
// le vrai, et les rend avec GET /sessions. Commun à depart.mts et reveil-rate.mts.
import { clock, key } from './poste.mts'

let seq = 100
export const next = () => ++seq
export const sim = { tellsDepartures: true }
export const actors: any[] = [], texts: any[] = [], threads: any[] = []
export const machines = new Map<string, any>(), departures = new Map<string, any>()
export const now = () => Date.now() + clock.late
export const addRole = (name: string, manager: string | null) => {
  actors.push({ kind: 'role', name, group: 'essai', manager, status: 'active', manages: manager === null, formerNames: [], seq: ++seq })
  texts.push({ kind: 'card', role: name, version: 1, body: `# ${name}\nRôle : tu tiens ${name}.`, author: {}, at: 1, seq: ++seq })
}
export const demand = (role: string) => {
  const id = ++seq, author = 'chief alpha'
  threads.push({ id, seq: id, version: 1, kind: 'demande', subject: `demande ${id}`, author, channel: 'session', to: { actor: role }, assignee: role, status: 'ouverte', queue: 'now', rank: id,
    priority: 'P2', blocking: false, due: null, reminders: [], returnsOn: null, urgency: null, ref: null, owner: null, options: null, about: null, task: null, at: now(), changedAt: now(), closedAt: null,
    last: { id, kind: 'message', author, channel: 'session', at: now() }, readers: [{ actor: author, upTo: id, unread: 0 }, { actor: role, upTo: 0, unread: 1 }] })
}
// Une précision sur une demande : un message de plus, pas lu.
export const precise = (role: string) => {
  const one = threads.find(thread => thread.assignee === role), id = ++seq
  Object.assign(one, { seq: id, version: one.version + 1, last: { ...one.last, id, at: now() }, readers: one.readers.map((reader: any) => (reader.actor === role ? { ...reader, unread: reader.unread + 1 } : reader)) })
}
export function serve(method: string, path: string, body: any): { status: number; body?: unknown } {
  const asked = new URL(path, 'http://yah'), since = Number(asked.searchParams.get('since') ?? 0)
  const feed = (part: string, list: any[]) => ({ status: 200, body: { seq, more: false, [part]: list.filter(one => one.seq > since) } })
  if (method === 'PUT') {
    const machine = asked.pathname.split('/')[2]!
    const before = new Map<string, any>((machines.get(machine)?.sessions ?? []).map((one: any) => [one.sid, one.role]))
    for (const one of body.sessions) {
      const was = before.get(one.sid)
      if (was && key(was) !== key(one.role ?? '')) departures.set(key(was), { role: was, at: now(), machine, sid: one.sid })
    }
    machines.set(machine, { machine, seq: ++seq, published_at: now(), stale: false, mod: body.mod, sessions: body.sessions.map((one: any) => ({ ...one, open: one.closedAt === null })) })
    return { status: 200, body: { seq } }
  }
  switch (asked.pathname) {
    case '/actors': return feed('actors', actors)
    case '/texts': return feed('texts', texts)
    case '/projects': return feed('projects', [{ name: 'essai', status: 'active', folder: null, seq: 1 }])
    case '/threads': return feed('threads', threads)
    case '/sessions': return { status: 200, body: { seq, machines: [...machines.values()], ...(sim.tellsDepartures ? { departures: [...departures.values()] } : {}) } }
    case '/delivery': return { status: 200, body: { version: 1, paused: null } }
    case '/reservations': return { status: 200, body: { reservations: [] } }
  }
  return { status: 404, body: { detail: 'inconnu' } }
}
