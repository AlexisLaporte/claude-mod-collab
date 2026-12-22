import { archivedNamed, titleOf } from './cards'
import { isWatched } from './screens'
import { readReleve } from './store'
import { twinLabel, twinOf } from './twins'
import { L, S } from './state'
import type { Status } from './state'
import { hhmm, key } from './util'
import { mailPause, publishedMod } from './yah'
import { modStatus } from './version'

// ---------- Ligne sous l'invite ----------

// La ligne sous l'invite : le rôle et le groupe de la session, son écran quand le site de yah le regarde, et une alerte
// (rôle archivé, fiche introuvable, rôle tenu par une autre session). Les sessions qui
// attendent la personne sont signalées par les titres d'onglets du terminal.
export async function showStatus($: any) {
  const next: Status = { group: S.group }
  if (await isWatched($).catch(() => false)) next.watched = 'écran regardé sur le site de yah'
  if (S.fiche) {
    const title = titleOf(S.fiche)
    next.role = `${key(title) === key(S.fiche.name) ? title : `${title} (${S.fiche.name})`}${S.fiche.isManager ? ' · manager' : ''}`
    const twin = await twinOf($, S.fiche.name)
    if (S.heldBy) next.warn = `conversation déjà ouverte par le processus ${S.heldBy} : celle-ci ne s'inscrit pas`
    else if (twin) next.warn = `aussi tenu par ${twinLabel(twin)}`
  } else if (S.role) {
    next.warn = (await archivedNamed($, S.role)) ? `rôle « ${S.role} » archivé`
      : (await readReleve($)) ? `rôle « ${S.role} » : fiche introuvable` : 'fiches pas encore relevées de yah sur cette machine'
  }
  // Prime sur toute autre alerte : sans prompt.context, la session ne sait rien de son rôle.
  if (S.contextCut) next.warn = `cette session ne reçoit ni sa fiche ni l'annuaire : sur le profil ${S.claudeProfile ?? S.profile}, cc-plugin-sec-default bloque les consignes du mod`
  if (S.memoryWarn) next.memory = S.memoryWarn
  // La pause que la personne a posée : aucune ligne ne devient un tour.
  const pause = await mailPause($)
  if (pause) next.mail = `courrier en pause depuis ${hhmm(pause.since)}`
  const mod = await modStatus($, () => publishedMod($)).catch((err: any) => `mod yah : ${err?.message ?? err}`)
  if (mod) next.mod = mod
  if (JSON.stringify(next) === JSON.stringify(L.status)) return
  L.status = next
  $.ui.invalidate('ui.render')
}

export function statusRow($: any, e: any) {
  const { Box, Text } = $.ui.resolve(e)
  const items: any[] = []
  if (L.status.role) items.push(<Text key="role"><Text dimColor>rôle </Text><Text bold>{L.status.role}</Text></Text>)
  if (L.status.group) items.push(<Text key="group"><Text dimColor>groupe </Text>{L.status.group}</Text>)
  if (L.status.watched) items.push(<Text key="watched" color="warning">◉ {L.status.watched}</Text>)
  if (L.status.warn) items.push(<Text key="warn" color="warning">⚠ {L.status.warn}</Text>)
  if (L.status.mail) items.push(<Text key="mail" color="warning">✉ {L.status.mail}</Text>)
  if (L.status.memory) items.push(<Text key="memory" color="warning">⚠ {L.status.memory}</Text>)
  if (L.status.mod) items.push(<Text key="mod" color="warning">⬆ {L.status.mod}</Text>)
  if (!items.length) return null
  return (
    <Box key="session" flexDirection="row" gap={2}>
      {items}
    </Box>
  )
}
