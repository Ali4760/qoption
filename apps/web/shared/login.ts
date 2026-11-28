import { isAndroidApp } from './android';
import { brand } from './screens';
import { esc, formStatus } from './view';

const androidDownloadUrl = 'https://github.com/Ali4760/qoption/releases/download/android-1.8.61.5487/Qoption.apk';

type LoginOptions = {
  registration: boolean;
  signedIn: boolean;
  remember: boolean;
  showQuickStart: boolean;
  notice: string;
  needsInvite: boolean;
};

export function userLogin({ registration, signedIn, remember, showQuickStart, notice, needsInvite }: LoginOptions) {
  const title = signedIn ? 'Account access' : registration ? 'Create an account' : 'Sign in';
  const status = notice ? '<p class="login-alert" role="alert">' + esc(notice) + '</p>' : '';
  const form = signedIn ? '<button class="button login-submit" type="button" data-action="signout">Sign out</button>' :
    '<form class="login-form" data-form="auth">' +
    '<label for="login-email">Email address<input id="login-email" name="email" type="email" autocomplete="email" inputmode="email" placeholder="name@example.com" required></label>' +
    '<label for="login-password">Password</label>' +
    '<div class="login-password"><input id="login-password" name="password" type="password" autocomplete="' +
    (registration ? 'new-password' : 'current-password') + '" minlength="6" placeholder="' +
    (registration ? 'At least 6 characters' : 'Enter your password') +
    '" required><button type="button" data-action="password-visibility" aria-controls="login-password" aria-label="Show password">Show</button></div>' +
    '<div class="login-options"><label class="check-row"><input type="checkbox" name="remember"' + (remember ? ' checked' : '') + '>Remember me</label>' +
    (!registration ? '<button class="login-link" type="button" data-action="reset">Forgot password?</button>' : '') + '</div>' +
    '<button class="button login-submit" type="submit" aria-live="polite">' + (registration ? 'Create account' : 'Sign in') + '</button>' + formStatus() + '</form>';

  const alternate = needsInvite ? '<p class="login-alternate"><a href="/register" class="login-link">Finish account setup</a></p>' :
    !signedIn ? '<p class="login-alternate">' + (registration ? 'Already have an account?' : 'New to Qoption?') +
    ' <a href="' + (registration ? '/login' : '/register') + '" class="login-link">' + (registration ? 'Sign in' : 'Create an account') + '</a></p>' : '';
  const quickStartLink = showQuickStart && !signedIn
    ? '<button class="button secondary login-quick-start" data-action="quick-start" type="button">Open trading workspace</button>' : '';

  const downloadLink = !isAndroidApp
    ? '<a class="button secondary login-download-app" href="' + androidDownloadUrl + '">Download app</a>'
    : '';

  return '<main class="login-page"><section class="login-card" aria-labelledby="login-title">' +
    '<div class="login-brand">' + brand + '</div><header class="login-heading"><h1 id="login-title">' + title + '</h1></header>' +
    status + form + alternate + quickStartLink + downloadLink + '<p id="auth-notice" class="form-status" role="status"></p>' +
    '</section></main>';
}
