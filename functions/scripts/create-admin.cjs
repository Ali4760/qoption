const admin = require('firebase-admin');
const path = require('path');

const usage = 'Usage: GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json node scripts/create-admin.cjs <email> <password> [displayName]';
const keyPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
if (!keyPath) {
  console.error('Missing GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_SERVICE_ACCOUNT_PATH.');
  console.error(usage);
  process.exit(1);
}

const cert = require(path.resolve(keyPath));

admin.initializeApp({
  credential: admin.credential.cert(cert),
  projectId: cert.project_id || process.env.GCLOUD_PROJECT || 'qoption-6c226'
});

const auth = admin.auth();
const db = admin.firestore();

async function createAdmin(email, password, displayName) {
  if (!email || !password || password.length < 10) {
    console.error('Provide an email and a password of at least 10 characters.');
    console.error(usage);
    process.exit(1);
  }

  console.log(`Setting up admin user: ${email}...`);
  let userRecord;
  try {
    userRecord = await auth.getUserByEmail(email);
    console.log(`Found existing Auth user with UID: ${userRecord.uid}`);
    await auth.updateUser(userRecord.uid, {
      password: password,
      emailVerified: true,
      displayName
    });
    console.log('Updated existing user password and verified email.');
  } catch (err) {
    if (err.code === 'auth/user-not-found') {
      userRecord = await auth.createUser({
        email: email,
        password: password,
        emailVerified: true,
        displayName
      });
      console.log(`Created new Auth user with UID: ${userRecord.uid}`);
    } else {
      throw err;
    }
  }

  const uid = userRecord.uid;
  const roles = ['admin', 'finance', 'support'];
  const staffRef = db.collection('staff').doc(uid);
  await staffRef.set({
    active: true,
    allClients: true,
    roles,
    updatedAt: Date.now()
  });
  console.log(`Created/updated staff document at staff/${uid}`);

  const profileRef = db.collection('profiles').doc(uid);
  const profileDoc = await profileRef.get();
  if (!profileDoc.exists) {
    await profileRef.set({
      uid: uid,
      email: email,
      name: displayName,
      nameSearch: displayName.toLowerCase(),
      createdAt: Date.now(),
      tradeEnabled: true,
      withdrawalEnabled: true,
      assignedTo: ''
    });
    console.log(`Created profile at profiles/${uid}`);
  }

  console.log('\n=======================================');
  console.log('SUCCESS! Admin account is ready:');
  console.log(`Email:    ${email}`);
  console.log(`UID:      ${uid}`);
  console.log(`Roles:    ${roles.join(', ')}`);
  console.log('Verified: true');
  console.log('=======================================\n');
}

const email = (process.argv[2] || '').trim();
const password = process.argv[3] || '';
const displayName = (process.argv[4] || 'Qoption Admin').trim() || 'Qoption Admin';

createAdmin(email, password, displayName).catch(err => {
  console.error('Error creating admin:', err.message || err);
  process.exit(1);
});
