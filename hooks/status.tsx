import { archivedNamed, isTransverse, titleOf } from './cards'
import { twinOf, who } from './registry'
import { L, S } from './state'
import type { Status } from './state'
import { key } from './util'

// ---------- Ligne sous l'invite ----------

// La ligne sous l'invite : le rôle et le groupe de la session, et une alerte
// (rôle archivé, fiche introuvable, rôle tenu par une autre session, rôle sans groupe). Les sessions qui
// attendent la personne sont signalées par les titres d'onglets du terminal.
export async function showStatus($: any) {
  const next: Status = { group: S.group }
  if (S.fiche) {
    const title = titleOf(S.fiche)
    next.role = `${key(title) === key(S.fiche.name) ? title : `${title} (${S.fiche.name})`}${S.fiche.isManager ? ' · manager' : ''}`
    const twin = await twinOf($, S.fiche.name)
    if (twin) next.warn = `aussi tenu par « ${who(twin)} »`
    else if (isTransverse() && S.fiche.strayOf) next.warn = `rôle « ${S.fiche.name} » absent de l'arbre du groupe « ${S.fiche.strayOf.group} » : l'ajouter sous son superviseur dans ${S.fiche.strayOf.path}`
    else if (isTransverse()) next.warn = `rôle « ${S.fiche.name} » sans groupe : ajoute-le à l'arbre d'un groupe`
  } else if (S.role) next.warn = (await archivedNamed($, S.role)) ? `rôle « ${S.role} » archivé` : `rôle « ${S.role} » : fiche introuvable`
  if (S.memoryWarn) next.memory = S.memoryWarn
  if (JSON.stringify(next) === JSON.stringify(L.status)) return
  L.status = next
  $.ui.invalidate('ui.render')
}

export function statusRow($: any, e: any) {
  const { Box, Text } = $.ui.resolve(e)
  const items: any[] = []
  if (L.status.role) items.push(<Text key="role"><Text dimColor>rôle </Text><Text bold>{L.status.role}</Text></Text>)
  if (L.status.group) items.push(<Text key="group"><Text dimColor>groupe </Text>{L.status.group}</Text>)
  if (L.status.warn) items.push(<Text key="warn" color="warning">⚠ {L.status.warn}</Text>)
  if (L.status.memory) items.push(<Text key="memory" color="warning">⚠ {L.status.memory}</Text>)
  if (!items.length) return null
  return (
    <Box key="session" flexDirection="row" gap={2}>
      {items}
    </Box>
  )
}
