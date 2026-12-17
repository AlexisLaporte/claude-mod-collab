---
name: memory
description: Entretient et écrit la mémoire locale (~/.claude*/projects/<silo>/memory/). Nettoie d'abord — chemins morts, liens cassés, chantiers clos qui se disent ouverts, index surdimensionné, repérés par drift-lint — puis écrit les pointeurs vers oto.now et les préférences personnelles. Couche mono-poste : jamais le domicile d'un savoir réutilisable, qui va dans oto.now (/oto).
disable-model-invocation: false
argument-hint: "[lint | faits…]"
---

# /session:memory — entretenir et écrire la mémoire locale

La vue `/role` ▸ mémoire montre les fichiers, leur poids et ce que drift-lint relève ; la ligne sous l'invite avertit quand l'index dépasse 8 000 caractères ou 120 lignes, ou qu'un fichier dépasse 10 Ko.

La mémoire vit dans `~/.claude*/projects/<silo>/memory/`, indexée par `MEMORY.md`. Le silo est dérivé du **dépôt git** courant : tous les sous-dossiers d'un dépôt partagent une mémoire, deux dépôts n'en partagent aucune, et il n'y a **pas** de cumul hiérarchique comme pour les CLAUDE.md.

**Mono-poste.** Elle ne survit ni au changement de machine, ni à une session ailleurs. Un fait qui n'existe qu'ici n'existe pas pour les autres.

## 1. Nettoyer

La mémoire dérive en silence : un chemin renommé, une issue fermée, un chantier clos que personne n'est revenu marquer. C'est le défaut le plus coûteux — une mémoire fausse envoie un agent dans le vide avec l'autorité d'un fait établi.

```bash
drift-lint memory            # le silo courant
drift-lint memory --all      # tous les silos, tous les profils
drift-lint memory --github   # + l'état réel des issues citées (lent)
```

Ce qu'il rend, et quoi en faire :

| Signalement | Action |
|---|---|
| **chemin mort** | le chemin a bougé : corriger. Vérifier où il est parti avant de réécrire |
| **chemin mort (peut-être assumé)** | le chemin est cité *dans* une mise en garde (« n'existe plus ») : à lire, souvent rien à faire |
| **index** : trop lourd, sans sections, mémoires absentes de l'index | l'index est relu à **chaque session** : une ligne courte par mémoire, un titre lisible, jamais le contenu. Une mémoire absente de l'index n'est jamais vue : l'indexer, la fusionner ou la supprimer |
| **chantier figé** | un `project` qui se dit « PENDING » sans avoir bougé depuis des mois. Vérifier le réel (issues, commits, disque) **avant** de conclure, puis clore ou relancer |
| **volume** | au-delà de 10 Ko, le fichier est devenu un journal : on le paie entier à chaque ouverture. Le scinder par sujet, ou le dégraisser |
| **frontmatter** | pas de `name:`, ou type inconnu : corriger |

Ne jamais conclure sur la seule lecture d'une mémoire : confronter au réel (`test -e`, `gh issue view`, `git log`) avant de corriger ou de clore. Montrer ce qui va changer avant de l'appliquer.

**Un fait qui bouge ne se fige pas dans une mémoire.** Le nom d'un outil, d'un CRM, d'un service change — et chaque bascule laisse la mémoire fausse pendant des mois. Écrire la règle stable (« la fiche CRM d'abord, le dossier seulement si collaboration suivie ») et pointer la source vivante pour le nom.

## 2. Écrire

Deux choses, et deux seulement :
- des **pointeurs** courts vers le durable, qui vit dans oto.now (espace « otomata », ou « oto » pour le produit : dossier de la mission, pages de référence) ;
- ce qui est **strictement personnel** : préférences de ton et de process de l'utilisateur, quirks de ce poste.

### Le test avant d'écrire ici

*Un autre agent, sur une autre machine, sur une autre mission, en aurait-il besoin ?*
- **Oui** → ce n'est pas de la mémoire locale : c'est une page oto.now (`/oto`). Ici on ne pose que le pointeur.
- **Non**, c'est propre à l'utilisateur ou à ce poste → mémoire locale.

Une méthode, une doctrine, un fait de domaine, une correction qui vaut pour tous les agents : **oto.now**. Le `feedback_*` local garde ce qui relève de la relation avec cet utilisateur : son ton, ses attentes de format, sa façon de vouloir qu'on lui rende compte.

### Quand écrire ici

- **Pointeur** : un fait durable vient d'être écrit dans oto.now → une ligne ici (`project` ou `reference`) avec le lien de la page, les chiffres clés si utiles, rien d'autre. Un pointeur vers une page, un projet ou un datastore d'oto.cx est périmé (bascule du 16/12/2026) : le remplacer par le chemin oto.now que donne la table de correspondance d'« oto cto », jamais par un chemin deviné.
- **Préférence personnelle** de style ou de process, qui vaut au-delà de ce dépôt → `feedback_*`.
- **Fait sur l'utilisateur** (rôle, expertise, initiative en cours) → `user`.
- **Quirk de ce poste**, ou référence à un système externe qu'on ne partagerait pas → `reference_*`.
- État projet daté **non encore** dans oto.now (MCP indisponible) → `project`, en signalant qu'il doit migrer ; purger à échéance.

### Format

Un fichier = **un** fait. Frontmatter :

```markdown
---
name: <slug-kebab>
description: <résumé 1 ligne — sert à juger la pertinence au rappel>
metadata:
  type: user | feedback | project | reference
---

<le fait ; pour feedback/project, suivre de **Why:** et **How to apply:**. Lier avec [[autre-name]].>
```

- Lier avec `[[name]]` — le **slug `name:`** de la cible, pas son nom de fichier.
- Convertir les dates relatives en absolues.
- Index : une ligne `- [Titre lisible](fichier.md) — accroche courte`, rangée sous une section. Jamais le contenu dans `MEMORY.md`, jamais le nom de fichier comme libellé.
- Avant de sauver : chercher un fichier qui couvre déjà le sujet → le mettre à jour plutôt que dupliquer. Supprimer une mémoire qui s'avère fausse. Une mémoire locale qui contient du savoir réutilisable : le pousser (`/oto`) et la réduire à un pointeur.

### Valider avant d'écrire

Ne **jamais** écrire en mémoire en silence. Montrer les mémoires envisagées — pour chacune le `name` et le **fait tel qu'il serait écrit** — et laisser l'utilisateur retenir ou retirer. Le seuil d'entrée est volontairement haut : c'est ce qui survit aux sessions.

## Ne pas écrire ici

- Ce que le dépôt enregistre déjà (structure, fix passés, historique git, CLAUDE.md)
- Ce qui n'intéresse que la conversation courante
- Un savoir réutilisable sans son domicile oto.now — le domicile d'abord, le pointeur ensuite

## Output

- Ce qui a été **corrigé** : faits faux, liens, index, chantiers clos — avec ce qui a servi de preuve
- Ce qui a été **écrit** : mémoires créées ou mises à jour, en distinguant pointeurs et préférences
- Ce qui **reste** à trancher par l'utilisateur, et pourquoi
