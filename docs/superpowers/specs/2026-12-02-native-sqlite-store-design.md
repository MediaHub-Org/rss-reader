# Almacén nativo SQLite + FTS5 — diseño

Fecha: 2026-12-02. Estado: pendiente de aprobación del dueño.

## Por qué

El lector guarda hoy los artículos en IndexedDB (una entrada por feed) y el
estado de leído/favorito en `localStorage`, y los carga todos en memoria al
arrancar. Eso tiene tres límites medibles:

- `localStorage` ronda los 5 MB por origen; `saveReadIds` recorta a 20 000 ids
  (`src/lib/storage.ts:137`), así que un lector viejo empieza a perder estado.
- La búsqueda recorre objetos en JavaScript (`src/lib/search.ts`), no un índice.
- El HTML del feed lo limpia DOMPurify dentro del webview (`src/lib/sanitize.ts`);
  el parseo y el saneado ocurren en el renderer, no antes de que lo vea.

Turbo Reader (MIT, `Git-clones/turbo-reader`) resolvió los tres con SQLite +
FTS5 en Rust y `ammonia` antes de la inserción. Este diseño adopta esa
arquitectura **sin perder** lo que este lector sí tiene: PWA, Android, i18n,
Telegram/Reddit, reglas y backups completos.

## Objetivos

- Escritorio: artículos, leído y favorito en SQLite con WAL; búsqueda por FTS5.
- Migración única y verificable desde los datos actuales, sin perder suscripciones,
  estado ni artículos cacheados.
- La UI no cambia de comportamiento en esta fase: mismas vistas, mismos filtros,
  mismos ajustes de búsqueda.
- PWA y Android siguen funcionando con el backend actual (IndexedDB); un backend
  nativo para ellos queda fuera de este plan.
- Poder volver al backend anterior con un ajuste local si la migración falla.

## No objetivos

- Reescribir todas las vistas para paginación infinita en esta misma entrega.
- Sincronización entre dispositivos, cuentas o servidores.
- Cambiar el formato de backup, OPML o los snapshots diarios.
- Portar el motor de reglas o los adaptadores de Telegram/Reddit a Rust.

## Anti-objetivos (fallaría aunque funcione)

- Perder suscripciones, leídos, favoritos o reglas al migrar.
- Que la PWA o el APK dejen de arrancar porque el escritorio cambió de almacén.
- Duplicar artículos al refrescar o al restaurar un backup.
- Que un fallo de SQLite deje la app en blanco: siempre debe poder caer al
  backend web y avisar.

## Enfoques considerados

- **A. Forkear Turbo Reader.** Descartado: tira PWA, Android, i18n, reglas,
  Telegram/Reddit y los backups con artículos. Además mezcla el proyecto del
  dueño con código de terceros.
- **B. Sustituir el store por SQLite y reescribir la UI de una vez.** Descartado:
  toca `store.ts`, `selectArticles`, `useVisibleArticles`, listas y búsqueda a la
  vez, y deja la PWA sin ruta clara.
- **C. Fachada `ArticleRepo` con dos backends, migración por fases — elegido.**
  El store habla con una interfaz; el escritorio usa SQLite nativo y la web
  sigue con IndexedDB. La migración de datos corre una vez y se puede deshacer.
  La paginación y FTS5 llegan cuando la base ya es estable.

## Diseño

### 1. Fachada de almacenamiento (`src/lib/repo/`)

```ts
export interface ArticlePage {
  items: Article[];
  total: number;
}

export interface ListQuery {
  feedIds?: string[];              // undefined = todos los feeds
  filter?: 'all' | 'unread' | 'starred';
  query?: string;
  search?: { caseSensitive: boolean; fullText: boolean; regex: boolean };
  sort?: 'date-desc' | 'date-asc' | 'feed';
  offset?: number;
  limit?: number;
  hideDuplicates?: boolean;
}

export interface ArticleRepo {
  readonly backend: 'web' | 'native';
  init(): Promise<void>;
  list(query: ListQuery): Promise<ArticlePage>;
  ids(query: ListQuery): Promise<string[]>;
  counts(): Promise<Record<string, { total: number; unread: number }>>;
  upsert(feedId: string, articles: Article[], mode: 'merge' | 'replace'): Promise<void>;
  setRead(ids: string[], read: boolean): Promise<void>;
  setStarred(ids: string[], starred: boolean): Promise<void>;
  replaceReadIds(ids: Record<string, true>): Promise<void>;
  replaceStarredIds(ids: Record<string, true>): Promise<void>;
  removeFeed(feedId: string): Promise<void>;
  prune(feedId: string, keep: number): Promise<number>;
  exportAll(): Promise<Record<string, Article[]>>;
  importAll(data: Record<string, Article[]>): Promise<void>;
  clear(): Promise<void>;
  readIds(): Promise<Record<string, true>>;
  starredIds(): Promise<Record<string, true>>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  stats(): Promise<{ articleCount: number; unread: number; starred: number; bytes: number }>;
}
```

- `clear()` borra artículos cacheados y **conserva** leído/favorito, igual que
  el botón actual de Ajustes → Datos.
- `web.ts` envuelve `storage.ts` y `search.ts` sin cambiar su comportamiento;
  sirve de referencia y de red de seguridad.
- `native.ts` llama comandos de Tauri; solo se elige con `isDesktopApp()`.
- `index.ts` selecciona backend y respeta la clave local `rss-reader:store`
  (`web` fuerza el anterior; `native` lo fuerza en desarrollo) y
  `VITE_STORE_BACKEND` para las builds de prueba.
- Los ids actuales son `f<8 hex>-<8 hex>`; SQLite deriva `feed_id` del prefijo
  para guardar estado de artículos que ya no están cacheados.

En esta fase el store sigue hidratando la misma forma en memoria
(`Record<feedId, Article[]>` + `readIds`/`starredIds`) para no tocar la UI. La
paginación real es la tarea 6.

### 2. Esquema SQLite (`src-tauri/src/db.rs`)

Un fichero `rss-reader.sqlite3` en el directorio de datos de la app. Sin tabla
de feeds al principio: los metadatos de suscripción siguen en `localStorage`
(son pequeños) y la base solo guarda artículos y estado. Esto evita dos fuentes
de verdad durante la migración.

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA journal_size_limit = 8388608;

CREATE TABLE articles (
  rowid        INTEGER PRIMARY KEY,
  id           TEXT    NOT NULL UNIQUE,
  feed_id      TEXT    NOT NULL,
  title        TEXT    NOT NULL,
  link         TEXT,
  summary      TEXT    NOT NULL,
  content_html TEXT    NOT NULL,
  text         TEXT    NOT NULL,   -- plano, para búsqueda; ya sin HTML
  author       TEXT,
  published_at INTEGER NOT NULL,
  thumbnail    TEXT,
  youtube_id   TEXT,
  audio_url    TEXT,
  audio_type   TEXT,
  dupe_key     TEXT,
  fetched_at   INTEGER NOT NULL
);

-- Leído/favorito viven aparte: borrar la caché de artículos no puede borrar
-- el estado, y un id leído puede sobrevivir a que su artículo ya no esté.
CREATE TABLE article_state (
  id      TEXT PRIMARY KEY,
  feed_id TEXT NOT NULL,
  read    INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_articles_feed_date ON articles(feed_id, published_at DESC);
CREATE INDEX idx_articles_date      ON articles(published_at DESC);
CREATE INDEX idx_articles_dupe      ON articles(dupe_key);
CREATE INDEX idx_state_feed         ON article_state(feed_id, read);
CREATE INDEX idx_state_read         ON article_state(read);
CREATE INDEX idx_state_starred      ON article_state(starred);

CREATE VIRTUAL TABLE articles_fts USING fts5(
  title, summary, text, author,
  content='articles', content_rowid='rowid',
  tokenize='trigram case_sensitive 0 remove_diacritics 1'
);
-- triggers AFTER INSERT/UPDATE/DELETE mantienen articles_fts

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

`PRAGMA user_version` versiona el esquema. Cada migración se ejecuta en su
propio paso y es idempotente, como en `db.rs` de Turbo.

### 3. Comandos nativos (`src-tauri/src/store.rs`)

- `store_init`, `store_list`, `store_ids`, `store_counts`, `store_upsert`,
  `store_set_read`, `store_set_starred`, `store_remove_feed`, `store_prune`,
  `store_export_all`, `store_import_all`, `store_clear`, `store_read_ids`,
  `store_starred_ids`, `store_meta_get`, `store_meta_set`, `store_stats`.
- `Connection` vive en un `Mutex` gestionado por Tauri; las consultas corren en
  `spawn_blocking` para no bloquear el hilo principal.
- Todos los argumentos se serializan con `#[serde(rename_all = "camelCase")]` y
  las consultas usan parámetros, nunca interpolación de SQL.
- Límites de entrada: `limit` 1–500, `offset` ≥ 0, consulta ≤ 1000 caracteres,
  `import_all` por lotes de 100 artículos.

### 4. Búsqueda

La interfaz conserva las opciones actuales y el backend nativo las traduce:

| Opción actual | SQLite |
| --- | --- |
| Texto normal, sin regex | `articles_fts MATCH` con tokenizer `trigram` (subcadena real, como `includes`) |
| Consulta de 1–2 caracteres | `instr(...) > 0`, porque trigram necesita 3 |
| `fullText: false` | igual, limitado a `title`/`summary` |
| `caseSensitive: true` | `instr(...) > 0` sobre las columnas elegidas |
| `regex: true` | crate `regex` recorriendo las filas del ámbito |

`trigram` conserva la semántica de subcadena actual; `porter` la habría
cambiado a palabras completas. La consulta FTS se cita término a término para
que un `-`, `*` o `"` del usuario no sea sintaxis; si aun así falla, se cae a
`instr`. Las consultas regex o sensibles a mayúsculas recorren filas y por eso
se limitan al ámbito visible y a un máximo de 10 000 candidatas.

El orden sigue siendo fecha o feed, nunca relevancia: la UI no cambia. Las
pruebas fijan la misma semántica que `articleMatches` (`src/lib/search.ts`).

### 5. Parseo y saneado en Rust (`src-tauri/src/feed.rs`)

- `parse_feed(xml, feed_id, base_url)` con `feed-rs` y `ammonia`, sin red.
- Devuelve el mismo `Feed`/`Article` normalizado que `feedParser.ts`: guid,
  fecha limitada a ahora, imagen, audio, YouTube, `summary`, `text` y `dupe_key`.
- `ammonia` se configura con la misma lista de etiquetas y atributos que
  `sanitize.ts`, resuelve URLs relativas contra `base_url` y elimina scripts,
  iframes, formularios y manejadores `on*`.
- El render sigue llamando a `sanitizeHtml` (defensa en profundidad); para el
  escritorio será casi un no-op.
- La ruta web/Android mantiene `rss-parser` + DOMPurify.

### 6. Migración y vuelta atrás

1. En escritorio, `native.init()` abre/crea la base y consulta
   `meta.migrated_from_indexeddb`.
2. Si no está y `loadAllArticles()` tiene datos, lee todo, lo envía por lotes y
   escribe el marcador. IndexedDB **no se borra** durante dos versiones.
3. Si falla cualquier paso, se borra el marcador, se avisa con un toast y el
   arranque usa el backend web; la app sigue funcionando.
4. `rss-reader:store=web` fuerza el backend anterior sin tocar la base.
5. Al refrescar, solo se escriben los feeds marcados como sucios (`dirtyFeeds`),
   no todo el store cada 300 ms como hoy.

### 7. Retención, duplicados y contadores

- `Feed.keepLimit?: number` en `src/types.ts`, editable en `EditFeedDialog`;
  0/ausente = sin límite. Tras cada refresco se llama `repo.prune`.
- `dupe_key` = hash de título normalizado + enlace sin parámetros de seguimiento;
  `list` colapsa a una fila por clave (la más reciente) cuando el ajuste está
  activo. Nunca se borra por duplicado.
- Los contadores del sidebar salen de `GROUP BY feed_id` sobre `article_state`
  con el índice `(feed_id, read)`; no se recorren artículos en JS.

## Verificación

- Rust: tests de esquema, migraciones repetidas, FTS por subcadena, regex,
  `caseSensitive`, retención, duplicados, estado tras borrar caché, límites de
  entrada y 20 000 filas.
- TypeScript: paridad del adaptador web; contrato del adaptador nativo con
  `invoke` mockeado; migración (vacía, con datos, a medias) y vuelta atrás.
- E2E web: la suite existente debe seguir verde sin cambios de comportamiento.
- Manual en escritorio Windows: migrar una biblioteca real, reiniciar, comprobar
  leídos/favoritos/búsqueda; matar la app durante una escritura y reabrir (WAL).
- Rendimiento medido y anotado: arranque, búsqueda y memoria con 500 feeds y
  20 000 artículos; sin umbral duro en CI.

## Decisiones del implementador

- Nombres exactos de módulos y comandos.
- Si el backend nativo se habilita por defecto en la misma entrega o una
  versión después (recomendado: una versión después, con la clave local).
- Tokenizer FTS5 final (`trigram` propuesto, para conservar la búsqueda por
  subcadena) y si se indexa `content_html` además de `text`.
- Cuándo se añade SQLite a Android; queda fuera de esta entrega.
