import { S } from './state'
import { hashOf, readJson } from './util'

// ---------- Provenance des textes injectés ----------
// Une fiche de rôle, un chantier, la description d'un groupe peuvent venir de yah, donc d'une autre
// machine : la session qui les reçoit comme consignes voit en tête quelle version elle lit et qui l'a
// écrite (machine, rôle), d'après l'état de la synchro (yah/groups.json, tenu par yah.ts), ou qu'elle a
// changé ici depuis. Rien sans client yah, ni pour un texte qui n'y est jamais passé.

type Known = { version: number; hash?: string; path?: string; from?: string }
let cache = { mtimeMs: -1, byPath: new Map<string, Known>() }

async function knownByPath($: any): Promise<Map<string, Known>> {
  const path = `${S.base}/yah/groups.json`
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat?.kind !== 'file') return new Map()
  if (stat.mtimeMs !== cache.mtimeMs) {
    const raw = await readJson($, path)
    const byPath = new Map<string, Known>()
    for (const known of Object.values<Known>(raw?.texts ?? {})) {
      if (known && typeof known.path === 'string' && Number.isSafeInteger(known.version)) byPath.set(known.path, known)
    }
    cache = { mtimeMs: stat.mtimeMs, byPath }
  }
  return cache.byPath
}

// Change quand l'état de la synchro change : pour qui garde un texte tant que son fichier ne change pas.
export async function originStamp($: any): Promise<number> {
  return S.base ? ((await $.fs.stat(`${S.base}/yah/groups.json`).catch(() => undefined))?.mtimeMs ?? 0) : 0
}

// La provenance du texte du fichier path, tel qu'il est lu (text) ; '' s'il ne vient pas de yah.
export async function originOf($: any, path: string, text: string): Promise<string> {
  if (!S.base || !path) return ''
  const known = (await knownByPath($)).get(path)
  if (!known?.from) return ''
  return known.hash === hashOf(text) ? `version ${known.version} de yah, ${known.from}` : `changé ici depuis la version ${known.version} de yah (${known.from})`
}
