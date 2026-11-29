import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { defineConfig, type PreviewServer, type ViteDevServer } from 'vite';
import firebaseConfig from './firebase.json';

const root = resolve(import.meta.dirname, 'apps/web');
const htmlEntries = ['index.html', 'login.html', 'faq.html', 'register.html', 'advin.html', '404.html'];
const release = randomUUID();
const apkUrl = 'https://github.com/Ali4760/qoption/releases/latest/download/Qoption.apk';

function readAndroidReleaseMeta() {
  try {
    const gradle = readFileSync(resolve(import.meta.dirname, 'apps/android/app/build.gradle'), 'utf8');
    const codeMatch = gradle.match(/\bversionCode\s+(\d+)/);
    const nameMatch = gradle.match(/\bversionName\s+['"]([^'"]+)['"]/);
    if (codeMatch && nameMatch) {
      return { versionCode: Number(codeMatch[1]), versionName: nameMatch[1], apkUrl };
    }
  } catch { /* Fall back cleanly if Gradle metadata is absent. */ }
  return null;
}

const androidRelease = readAndroidReleaseMeta();
const workspaceRewrites = firebaseConfig.hosting.rewrites.flatMap(({ regex, destination }) =>
  regex && (destination === '/login.html' || destination === '/advin.html')
    ? [{ pattern: new RegExp(regex), destination }]
    : [],
);

function serveWorkspaceRoutes(server: ViteDevServer | PreviewServer) {
  server.middlewares.use((req, _res, next) => {
    if (req.url && (req.method === 'GET' || req.method === 'HEAD')) {
      const { pathname, search } = new URL(req.url, 'http://localhost');
      const route = workspaceRewrites.find(({ pattern }) => pattern.test(pathname));
      if (route) req.url = route.destination + search;
    }
    next();
  });
  return () => {
    server.middlewares.use(async (req, res, next) => {
      if (!req.url || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
      const accept = req.headers.accept;
      if (accept && !accept.includes('text/html') && !accept.includes('*/*')) return next();
      const { pathname } = new URL(req.url, 'http://localhost');
      if (htmlEntries.includes(pathname.slice(1))) return next();

      try {
        const dev = 'transformIndexHtml' in server;
        const directory = dev ? root : resolve(root, server.config.build.outDir);
        const page = await readFile(resolve(directory, '404.html'), 'utf8');
        const html = dev ? await server.transformIndexHtml('/404.html', page, req.url) : page;
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : html);
      } catch (error) { next(error); }
    });
  };
}

export default defineConfig({
  root,
  appType: 'mpa',
  envDir: import.meta.dirname,
  plugins: [{
    name: 'workspace-routes',
    configureServer: serveWorkspaceRoutes,
    configurePreviewServer: serveWorkspaceRoutes,
  }, {
    name: 'qoption-release',
    apply: 'build',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'qoption-release', content: release }, injectTo: 'head' }],
    generateBundle() {
      const manifest = androidRelease ? { release, android: androidRelease } : { release };
      this.emitFile({ type: 'asset', fileName: 'qoption-release.json', source: JSON.stringify(manifest) });
    },
  }],
  build: {
    outDir: resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    rollupOptions: { input: htmlEntries.map(file => resolve(root, file)) },
  },
});
