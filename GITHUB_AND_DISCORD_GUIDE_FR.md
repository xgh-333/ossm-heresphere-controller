# Guide de publication GitHub et Discord

Ce fichier sert de pense-bête pour la publication de la RC2.

## Fichiers à placer dans le dépôt GitHub

À la racine du dépôt public :

- `README.md`
- `NOTICE.md`
- `NO_LICENSE.md`

Tu peux également ajouter :

- `RELEASE_NOTES_v0.1.9-rc2.md`
- une capture d'écran de l'application dans un dossier `images`

## Paramètres conseillés pour la Release

Tag :

```text
v0.1.9-rc2
```

Titre :

```text
OSSM HereSphere Controller v0.1.9 RC2
```

Coche **Set as a pre-release**.

Copie le contenu de `RELEASE_NOTES_v0.1.9-rc2.md` dans la description de la Release.

## Partage dans Discord

Une fois la Release publiée, copie l'adresse de la page du dépôt GitHub.

Utilise ensuite le texte de `DISCORD_ANNOUNCEMENT_TEMPLATE.md` et remplace le texte entre crochets par le lien du dépôt GitHub.
