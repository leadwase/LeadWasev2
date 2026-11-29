# LeadWase — Cartes de visite connectées NFC

## Stack
- Frontend : HTML/CSS/JS vanilla multi-pages
- Backend  : Vercel (api/**, serverless functions) + Firebase Auth + Firestore
  (plan Spark/gratuit — aucune fonctionnalité payante type Cloud Functions n'est utilisée)
- Paiement : FeexPay (Mobile Money Bénin + carte bancaire)
- Hosting  : Vercel

## Installation
```bash
npm install
vercel link
vercel dev   # développement local
```
Firebase n'est utilisé ici que pour Auth + Firestore (SDK Admin côté serveur, voir
lib/firebaseAdmin.js) — aucun déploiement `firebase deploy` n'est nécessaire.

## Configuration
1. Remplir public/js/firebase-config.js avec vos clés Firebase
2. Variables d'environnement Vercel (voir .env.example) : clés Firebase Admin, `FEEXPAY_API_KEY`,
   `FEEXPAY_SHOP_ID`, `FEEXPAY_WEBHOOK_SECRET`
3. Configurer le webhook dans le dashboard FeexPay :
   URL : https://www.leadwase.com/api/webhook/payment
   Activer la signature HMAC et copier le secret dans `FEEXPAY_WEBHOOK_SECRET`
4. Pour la carte bancaire : valider le dossier KYB carte sur https://app-v2.feexpay.me/card-kyb
5. Déployer sur Vercel (voir vercel.json)