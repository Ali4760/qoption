import { connect } from './firebase';
import { clientPaths } from './workspace-routes';

const link = document.querySelector<HTMLAnchorElement>('#return-home')!;
const destination = connect('user').then(async ({ auth }) => {
  await auth.authStateReady();
  return auth.currentUser ? clientPaths.market : '/';
}).catch(() => '/');

async function waitForDestination(event: MouseEvent) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (link.getAttribute('aria-busy') === 'true') return;
  link.setAttribute('aria-busy', 'true');
  let timeout = 0;
  const fallback = new Promise<string>(resolve => { timeout = window.setTimeout(resolve, 5000, '/'); });
  const path = await Promise.race([destination, fallback]);
  window.clearTimeout(timeout);
  link.removeAttribute('aria-busy');
  location.assign(path);
}

link.addEventListener('click', waitForDestination);
void destination.then(path => {
  link.href = path;
  link.removeEventListener('click', waitForDestination);
});

window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
