# Pont Google Sheets de Mon Sport

Ces fichiers sont la version validée du script Apps Script « Mon Sport - pont Google Sheets ».
Le script installé chez Gaétan lit `version.txt` toutes les heures. Si le numéro dépasse le sien,
il se remplace par `Code.gs` et `appsscript.json`, puis met à jour son déploiement (même adresse, même clé).

- Aucun secret ici : la clé (CLE), le classeur du journal et le classeur des congés sont dans les propriétés du script.
- Une nouvelle version n'est publiée ici qu'après l'accord de Gaétan.
- Une version qui demanderait une autorisation Google de plus n'est pas appliquée toute seule.
- L'état du pont est visible dans l'onglet « Pont » du classeur « Mon Sport - Journal ».
