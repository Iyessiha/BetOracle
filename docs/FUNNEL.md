# Parcours utilisateur — Betoracl Pro

## Parcours principal actuel

```text
Accueil / page tarifaire
        ↓
Inscription réelle (signup.html) — compte créé par auth-secure
        ↓
Bienvenue / découverte du compte
        ↓
Analyse réelle (analyse.html) — nécessite une session et des crédits disponibles
        ↓
Offre de plan, si l’utilisateur veut accéder à une fonctionnalité payante
        ↓
Checkout authentifié → paiement GeniusPay → confirmation serveur
```

`/onboarding` est conservé comme page de transition avec un lien direct vers l’inscription réelle. Il ne produit plus de faux coupon ni de résultat de prédiction simulé.

## Règles d’expérience

- Ne jamais présenter des données d’exemple comme une analyse personnalisée ou un pronostic à miser.
- Une démonstration statique doit être explicitement signalée comme fictive ; à défaut, ne pas simuler le calcul.
- La création du compte passe par `public/signup.html` et la fonction `auth-secure`. Ne pas demander un mot de passe dans une page d’onboarding qui ne crée pas effectivement le compte.
- Le plan reste une intention jusqu’au paiement confirmé par le serveur ; ne pas annoncer un accès premium avant confirmation.
- Les prix visibles sont ceux appliqués par `supabase/functions/payments/index.ts` :

| Plan | Semaine | Mois |
|---|---:|---:|
| Free | 0 FCFA | 0 FCFA |
| Starter | 500 FCFA | 1 500 FCFA |
| Pro | 1 000 FCFA | 3 000 FCFA |
| Elite | 2 000 FCFA | 6 000 FCFA |

Le checkout et les messages de confirmation doivent rester cohérents avec cette source. VIP n’est pas proposé tant que l’API de paiement et les droits du plan ne le prennent pas en charge.

## À mesurer

Établir une baseline réelle avant de fixer des objectifs : clic vers l’inscription, complétion d’inscription, première analyse réussie, affichage du paywall, démarrage du checkout, paiement confirmé et erreurs par étape. Ne jamais envoyer de mot de passe ou de données personnelles sensibles aux outils d’analytics.
