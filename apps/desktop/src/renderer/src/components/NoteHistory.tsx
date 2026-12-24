import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ClockIcon from '~icons/ph/clock-counter-clockwise';
import CaretDownIcon from '~icons/ph/caret-down';
import CopyIcon from '~icons/ph/copy';
import TrashIcon from '~icons/ph/trash';
import { copyText } from '../utils/copy-text';
import { historyApi } from '../api/notes';

export default function NoteHistory({id}: {id: string}) {
  const {t, i18n} = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<Awaited<ReturnType<typeof historyApi.list>>>([]);
  const [key, setKey] = useState('');
  const [preview, setPreview] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setFailed(false);
    setConfirm(false);
    setLoading(true);
    setVersions([]);
    setKey('');
    setPreview(undefined);
    historyApi.list(id).then(items => {
      if (active) { setVersions(items); setKey(items[0]?.key ?? ''); }
    }).catch(() => { if (active) setFailed(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, open]);

  useEffect(() => {
    if (!open || !key) return;
    let active = true;
    setFailed(false);
    setConfirm(false);
    historyApi.preview(id, key).then(result => {
      if (active) setPreview(copyText(result.content, 'plain'));
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [id, key, open]);

  useEffect(() => {
    if (open && !loading) panel.current?.scrollIntoView({ block: 'nearest' });
  }, [open, loading, preview]);

  async function apply(clear: boolean) {
    if (clear && !confirm) { setConfirm(true); return; }
    setBusy(true);
    setFailed(false);
    try {
      if (clear) {
        await historyApi.clear(id);
        setVersions([]);
        setKey('');
        setPreview(undefined);
      } else {
        const note = await historyApi.copy(id, key);
        window.api.notifyNotesChanged();
        await window.api.createNote(note.id);
      }
    } catch { setFailed(true); }
    finally { setBusy(false); setConfirm(false); }
  }

  return (
    <div className="note-history" ref={panel}>
      <button className="note-history__toggle" aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)}>
        <ClockIcon />{t('v13.history')}
        {open && !!versions.length && <span>{versions.length}</span>}
        <CaretDownIcon />
      </button>
      {open && <div className="note-history__body">
        {failed && <p role="alert">{t('noteInfo.loadFailed')}</p>}
        {loading ? <p>{t('noteInfo.loading')}</p> : !versions.length
          ? !failed && <p>{t('v13.noHistory')}</p>
          : <>
            <select value={key} aria-label={t('v13.history')} disabled={busy}
              onChange={e => { setConfirm(false); setPreview(undefined); setKey(e.target.value); }}>
              {versions.map(v => <option key={v.key} value={v.key}>{new Date(v.at).toLocaleString(i18n.language)}</option>)}
            </select>
            <pre dir="auto">{preview ?? (failed ? '' : t('noteInfo.loading'))}</pre>
            <div className="note-history__actions">
              <button disabled={busy || preview === undefined} onClick={() => apply(false)}>
                <CopyIcon />{t('v13.asCopy')}
              </button>
              <button className={confirm ? 'is-confirm' : ''} disabled={busy} onClick={() => apply(true)}>
                <TrashIcon />{t(confirm ? 'v13.confirmClear' : 'v13.clearHistory')}
              </button>
            </div>
          </>}
        <p>{t('v13.historyHint')}</p>
      </div>}
    </div>
  );
}
