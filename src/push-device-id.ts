// #5966 每个 App 安装实例的稳定 device_id（UUID），存 documentDirectory，供 PUT/DELETE /api/push/devices 使用。
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';

const FILE = () => `${FileSystem.documentDirectory}push_device_id_v1.txt`;

let cached: string | null = null;
let inflight: Promise<string> | null = null;

function generateUuid(): string {
  try {
    if (typeof Crypto.randomUUID === 'function') return Crypto.randomUUID();
  } catch { /* fallback below */ }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function getPushDeviceId(): Promise<string> {
  if (cached) return Promise.resolve(cached);
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      if (FileSystem.documentDirectory) {
        const info = await FileSystem.getInfoAsync(FILE());
        if (info.exists) {
          const raw = (await FileSystem.readAsStringAsync(FILE())).trim();
          if (raw) {
            cached = raw;
            return raw;
          }
        }
      }
    } catch { /* fallback to generating a new id */ }
    const next = generateUuid();
    cached = next;
    try {
      if (FileSystem.documentDirectory) {
        await FileSystem.writeAsStringAsync(FILE(), next);
      }
    } catch { /* session only */ }
    return next;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

export function __resetPushDeviceIdForTest(): void {
  cached = null;
  inflight = null;
}
