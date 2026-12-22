# Firebase account-management functions

The callable functions in this directory use the Admin SDK to list, create, and disable Firebase Authentication accounts. They authorize every request against the Admin UID in `src/firebase.ts` and `firestore.rules`.

The Admin panel can be built and type-checked locally without deploying these functions. Account management will remain unavailable in the app until the functions are deployed to the same Firebase project.

Before deploying:

1. Confirm the Firebase project and billing requirements for Cloud Functions. Do not enable billing or deploy without project-owner approval.
2. Select the intended Firebase project with the Firebase CLI (`firebase use --add`).
3. Install dependencies and build from this directory: `npm install`, then `npm run build`.
4. Deploy only the account functions with `firebase deploy --only functions`.

Creating an account does not assign a default password. The app sends the account owner a Firebase password-setup email. Disabling an account prevents future sign-ins and revokes refresh tokens; existing ID tokens can remain valid until they expire.
