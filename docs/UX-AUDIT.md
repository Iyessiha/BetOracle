# Audit UX — Betoracl Pro

**Date :** 8 décembre 2026  
**Périmètre :** pages publiques, parcours d’onboarding, inscription, analyse, tarifs/paiement et espace membre.  
**Méthode :** revue statique du dépôt (HTML/CSS/JS, routes et documentation), parcours reconstruits à partir du code. Aucun test utilisateur, accès aux analytics de production, ni test navigateur/backend n’a été réalisé : les constats ci-dessous sont des constats de conception/code, pas une mesure des taux de conversion.

> **État après correctifs (8 décembre 2026) :** le parcours simulé a été retiré au profit de l’inscription réelle ; les champs de mot de passe ne sont plus demandés dans un onboarding sans création de compte ; les prix publics ont été alignés sur l’API de paiement ; l’offre VIP non achetable et les taux de confiance statiques non sourcés ont été retirés. Le tableau de bord a ensuite été réordonné pour placer les actions courantes avant les indicateurs, et l’interface admin dispose d’un basculeur vers l’espace utilisateur avec un retour visible vers l’administration. Les constats ci-dessous décrivent l’état observé pendant l’audit initial. Les tests utilisateur et la vérification de production restent à faire.

## Synthèse

Le produit a beaucoup de fonctionnalités et une identité visuelle reconnaissable, mais l’expérience actuelle demande à l’utilisateur de **croire à une promesse avant de lui montrer une preuve fiable**. Le plus grand levier n’est pas d’ajouter des écrans : c’est de rendre le premier résultat réellement utile, supprimer les ruptures entre parcours, puis unifier les promesses et les tarifs.

### Diagnostic qualitatif

| Dimension | État | Pourquoi |
|---|---|---|
| Compréhension de la valeur | À renforcer | « Oracle », coupons, crédits, outils et niveaux de risque sont présentés ensemble sans préciser assez tôt ce qui est réellement calculé et ce qui est inclus gratuitement. |
| Activation / premier succès | Bloquant | Le parcours d’accueil simule une analyse, puis demande un compte et un plan ; les identifiants entrés dans ce parcours ne sont pas transmis à l’inscription. |
| Confiance | À risque | L’onboarding affiche une analyse et des sélections prédéfinies comme si elles venaient d’être calculées ; plusieurs chiffres et tarifs diffèrent selon les pages. |
| Conversion paiement | Friction élevée | Le passage onboarding → checkout ne conserve pas les identifiants et ne réutilise pas correctement toutes les options sélectionnées. |
| Cohérence | Faible | Plusieurs portes d’entrée (inscription, onboarding, analyse, coupons, checkout) et des formulations/prix différents exposent à des parcours divergents. |
| Accessibilité / mobile | À améliorer | Des sélecteurs sont des `div` cliquables, les erreurs de formulaire reposent souvent sur des alertes navigateur, et les pages s’appuient sur des polices/CDN tiers. |

## Constats prioritaires

### P0 — Le parcours d’onboarding crée une attente de résultat réel, mais affiche un résultat simulé

**Observation.** `public/onboarding.html` présente un historique « validé », demande un profil, un club, une ligue et jusqu’à cinq matchs, puis lance un écran « L’Oracle travaille ». Pourtant, `startOracle()` attend environ 3,6 secondes au moyen d’un `setInterval`, puis `buildCoupon()` choisit des données et cotes prédéfinies (`MATCHES`, `ODDS`, `TIPS`) dans le navigateur. Aucun appel au moteur Oracle n’est fait dans ce flux.

**Impact UX.** Un nouvel utilisateur peut raisonnablement croire que les sélections et probabilités ont été calculées pour ses matchs. Si la réalité du service diffère, la confiance est perdue au moment le plus sensible — avant la création du compte ou le paiement. Dans un produit d’aide aux paris, cela pose également un enjeu de jeu responsable : une simulation ne doit pas être présentée comme une recommandation exploitable.

**Recommandation.** Remplacer immédiatement cette démo par l’une de ces options explicites :
1. un exemple statique clairement marqué **« Démonstration — données fictives, ne pas miser »** ; ou
2. un appel réel à l’API, avec date de fraîcheur, sources, état d’indisponibilité et limites du modèle visibles.

Ne jamais afficher une cote, un gain potentiel ou une sélection illustrative comme un résultat personnalisé réel. Présenter les probabilités avec une explication simple, pas comme une promesse de gain.

### P0 — L’onboarding collecte des identifiants qui ne sont jamais créés ni conservés

**Observation.** Dans l’étape 6, le formulaire e-mail/mot de passe ne fait qu’une validation minimale en JavaScript, puis passe à l’étape 7. Pour un plan payant, le CTA redirige vers `/checkout.html?plan=…&billing=…&method=…`; aucune requête de création de compte n’est déclenchée et les identifiants ne sont pas transmis. Le checkout vérifie un token de session ; sans token, le choix du plan renvoie vers la connexion. Pour le plan gratuit, le parcours envoie vers `/signup` sans préremplir les données déjà saisies.

**Impact UX.** L’utilisateur doit ressaisir ses informations, peut croire qu’un compte a été créé alors que ce n’est pas le cas, ou se retrouve bloqué par une connexion. C’est une rupture directe du parcours d’activation et un risque d’abandon élevé.

**Recommandation.** Choisir une seule séquence et la rendre cohérente :
- **Option recommandée :** première valeur réelle → création de compte légère (e-mail + mot de passe) → résultat sauvegardé → proposition de plan/paiement ; ou
- compte d’abord, puis onboarding et résultat.

Dans les deux cas, créer effectivement le compte avant d’annoncer sa création, conserver l’état du parcours de façon sécurisée, transmettre le choix de plan/période jusqu’au checkout et proposer un retour explicite en cas d’échec. Ne pas conserver de mot de passe en clair dans `localStorage`/`sessionStorage` pour « réparer » le préremplissage.

### P1 — Trop d’étapes avant la preuve de valeur

**Observation.** Le parcours d’accueil expose sept étapes numérotées après l’écran d’introduction : profil de risque, club favori, ligues, sélection de matchs, attente d’analyse, compte, choix de plan/paiement. La sélection de club et plusieurs préférences ne sont pas nécessaires pour comprendre le produit.

**Impact UX.** Effort important avant que l’utilisateur sache si l’outil répond à son besoin. Les demandes successives de personnalisation ressemblent à un questionnaire d’acquisition plutôt qu’à une expérience utile.

**Recommandation.** Ramener le chemin principal à trois moments :
1. **Découvrir** : voir un exemple vérifiable et comprendre la méthode ;
2. **Essayer** : lancer une analyse réelle avec une équipe/un match, sans personnalisation obligatoire ;
3. **Continuer** : créer un compte pour sauvegarder l’analyse, puis choisir le plan au moment où une fonctionnalité payante est effectivement sollicitée.

Déplacer le profil, le club et les ligues dans les préférences du compte. Ajouter « Ignorer » uniquement quand l’étape est facultative, et permettre de reprendre un parcours interrompu.

### P1 — Tarifs et contenu des plans ne sont pas suffisamment cohérents

**Observation.** La page d’accueil affiche Starter à 750 FCFA/semaine et Pro à 1 500 FCFA/semaine ; le README annonce d’autres montants (500 et 1 000 FCFA/semaine). La page publique présente Free, Starter, Pro, Elite et VIP ; checkout ne liste que Free, Starter, Pro et Elite ; les fichiers d’onboarding/inscription ne proposent pas tous le même ensemble. Les affirmations de crédits et fonctionnalités apparaissent également à plusieurs endroits.

**Impact UX.** L’utilisateur ne sait pas quel prix fait foi, quel plan correspond à son usage, ni si le plan choisi sera disponible au paiement. Cette ambiguïté augmente les abandons et les demandes au support.

**Recommandation.** Créer une source unique de tarifs/entitlements consommée par toutes les pages. Afficher systématiquement : prix, durée, renouvellement, équivalent mensuel si utile, limites de crédits, mode de résiliation et fonctionnalités incluses. Aligner la page d’accueil, l’inscription, le checkout, le README et les messages transactionnels. Vérifier le maintien du plan, la période et le moyen de paiement sélectionnés jusqu’à la confirmation — y compris le cas VIP.

### P1 — Chiffres de preuve sociale et bénéfices difficiles à vérifier

**Observation.** L’onboarding affiche « 82 341 parieurs actifs » ; les métadonnées d’inscription annoncent « 3 200+ » ; la page d’accueil utilise des statistiques, des témoignages avec gains individuels et des promesses de résultats. Ce sont des chiffres/contenus intégrés directement aux pages, et les sources ou périodes ne sont pas indiquées dans l’interface.

**Impact UX.** Des nombres différents font douter de la fiabilité générale, même si chaque chiffre a une explication légitime. Des gains mis en avant sans contexte peuvent aussi être interprétés comme un résultat attendu.

**Recommandation.** Afficher uniquement des indicateurs calculés et datés (période, définition, méthode de validation), ou supprimer les chiffres invérifiables. Présenter les résultats gagnants **et perdants** sur une période cohérente, avec rendement net, nombre de sélections et règles de calcul. Les témoignages doivent être authentiques, autorisés et contextualisés ; préciser qu’ils ne prédisent pas les résultats futurs.

### P1 — La page d’accueil présente beaucoup de fonctionnalités avant le cas d’usage principal

**Observation.** La landing page enchaîne hero, ligues, six fonctionnalités, outils, coupon, historique, cinq offres commerciales (VIP inclus), témoignages, bookmakers, tutoriel, CTA et avertissement. Le hero emploie des formulations larges (« paris intelligents », « Oracle IA »), alors que le visiteur doit encore comprendre le résultat concret qu’il obtient gratuitement.

**Impact UX.** L’attention est dispersée et les visiteurs peuvent confondre l’aide à la décision avec une garantie ou un service de pronostics. L’abondance d’offres retarde le premier choix.

**Recommandation.** Structurer la page dans cet ordre :
1. promesse concrète et limitée (« analyser un match et comprendre les probabilités ») ;
2. aperçu réel d’une analyse, avec explication de chaque donnée ;
3. preuve de qualité et limites (historique complet, méthode, fraîcheur des données) ;
4. un CTA principal et un chemin gratuit clairement décrit ;
5. comparaison de plans puis FAQ, paiements et jeu responsable.

Réduire les répétitions de CTA et ne garder qu’un plan recommandé si les différences sont simples. Mettre les détails techniques des outils plus bas ou dans des pages dédiées.

### P2 — Interactions et erreurs insuffisamment accessibles/prévisibles

**Observation.** Dans l’onboarding, les choix de profil, club, ligues et matchs sont principalement des `div` avec gestionnaire de clic, sans sémantique native de bouton/radio/checkbox. Les étapes ne semblent pas restaurer leur état via l’URL. Plusieurs erreurs d’analyse utilisent `alert()`. Les animations de l’accueil et de l’onboarding n’ont pas de réduction explicite pour `prefers-reduced-motion` dans les styles examinés.

**Impact UX.** Parcours difficile au clavier/lecteur d’écran, perte d’état au retour navigateur, messages d’erreur brusques et inconfort possible pour les utilisateurs sensibles au mouvement.

**Recommandation.** Utiliser des `<button>` ou contrôles natifs, `aria-pressed`/`fieldset`/`legend`, focus clavier visible, annonces `aria-live` pour progression/erreurs et un résumé d’erreurs directement sous les champs. Supporter `prefers-reduced-motion`, garder une cible tactile d’au moins 44 px et sauvegarder une progression non sensible. Tester clavier seul, lecteur d’écran et largeurs 320–390 px.

### P2 — Dépendance à des ressources distantes et lourdeur potentielle sur mobile

**Observation.** Plusieurs pages chargent des polices Google, des icônes CDN, ainsi que des images/logos distants ; le hero de la landing inclut des visuels haute définition. Le public prioritaire inclut l’Afrique de l’Ouest, où une connexion mobile instable ou coûteuse doit être prise en compte.

**Impact UX.** L’interface peut se charger tardivement ou perdre une partie de son style si un tiers est lent/injoignable ; cela fragilise notamment l’inscription et l’accès aux boutons.

**Recommandation.** Mesurer LCP/INP/CLS sur mobile avant toute optimisation, puis héberger localement les polices/icônes essentielles, différer les images sous la ligne de flottaison, compresser les visuels, fixer leurs dimensions et prévoir un rendu fonctionnel sans CDN. Garder un état de chargement explicite et court pour chaque donnée dynamique.

## Parcours cible proposé

```text
Landing claire
  → exemple réel (ou démo explicitement fictive)
  → une analyse gratuite, avec sources et limites
  → créer un compte pour sauvegarder / recevoir les crédits
  → première action utile dans le dashboard
  → paywall contextualisé uniquement si une limite est atteinte
  → checkout avec plan, période et méthode conservés
  → confirmation + prochaine action immédiate
```

Le dashboard doit ensuite répondre en premier à : **« Que puis-je faire maintenant ? »**, et non afficher une longue liste de fonctionnalités. Pour chaque état vide, expliquer la prochaine action ; pour les échecs, proposer une reprise sans perte de données.

## Plan d’action recommandé

### Dans les 48 heures — supprimer les ruptures de confiance
- Marquer la démo onboarding comme fictive ou la connecter à une vraie analyse ; désactiver tout affichage de « gain potentiel » présenté comme personnalisé tant que les données ne sont pas réelles.
- Corriger le chemin de création de compte : ne pas accepter les identifiants puis les abandonner ; ne jamais suggérer que le compte existe avant confirmation serveur.
- Aligner prix/plans visibles sur l’offre effectivement achetable.
- Retirer ou sourcer les chiffres de membres, taux et gains qui ne sont pas vérifiables dans l’interface.

### Semaine 1 — réduire l’effort d’activation
- Tester un onboarding court (analyse réelle → compte → résultat sauvegardé).
- Reporter les préférences facultatives au dashboard.
- Harmoniser les liens et redirections (`/signup`, `/onboarding`, `/analyse`, `/checkout`) et préserver le contexte de retour.
- Ajouter des états « chargement / vide / erreur / réussi » cohérents et des erreurs de formulaire intégrées à la page.

### Semaines 2–3 — fiabiliser et mesurer
- Définir une source unique des plans et fonctionnalités.
- Instrumenter le parcours : `landing_cta`, `analysis_started`, `analysis_succeeded`, `signup_started`, `signup_succeeded`, `paywall_viewed`, `checkout_started`, `payment_succeeded` et événements d’erreur. Ne jamais inclure mot de passe, données de pari sensibles ou informations personnelles non nécessaires.
- Mesurer les taux par appareil, pays/canal et étape ; enregistrer les abandons et erreurs sans exposer de secrets.
- Faire des tests d’utilisabilité modérés avec 5–8 utilisateurs de Côte d’Ivoire/Sénégal/Burkina, débutants et habitués, sur téléphone et réseau mobile moyen. Observer sans guider : « Trouve une analyse et explique ce qu’elle signifie », puis « Choisis un plan et dis ce que tu vas payer ».
- Auditer clavier, lecteur d’écran, contraste, mouvement réduit et performance mobile.

## Mesures de succès

Établir une baseline avant de fixer des objectifs chiffrés. Suivre au minimum :

- taux de complétion de l’analyse réelle ;
- temps médian entre arrivée et première valeur utile ;
- abandon à chaque étape d’inscription et de paiement ;
- pourcentage de retours à la connexion causés par une session absente ;
- erreurs de sélection de plan/période et écarts prix affiché → prix payé ;
- proportion d’utilisateurs capables d’expliquer une probabilité et le risque associé après consultation ;
- LCP et taux d’erreur de chargement sur Android/mobile.

**Conclusion :** la priorité absolue est de faire correspondre l’expérience à la réalité du produit. Une analyse courte, authentique et compréhensible, suivie d’une création de compte fluide, améliorera probablement davantage l’activation et la confiance qu’une nouvelle couche visuelle ou une offre supplémentaire.
