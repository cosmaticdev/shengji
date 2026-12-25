/**
 * Browser-local storage for user-uploaded model files. Uploaded models never
 * leave this browser: files are kept in IndexedDB and the server only ever
 * sees an opaque id string in a player's `ai` field.
 */

export type ModelKind = "browser" | "uploaded";

export interface StoredModelInfo {
  id: string;
  kind: ModelKind;
  name: string;
  size: number;
  params?: number;
  createdAt: number;
}

export interface StoredModel extends StoredModelInfo {
  bytes: ArrayBuffer;
}

const DB_NAME = "shengji-local-models";
const STORE_NAME = "models";
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise === null) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("failed to open model database"));
    });
  }
  return dbPromise;
}

function tx<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const request = run(transaction.objectStore(STORE_NAME));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("model database request failed"));
  });
}

function generateId(): string {
  const random = new Uint32Array(2);
  crypto.getRandomValues(random);
  return `local-${Date.now().toString(36)}-${random[0].toString(36)}${random[1].toString(36)}`;
}

/** Saves a model file locally and returns its id. `params` is the optional
 * parameter count shown in the model list. */
export async function saveModel(
  kind: ModelKind,
  name: string,
  bytes: ArrayBuffer,
  params?: number,
): Promise<string> {
  const db = await openDb();
  const id = generateId();
  const record: StoredModel = {
    id,
    kind,
    name,
    size: bytes.byteLength,
    params,
    createdAt: Date.now(),
    bytes,
  };
  await tx(db, "readwrite", (store) => store.put(record));
  return id;
}

/** Loads a locally stored model file, or null when this browser lacks it. */
export async function getModel(id: string): Promise<StoredModel | null> {
  const db = await openDb();
  const record = await tx(db, "readonly", (store) => store.get(id));
  return (record as StoredModel | undefined) ?? null;
}

/** Lists locally stored models, optionally filtered by kind. */
export async function listModels(kind?: ModelKind): Promise<StoredModelInfo[]> {
  const db = await openDb();
  const all = await tx(db, "readonly", (store) => store.getAll());
  return (all as StoredModel[])
    .filter((m) => kind === undefined || m.kind === kind)
    .map(({ id, kind: k, name, size, params, createdAt }) => ({
      id,
      kind: k,
      name,
      size,
      params,
      createdAt,
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Deletes a locally stored model. */
export async function deleteModel(id: string): Promise<void> {
  const db = await openDb();
  await tx(db, "readwrite", (store) => store.delete(id));
}
