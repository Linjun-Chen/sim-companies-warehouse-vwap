# Sim Companies VWAP de l’entrepôt

[Choisir la langue](README.md)

Consultez le prix moyen pondéré par les volumes (VWAP) et le prix unitaire après remise, par qualité, pour les produits en stock. Par défaut, les cours d’hier et d’avant-hier sont affichés selon l’heure UTC. Les graphiques journaliers officiels par qualité nécessitent le statut Supporter dans le jeu.

## Installer et mettre à jour

1. Téléchargez `warehouse-vwap-v*.zip` dans **Assets**, puis décompressez l’archive. [Dernière version](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest)
2. Ouvrez `chrome://extensions`, activez le **Mode développeur** et cliquez sur **Charger l’extension non empaquetée**. Sélectionnez le dossier `warehouse-vwap` contenant `manifest.json`.
3. Connectez-vous au jeu et ouvrez l’entrepôt. Dépliez **VWAP de l’entrepôt** pour voir les cours des produits en stock, ou ouvrez la fiche d’un produit pour consulter les prix par qualité.

Pour mettre à jour l’extension, remplacez les fichiers dans son dossier d’origine. Cliquez sur l’icône de rechargement de l’extension déjà installée, puis actualisez l’onglet de l’entrepôt. Gardez le même dossier pour retrouver vos réglages et les cours en cache.

## Remises et langue

Sur la fiche d’un produit, cliquez sur le pourcentage à côté du prix remisé. Vous pouvez modifier la remise du produit et celles des qualités Q0 à Q12. Laissez un champ vide pour reprendre le réglage du niveau supérieur ou saisissez 0 pour appliquer un prix sans remise. Le prix est recalculé dès l’enregistrement.

Le menu de l’extension permet de choisir les cours historiques d’hier, d’avant-hier ou des deux jours séparément, selon l’heure UTC. Vous pouvez activer le cours d’aujourd’hui dans le menu de l’extension. Il s’affiche à part avec la mention « Provisoire » si le graphique officiel contient des données pour la date UTC du jour. Les cours des deux derniers jours UTC complets sont enregistrés sur votre appareil par serveur, produit et qualité. Les contrats entrants affichent un prix de référence pour chaque offre en attente. Si la récupération automatique est activée, elle complète les cours manquants même pour les produits et qualités hors stock.

L’interface suit la langue de Chrome par défaut. Pour la changer, ouvrez l’extension depuis la barre d’outils, puis **Tous les paramètres → Langue**.
