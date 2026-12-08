import { leaveArticle } from '../lib/viewHistory';
import { t } from '../lib/i18n';
import { Icon } from './Icon';

/** Leave the reader: back to the list it was opened from. */
export function ReaderNav() {
  return (
    <div className="reader-nav">
      <button
        type="button"
        className="ghost-button reader-nav__exit"
        onClick={leaveArticle}
        aria-label={t('Back to article list')}
        title={t('Back to article list')}
        aria-keyshortcuts="Escape"
      >
        <Icon name="back" size={16} />
        <span>{t('Back')}</span>
      </button>
    </div>
  );
}

interface ReaderPagerProps {
  position: number;
  total: number;
  previous: string | null;
  next: string | null;
  onOpen: (id: string) => void;
}

/** Previous/next article, floating over the bottom right of the reader. */
export function ReaderPager({ position, total, previous, next, onOpen }: ReaderPagerProps) {
  return (
    <div className="reader-pager">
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
