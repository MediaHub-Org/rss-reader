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

interface ReaderArrowsProps {
  previous: string | null;
  next: string | null;
  onOpen: (id: string) => void;
}

/**
 * Previous/next article, one button on each side of the reader, held at mid
 * height while the article scrolls. Place it as a direct child of the scroller.
 */
export function ReaderArrows({ previous, next, onOpen }: ReaderArrowsProps) {
  return (
    <div className="reader-arrows">
      <button
        type="button"
        className="reader-nav__step reader-nav__step--prev"
        onClick={() => previous && onOpen(previous)}
        disabled={!previous}
        aria-label={t('Previous article')}
        aria-keyshortcuts="ArrowLeft"
        title={t('Previous article')}
      >
        <Icon name="back" size={20} />
      </button>
      <button
        type="button"
        className="reader-nav__step reader-nav__step--next"
        onClick={() => next && onOpen(next)}
        disabled={!next}
        aria-label={t('Next article')}
        aria-keyshortcuts="ArrowRight"
        title={t('Next article')}
      >
        <Icon name="chevronRight" size={20} />
      </button>
    </div>
  );
}
