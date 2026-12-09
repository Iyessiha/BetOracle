# Retour des résultats dans le moteur de prédiction

Le moteur conserve les probabilités produites pour les coupons et les analyses liées à une fixture API-Sports. La première analyse Oracle ou génération de coupon de chaque journée UTC récupère les scores finaux de la veille (statuts `FT`, `AET` ou `PEN`), les associe par identifiant exact de fixture, puis calcule le score de Brier et le biais moyen entre probabilités annoncées et résultats observés. Le verrou quotidien évite de répéter les appels de synchronisation à chaque analyse.

## Comment la calibration agit

- La fenêtre d'évaluation porte sur les **120 derniers jours**.
- Une seule prévision récente par fixture est retenue pour éviter de compter plusieurs fois un match analysé par plusieurs utilisateurs.
- La correction des probabilités 1/X/2 reste désactivée avant **20 fixtures réglées**.
- Au-delà, le biais observé est rétréci selon la taille de l'échantillon et chaque correction brute est plafonnée à 5 points de pourcentage.
- La forme de chaque équipe est calculée avec ses cinq derniers matchs API-Sports terminés; elle complète les statistiques de saison.
- Le générateur de coupons ne sélectionne que les matchs à venir avec des statistiques et des cotes API-Sports disponibles ainsi qu'un écart modèle/marché positif. Sans données, il ne fabrique pas de cote.

Cette calibration améliore la cohérence statistique, mais **ne garantit pas les résultats** et ne transforme pas l'Oracle en modèle entraîné par apprentissage automatique.

## Mise en service

1. Appliquer `supabase/migrations/007_model_feedback.sql` au projet Supabase.
2. Redéployer les fonctions Edge `oracle` et `coupons`.
3. Vérifier que la génération quotidienne des coupons est planifiée (exemple existant dans `supabase/config.toml`, 07:00 UTC).
4. Le premier jour, il peut ne pas y avoir assez de prévisions déjà associées à des fixtures pour activer la calibration. Le moteur utilise alors les résultats récents et les cotes, sans correction historique.

Les tables et la fonction RPC de retour sont restreintes au rôle `service_role`; elles ne sont pas exposées aux utilisateurs de l'application.
