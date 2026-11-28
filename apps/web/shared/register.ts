import { createUserWithEmailAndPassword, updateProfile, type User } from 'firebase/auth';
import { connect } from './firebase';
import { isAndroidApp, watchAndroidRelease } from './android';

watchAndroidRelease();
if (isAndroidApp) document.querySelector('.register-download-app')?.remove();

const form = document.querySelector<HTMLFormElement>('#registerForm')!;
const fields = form.querySelector<HTMLFieldSetElement>('.register-fields')!;
const submit = form.querySelector<HTMLButtonElement>('#regBtn')!;
const status = form.querySelector<HTMLElement>('#registerStatus')!;
const password = form.querySelector<HTMLInputElement>('#password')!;
const confirmation = form.querySelector<HTMLInputElement>('#confirmPass')!;
const inviteCode = form.querySelector<HTMLInputElement>('#inviteCode')!;
const terms = form.querySelector<HTMLInputElement>('#terms')!;
const visibility = form.querySelector<HTMLButtonElement>('#togglePassBtn')!;

let client: Awaited<ReturnType<typeof connect>> | undefined;
let account: { user: User; name: string } | undefined;

visibility.addEventListener('click', () => {
  const showing = password.type === 'text';
  password.type = showing ? 'password' : 'text';
  visibility.textContent = showing ? 'Show' : 'Hide';
  visibility.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
});

function clearConfirmationError() {
  confirmation.setCustomValidity('');
}

password.addEventListener('input', clearConfirmationError);
confirmation.addEventListener('input', clearConfirmationError);
inviteCode.addEventListener('input', () => inviteCode.setCustomValidity(''));

function signupError(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
  switch (code) {
    case 'auth/email-already-in-use': return 'An account already uses this email. Sign in to continue.';
    case 'auth/invalid-email': return 'Enter a valid email address.';
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements': return 'Choose a different password that meets the account requirements.';
    case 'auth/too-many-requests': return 'Too many attempts. Wait a moment and try again.';
    default: return 'We could not create your account. Please try again.';
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled || !form.reportValidity()) return;
  const code = inviteCode.value.trim();
  if (!code) {
    inviteCode.setCustomValidity('Enter your invitation code.');
    inviteCode.reportValidity();
    return;
  }
  if (!account && password.value !== confirmation.value) {
    confirmation.setCustomValidity('Passwords do not match.');
    confirmation.reportValidity();
    return;
  }

  const data = new FormData(form);
  form.dataset.busy = 'true';
  submit.disabled = true;
  fields.disabled = true;
  status.textContent = '';
  submit.textContent = account ? 'Setting up workspace...' : 'Creating account...';

  try {
    client ??= await connect('user');
    if (!account) {
      const email = String(data.get('email')).trim();
      const name = String(data.get('name')).trim();
      await client.auth.authStateReady();
      const signedIn = client.auth.currentUser;
      const user = signedIn?.email?.toLowerCase() === email.toLowerCase()
        ? signedIn
        : (await createUserWithEmailAndPassword(client.auth, email, password.value)).user;
      account = { user, name };
      for (const field of fields.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) {
        if (field !== inviteCode && field !== terms) field.disabled = true;
      }
    }

    if (account.user.displayName !== account.name) {
      await updateProfile(account.user, { displayName: account.name });
    }
    await client.call('access', { name: account.name, inviteCode: code });
    location.replace('/trade');
  } catch (error) {
    const invalidInvite = account && error && typeof error === 'object' && 'code' in error && error.code === 'functions/invalid-argument';
    status.textContent = invalidInvite
      ? 'This invitation code is invalid or has been replaced. Enter a valid code to complete your account.'
      : account ? 'Your account is created. Retry to finish setting up your workspace.' : signupError(error);
    fields.disabled = false;
    submit.disabled = false;
    submit.textContent = account ? 'Retry workspace setup' : 'Create account';
    if (invalidInvite) inviteCode.focus();
  } finally {
    delete form.dataset.busy;
  }
});

submit.disabled = false;
