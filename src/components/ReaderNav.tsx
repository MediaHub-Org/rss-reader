import { leaveArticle } from '../lib/viewHistory';
import { t } from '../lib/i18n';
import { Icon } from './Icon';

interface ReaderNavProps {
  /** `back` in the full-screen reader, `close` in the side panel. */
  exit: 'back' | 'close';
  position: number;
  total: number;
  previous: string | null;
  next: string | null;
  onOpen: (id: string) => void;
}

/** Leading controls of the reader bar: leave, position and previous/next. */
export function ReaderNav({ exit, position, total, previous, next, onOpen }: ReaderNavProps) {
  return (
    <div className="reader-nav">
      <button
        type="button"
        className={`ghost-button reader-nav__exit reader-nav__exit--${exit}`}
        onClick={leaveArticle}
        aria-label={t(exit === 'back' ? 'Back to article list' : 'Close article')}
        title={t(exit === 'back' ? 'Back to article list' : 'Close article')}
        aria-keyshortcuts="Escape"
      >
        <Icon name={exit === 'back' ? 'back' : 'close'} size={16} />
        {exit === 'back' && <span>{t('Back')}</span>}
      </button>
      <button
        type="button"
        className="icon-button reader-nav__step reader-nav__step--prev"
        onClick={() => previous && onOpen(previous)}
        disabled={!previous}
        aria-label={t('Previous article')}
        aria-keyshortcuts="ArrowLeft"
        title={t('Previous article')}
      >
        <Icon name="back" size={16} />
      </button>
      {position > 0 && (
        <span className="reader-nav__position" aria-hidden="true">
          {position} / {total}
        </span>
      )}
      <button
        type="button"
        className="icon-button reader-nav__step reader-nav__step--next"
        onClick={() => next && onOpen(next)}
        disabled={!next}
        aria-label={t('Next article')}
        aria-keyshortcuts="ArrowRight"
        title={t('Next article')}
      >
        <Icon name="chevronRight" size={16} />
      </button>
    </div>
  );
}
