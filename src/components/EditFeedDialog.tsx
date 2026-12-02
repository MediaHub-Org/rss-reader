import { useEffect, useMemo, useState } from 'react';
import type { Feed } from '../types';
import { store } from '../store/store';
import { Dialog } from './Dialog';
import { t } from '../lib/i18n';

interface EditFeedDialogProps {
  open: boolean;
  feed: Feed | null;
  folders: string[];
  onClose: () => void;
}

/** Edit a feed's name, group and source URL from one place. */
export function EditFeedDialog({ open, feed, folders, onClose }: EditFeedDialogProps) {
  const [name, setName] = useState(feed?.title ?? '');
  const [url, setUrl] = useState(feed?.url ?? '');
  const [folder, setFolder] = useState(feed?.folder ?? '');
  const [keepLimit, setKeepLimit] = useState(feed?.keepLimit?.toString() ?? '0');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !feed) return;
    setName(feed.title);
    setUrl(feed.url);
    setFolder(feed.folder ?? '');
    setKeepLimit(feed.keepLimit?.toString() ?? '0');
    setError(null);
    setBusy(false);
  }, [open, feed]);

  const submit = async () => {
    if (!feed || busy) return;
    setBusy(true);
    setError(null);
    const result = await store.updateFeed(feed.id, {
      title: name,
      url,
      folder,
      keepLimit: Number.isFinite(Number(keepLimit))
        ? Math.max(0, Math.floor(Number(keepLimit)))
        : 0,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.message ?? t('Could not update that feed.'));
      return;
    }
    onClose();
  };

  const urlChanged = Boolean(feed && url.trim() && url.trim() !== feed.url);
  const groups = useMemo(() => {
    const names = new Set(folders);
    if (feed?.folder?.trim()) names.add(feed.folder.trim());
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [folders, feed]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('Edit feed')}
      footer={
        <>
          <button type="button" className="button button--ghost" onClick={onClose} disabled={busy}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="button button--primary"
            onClick={() => void submit()}
            disabled={busy || !name.trim() || !url.trim()}
          >
            {busy ? t('Saving…') : t('Save changes')}
          </button>
        </>
      }
    >
      <form
        className="edit-feed-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="field">
          <span className="field__label">{t('Feed name')}</span>
          <input
            className="input"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setError(null);
            }}
            autoFocus
            spellCheck={false}
          />
        </label>

        <label className="field">
          <span className="field__label">{t('Group')}</span>
          <select
            className="input"
            value={folder}
            onChange={(event) => setFolder(event.target.value)}
          >
            <option value="">{t('Ungrouped')}</option>
            {groups.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span className="field__label">{t('Keep articles')}</span>
          <input
            className="input"
            type="number"
            min={0}
            step={1}
            value={keepLimit}
            onChange={(event) => {
              setKeepLimit(event.target.value);
              setError(null);
            }}
          />
          <span className="field__hint">
            {t('0 keeps every article. Starred articles are never removed.')}
          </span>
        </label>

        <label className="field">
          <span className="field__label">{t('Feed link')}</span>
          <input
            className="input"
            type="url"
            inputMode="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setError(null);
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </label>

        {urlChanged && (
          <p className="field__hint">
            {t('Changing the feed link clears this source’s cached articles and read state, then reloads it from the new URL.')}
          </p>
        )}

        {error && (
          <p className="field__error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
