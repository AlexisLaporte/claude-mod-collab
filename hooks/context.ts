import { S } from './state'

// ---------- Les consignes du mod ----------
// Le moteur n'appelle prompt.context qu'à la première requête et quand le mod l'a redemandé
// (invalidate) : chaque demande est notée, pour savoir si un tour l'a laissée sans réponse.
export async function askContext($: any) {
  S.contextWanted = await $.clock.now()
  $.ui.invalidate('prompt.context')
}
