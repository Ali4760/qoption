import { watchAndroidRelease } from './android';

watchAndroidRelease();

const screen = document.querySelector<HTMLElement>('#startup')!;
const shineCycleMs = 850;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function afterFirstPaint() {
  return new Promise<number>(resolve => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(resolve));
  });
}

let firstPaint = afterFirstPaint();
let revision = 0;

export function showStartup(content: HTMLElement) {
  revision++;
  if (screen.hidden) {
    screen.hidden = false;
    firstPaint = afterFirstPaint();
  }
  content.inert = true;
}

export async function finishStartup(content?: HTMLElement) {
  const release = ++revision;
  const paintedAt = await firstPaint;
  const minimumVisibleMs = reducedMotion.matches ? 480 : shineCycleMs;
  const remaining = minimumVisibleMs - (performance.now() - paintedAt);
  if (remaining > 0) await new Promise<void>(resolve => window.setTimeout(resolve, remaining));
  if (release !== revision) return;
  screen.hidden = true;
  if (content) content.inert = false;
}
