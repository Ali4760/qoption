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
  let registeredVersionCode = 0;
  let saving = Promise.resolve();

  function clear() {
    uid = installation = currentToken = registeredToken = '';
    registeredVersionCode = 0;
    send('signOut');
  }

  function pushRegistration() {
    if (!uid || !installation || !currentToken) return;
    const versionCode = installedAndroidInfo?.versionCode ?? 0;
    if (currentToken === registeredToken && (versionCode <= 0 || versionCode === registeredVersionCode)) return;
    const account = uid;
    const device = installation;
    const token = currentToken;
    saving = saving.then(async () => {
      if (uid !== account || api.auth.currentUser?.uid !== account || token !== currentToken) return;
      const latestCode = installedAndroidInfo?.versionCode ?? versionCode;
      if (token === registeredToken && (latestCode <= 0 || latestCode === registeredVersionCode)) return;
      await api.call('androidPush.register', latestCode > 0
        ? { installation: device, token, versionCode: latestCode }
        : { installation: device, token });
      if (uid === account) {
        registeredToken = token;
        if (latestCode > 0) registeredVersionCode = latestCode;
      }
    }).catch(() => { /* Try again when the app returns to the foreground. */ });
  }

  bridge.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data) as { type: string; uid?: string; installation?: string; token?: string; versionCode?: number };
    if (message.type === 'appInfo' && typeof message.versionCode === 'number') {
      pushRegistration();
      return;
    }
    if (message.type !== 'registration' || !uid || message.uid !== uid) return;
    installation = message.installation || '';
    if (!message.token) return;
    currentToken = message.token;
    pushRegistration();
  });

  return {
    setUser(account: string | undefined) {
      if (!account) { clear(); return; }
      if (uid !== account) {
        installation = currentToken = registeredToken = '';
        registeredVersionCode = 0;
      }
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

type AndroidReleaseMeta = { versionCode: number; versionName: string; apkUrl: string };
type AndroidUpdateStatus = 'idle' | 'downloading' | 'permission' | 'installing' | 'error';

export type AndroidAppUpdateState = {
  available: boolean;
  installedVersionCode: number;
  installedVersionName: string;
  latestVersionCode: number;
  latestVersionName: string;
  status: AndroidUpdateStatus;
  progress: number;
  message: string;
  checked: boolean;
  checking: boolean;
};

let installedAndroidInfo: { versionCode: number; versionName: string } | null = null;
let latestAndroidRelease: AndroidReleaseMeta | null = null;
let androidUpdateStatus: AndroidUpdateStatus = 'idle';
let androidUpdateProgress = 0;
let androidUpdateMessage = '';
let androidReleaseChecked = false;
let androidReleaseChecking = false;
let triggerReleaseCheck: (() => Promise<AndroidAppUpdateState>) | null = null;

function notifyAndroidUpdateState() {
  window.dispatchEvent(new Event('qoption-android-update-state'));
}

export function getAndroidAppUpdateState(): AndroidAppUpdateState {
  const installedCode = installedAndroidInfo?.versionCode ?? 0;
  const latestCode = latestAndroidRelease?.versionCode ?? 0;
  return {
    available: Boolean(bridge && installedCode > 0 && latestCode > installedCode && latestAndroidRelease?.apkUrl),
    installedVersionCode: installedCode,
    installedVersionName: installedAndroidInfo?.versionName || '',
    latestVersionCode: latestCode,
    latestVersionName: latestAndroidRelease?.versionName || '',
    status: androidUpdateStatus,
    progress: androidUpdateProgress,
    message: androidUpdateMessage,
    checked: androidReleaseChecked,
    checking: androidReleaseChecking,
  };
}

export function startAndroidAppUpdate() {
  if (!bridge || !latestAndroidRelease?.apkUrl) return false;
  if (androidUpdateStatus === 'downloading') return true;
  androidUpdateStatus = 'downloading';
  androidUpdateProgress = 0;
  androidUpdateMessage = 'Starting download…';
  notifyAndroidUpdateState();
  return send('downloadAppUpdate', { url: latestAndroidRelease.apkUrl });
}

export async function checkAndroidAppUpdateNow(): Promise<AndroidAppUpdateState> {
  if (!bridge) return getAndroidAppUpdateState();
  send('getAppInfo');
  if (triggerReleaseCheck) return triggerReleaseCheck();
  return getAndroidAppUpdateState();
}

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

  async function check(force = false): Promise<AndroidAppUpdateState> {
    if (document.hidden || !navigator.onLine) return getAndroidAppUpdateState();
    if (newRelease) { reloadWhenSafe(); return getAndroidAppUpdateState(); }
    if (checking || (!force && Date.now() - lastChecked < 5000)) return getAndroidAppUpdateState();
    checking = true;
    lastChecked = Date.now();
    if (force) {
      androidReleaseChecking = true;
      notifyAndroidUpdateState();
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch('/qoption-release.json', { cache: 'no-store', signal: controller.signal });
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return getAndroidAppUpdateState();
      const manifest = await response.json() as { release?: string; android?: Partial<AndroidReleaseMeta> };
      const android = manifest.android;
      if (android && typeof android.versionCode === 'number' && typeof android.versionName === 'string' && typeof android.apkUrl === 'string') {
        latestAndroidRelease = { versionCode: android.versionCode, versionName: android.versionName, apkUrl: android.apkUrl };
      }
      androidReleaseChecked = true;
      const latest = manifest.release;
      if (latest && latest !== release) {
        newRelease = latest;
        reloadWhenSafe();
      }
    } catch { /* The next foreground check retries after a connection failure. */ }
    finally {
      window.clearTimeout(timeout);
      checking = false;
      androidReleaseChecking = false;
      notifyAndroidUpdateState();
    }
    return getAndroidAppUpdateState();
  }

  triggerReleaseCheck = () => check(true);

  bridge.addEventListener('message', ({ data }) => {
    try {
      const message = JSON.parse(data) as {
        type?: string;
        versionCode?: number;
        versionName?: string;
        status?: AndroidUpdateStatus;
        progress?: number;
        message?: string;
      };
      if (message.type === 'appInfo' && typeof message.versionCode === 'number') {
        installedAndroidInfo = { versionCode: message.versionCode, versionName: String(message.versionName || '') };
        notifyAndroidUpdateState();
      } else if (message.type === 'appUpdate' && message.status) {
        androidUpdateStatus = message.status;
        androidUpdateProgress = Number(message.progress || 0);
        androidUpdateMessage = String(message.message || '');
        notifyAndroidUpdateState();
      }
    } catch { /* Ignore non-JSON or unrelated bridge frames. */ }
  });
  send('getAppInfo');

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
  window.addEventListener('qoption-android-resume', () => { send('getAppInfo'); void check(); });
  window.setInterval(() => { void check(); }, 60000);
  const url = new URL(location.href);
  if (url.searchParams.get('qoptionRelease') === release) {
    url.searchParams.delete('qoptionRelease');
    history.replaceState(history.state, '', url);
  }
  void check();
}
