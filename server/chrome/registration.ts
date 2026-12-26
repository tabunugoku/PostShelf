// 拡張ページ専用の IndexedDB。chrome.storage.local はコンテンツスクリプトからも読める。
const store = 'registration';
type RecordData = { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };

/** 鍵、暗号文、初期化ベクトルを同じトランザクションで更新する。 */
async function record(change?: RecordData | null): Promise<RecordData | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('postshelf-server-registration', 1);
    open.onupgradeneeded = () => open.result.createObjectStore(store);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(store, change === undefined ? 'readonly' : 'readwrite');
        const table = tx.objectStore(store);
        const request = change === undefined ? table.get('device') : undefined;
        if (change === null) table.delete('device');
        else if (change) table.put(change, 'device');
        tx.oncomplete = () => resolve(request?.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

/** 登録先とトークンをひとまとめにし、取り出せない鍵で登録ごとに暗号化する。 */
export async function saveRegistration(value: object) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  await record({ key, iv, ciphertext });
}

/** 破損した登録から接続先や資格情報を部分的に取り出さない。 */
export async function readRegistration() {
  const saved = await record();
  if (saved === undefined) return;
  try {
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv }, saved.key, saved.ciphertext);
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    // 未登録と区別し、端末ロックの下で破損したレコードを取り除く。
    return null;
  }
}

/** 接続解除時に鍵と暗号文の両方を破棄する。 */
export async function clearRegistration() {
  await record(null);
}
