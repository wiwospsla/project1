import { setTimeout as delay } from 'node:timers/promises';

export async function findPage(port, proc, timeout = 60000) {
  const end = performance.now() + timeout;
  let reason = 'no page';
  while (performance.now() < end) {
    if (proc.exitCode !== null || proc.signalCode) throw new Error('Edge exited before CDP was ready');
    const remaining = Math.max(1, Math.ceil(end - performance.now()));
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(Math.min(4000, remaining)) });
      const page = (await response.json()).find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (e) { reason = e.cause?.code || e.name; }
    await delay(Math.min(150, Math.max(0, end - performance.now())));
  }
  throw new Error(`CDP startup timeout after ${timeout}ms (${reason})`);
}

export function waitSocket(ws, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('CDP connection timeout')); ws.close(); }, timeout);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP connection failed')); };
  });
}

export function sendCdp(ws, pending, id, method, params, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const finish = fn => value => { clearTimeout(timer); pending.delete(id); fn(value); };
    const timer = setTimeout(() => finish(reject)(new Error(`CDP command timeout: ${method}`)), timeout);
    const callback = { resolve: finish(resolve), reject: finish(reject) };
    pending.set(id, callback);
    try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { callback.reject(e); }
  });
}
