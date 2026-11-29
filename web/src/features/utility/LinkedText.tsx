/** A sentence with one link inside: the text carries `{link}`, the word order stays the translator's (`t(key, { link: LINK_MARK })`). */
import { LINK_MARK } from './linkMark';

export function LinkedText({ text, label, onClick }: { text: string; label: string; onClick: () => void }) {
  const [before, after = ''] = text.split(LINK_MARK);
  return (
    <>
      {before}
      <button type="button" className="linklike" onClick={onClick}>
        {label}
      </button>
      {after}
    </>
  );
}
