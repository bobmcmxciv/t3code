import fs from "node:fs";
import path from "node:path";
import * as webPush from "web-push";
import type { CompanionConfig } from "./config";
import type { CompanionStore } from "./store";

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

export class CompanionPushService {
  private readonly keys: VapidKeyPair;

  constructor(config: CompanionConfig) {
    this.keys = this.loadOrCreateKeys(config.dataDir);
    const subject =
      config.vapidSubject ||
      (config.publicUrl.startsWith("https://") ? config.publicUrl : "mailto:admin@example.com");
    webPush.setVapidDetails(subject, this.keys.publicKey, this.keys.privateKey);
  }

  private loadOrCreateKeys(dataDir: string): VapidKeyPair {
    fs.mkdirSync(dataDir, { recursive: true });
    const p = path.join(dataDir, "vapid-keys.json");
    if (fs.existsSync(p)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
        if (parsed?.publicKey && parsed?.privateKey) return parsed;
      } catch {}
    }
    const generated = webPush.generateVAPIDKeys();
    fs.writeFileSync(p, JSON.stringify(generated, null, 2), { mode: 0o600 });
    return generated;
  }

  getPublicKey(): string {
    return this.keys.publicKey;
  }

  async sendToAll(
    store: CompanionStore,
    payload: { title: string; body: string; tag?: string; url?: string },
    username?: string
  ): Promise<{ sent: number; failed: number }> {
    const subs = store.listPushSubscriptions(username);
    if (subs.length === 0) return { sent: 0, failed: 0 };
    const body = JSON.stringify({
      title: payload.title,
      body: payload.body,
      tag: payload.tag || "t3-companion",
      data: { url: payload.url || "/_portal/" },
    });
    let sent = 0;
    let failed = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          await webPush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            body
          );
          sent++;
        } catch (err: any) {
          failed++;
          const code = Number(err?.statusCode || 0);
          if (code === 404 || code === 410) {
            store.removePushSubscription(s.endpoint);
          }
        }
      })
    );
    return { sent, failed };
  }
}

export function renderServiceWorkerJs(): string {
  return `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = { title: 'T3 Companion', body: '有新的任务状态更新', tag: 't3-companion', data: { url: '/_portal/' } };
  try {
    if (event.data) data = Object.assign(data, event.data.json());
  } catch {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'T3 Companion', {
      body: data.body || '',
      tag: data.tag || 't3-companion',
      icon: '/apple-touch-icon.png',
      badge: '/apple-touch-icon.png',
      data: data.data || { url: '/_portal/' },
      renotify: true,
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/_portal/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(targetUrl).catch(() => {});
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
`;
}
