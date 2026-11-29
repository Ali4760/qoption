import type { connect } from './firebase';

type AndroidBridge = {
  postMessage(message: string): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<string>) => void): void;
};

const bridge = (window as Window & { QoptionAndroid?: AndroidBridge }).QoptionAndroid;
export const isAndroidApp = Boolean(bridge);

function send(command: string, fields: Record<string, unknown> = {}) {
  if (!bridge) return false;
  bridge.postMessage(JSON.stringify({ command, ...fields }));
  return true;
}

export function exportAndroidCsv(filename: string, csv: string) {
  return send('csv', { filename, csv });
}

export function openAndroidNotificationSettings() {
  send('notificationSettings');
}

export function connectAndroidPush(api: Awaited<ReturnType<typeof connect>>) {
  if (!bridge) return undefined;
  let uid = '';
  let installation = '';
  let currentToken = '';
  let registeredToken = '';
  let saving = Promise.resolve();

  function clear() {
    uid = installation = currentToken = registeredToken = '';
    send('signOut');
  }

  bridge.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data) as { type: string; uid: string; installation: string; token?: string };
    if (message.type !== 'registration' || !uid || message.uid !== uid) return;
    installation = message.installation;
    if (!message.token) return;
    currentToken = message.token;
    const account = uid;
    const device = installation;
    const token = currentToken;
    saving = saving.then(async () => {
      if (uid !== account || api.auth.currentUser?.uid !== account || token !== currentToken || token === registeredToken) return;
      await api.call('androidPush.register', { installation: device, token });
      if (uid === account) registeredToken = token;
    }).catch(() => { /* Try again when the app returns to the foreground. */ });
  });

  return {
    setUser(account: string | undefined) {
      if (!account) { clear(); return; }
      if (uid !== account) installation = currentToken = registeredToken = '';
      uid = account;
      send('signIn', { uid });
    },
    syncNotifications(ids: string[], complete: boolean) {
      if (!uid) return;
      send('syncNotifications', { ids, complete });
    },
    async signOut() {
      const account = uid;
      const device = installation;
      clear();
      if (!account || !device) return;
      let timer = 0;
      try {
        await Promise.race([
          saving.then(() => api.auth.currentUser?.uid === account
            ? api.call('androidPush.unregister', { installation: device }) : undefined),
          new Promise(resolve => { timer = window.setTimeout(resolve, 1800); }),
        ]);
      } catch { /* Native delivery stops immediately, even if the device is offline. */ }
      finally { window.clearTimeout(timer); }
    },
  };
}

type DraftField = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
const editedFields = new Set<DraftField>();
let canReload = () => true;

export function checkAndroidReleaseWhen(isSafe: () => boolean) {
  canReload = isSafe;
}

export function clearAndroidDraft(form: HTMLFormElement) {
  for (const field of editedFields) if (field.form === form) editedFields.delete(field);
}

function hasDraft() {
  for (const field of editedFields) {
    if (!field.isConnected) editedFields.delete(field);
    else if (field.getClientRects().length > 0) return true;
  }
  return false;
}

export function watchAndroidRelease() {
  const release = document.querySelector<HTMLMetaElement>('meta[name="qoption-release"]')?.content;
  if (!bridge || !release) return;
  let checking = false;
  let newRelease = '';
  let reloadTimer = 0;
  let lastChecked = 0;
  const loadedAt = Date.now();

  function reloadWhenSafe() {
    window.clearTimeout(reloadTimer);
    if (document.hidden) return;
    if (navigator.onLine && !hasDraft() && !document.querySelector('form[data-busy], dialog[open]') && canReload()) {
      const url = new URL(location.href);
      if (url.searchParams.get('qoptionRelease') === newRelease) {
        const delay = 60000 - (Date.now() - loadedAt);
        if (delay > 0) reloadTimer = window.setTimeout(reloadWhenSafe, delay);
        else location.reload();
        return;
      }
      url.searchParams.set('qoptionRelease', newRelease);
      location.replace(url);
      return;
    }
    reloadTimer = window.setTimeout(reloadWhenSafe, 2000);
  }

  async function check() {
    if (document.hidden || !navigator.onLine || checking) return;
    if (newRelease) { reloadWhenSafe(); return; }
    if (Date.now() - lastChecked < 5000) return;
    checking = true;
    lastChecked = Date.now();
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch('/qoption-release.json', { cache: 'no-store', signal: controller.signal });
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return;
      const latest = (await response.json() as { release?: string }).release;
      if (latest && latest !== release) {
        newRelease = latest;
        reloadWhenSafe();
      }
    } catch { /* The next foreground check retries after a connection failure. */ }
    finally { window.clearTimeout(timeout); checking = false; }
  }

  document.addEventListener('input', event => {
    const field = event.target;
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)) return;
    const form = field.form;
    if (!form || form.dataset.form === 'search') return;
    let dirty: boolean;
    if (field instanceof HTMLSelectElement) {
      const initial = Array.from(field.options).findIndex(option => option.defaultSelected);
      dirty = field.selectedIndex !== Math.max(0, initial);
    } else if (field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')) {
      dirty = field.checked !== field.defaultChecked;
    } else {
      dirty = field.value !== field.defaultValue;
    }
    if (dirty) editedFields.add(field);
    else editedFields.delete(field);
  });
  document.addEventListener('reset', event => {
    if (event.target instanceof HTMLFormElement) clearAndroidDraft(event.target);
  });
  document.addEventListener('visibilitychange', () => { void check(); });
  window.addEventListener('pageshow', () => { void check(); });
  window.addEventListener('online', () => { void check(); });
  window.addEventListener('qoption-android-resume', () => { void check(); });
  window.setInterval(() => { void check(); }, 60000);
  const url = new URL(location.href);
  if (url.searchParams.get('qoptionRelease') === release) {
    url.searchParams.delete('qoptionRelease');
    history.replaceState(history.state, '', url);
  }
  void check();
}
