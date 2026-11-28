# LeadWase — Cartes de visite connectées NFC

## Stack
- Frontend : HTML/CSS/JS vanilla multi-pages
- Backend  : Firebase Auth + Firestore + Cloud Functions
- Paiement : FeexPay (Mobile Money Bénin + carte bancaire)
- Hosting  : Firebase Hosting

## Installation
```bash
npm install -g firebase-tools
firebase login
firebase init   # Hosting + Firestore + Functions
cd functions && npm install
cd ..
firebase deploy
```

## Configuration
1. Remplir public/js/firebase-config.js avec vos clés Firebase
2. Variables d'environnement Vercel (voir .env.example) : `FEEXPAY_API_KEY`, `FEEXPAY_SHOP_ID`,
   `FEEXPAY_WEBHOOK_SECRET`
3. Configurer le webhook dans le dashboard FeexPay :
   URL : https://leadwase.com/api/webhook/payment
   Activer la signature HMAC et copier le secret dans `FEEXPAY_WEBHOOK_SECRET`
4. Pour la carte bancaire : valider le dossier KYB carte sur https://app-v2.feexpay.me/card-kyb
5. Déployer sur Vercel (voir vercel.json). Le dossier `functions/` (Firebase Cloud Functions)
   semble être une ancienne implémentation parallèle non migrée — à vérifier/supprimer si inutilisée.