import { useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { ShieldCheck, X } from 'lucide-react';

import ControleFiscalApp from './ControleFiscalApp';
import './controle-fiscal.css';

// CONTROLE FISCAL integre a EUREX : onglet vertical sur le bord droit qui
// ouvre un panneau lateral. Le module a son propre routeur memoire et sa propre
// session (cf_session); il est monte dans un root React separe pour ne pas
// imbriquer deux <Router> (interdit par react-router v7).
// Le root est cree au 1er ouvert puis garde en vie (panneau masque) : on evite
// ainsi de demonter un root pendant un rendu React.
export default function ControleFiscalDrawer({
  open,
  onOpen,
  onClose,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const [everOpened, setEverOpened] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<Root | null>(null);

  useEffect(() => {
    if (!open) return;
    if (!everOpened) {
      setEverOpened(true);
      return;
    }
    const host = hostRef.current;
    if (!host || rootRef.current) return;

    const root = createRoot(host);
    rootRef.current = root;
    root.render(
      <MemoryRouter initialEntries={['/']}>
        <ControleFiscalApp />
      </MemoryRouter>
    );
  }, [open, everOpened]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  return (
    <>
      {!open && (
        <button
          type="button"
          className="cf-side-tab"
          onClick={onOpen}
          aria-label="Ouvrir Contrôle fiscal"
          title="Contrôle fiscal"
        >
          <ShieldCheck size={15} />
          <span>CONTRÔLE FISCAL</span>
        </button>
      )}

      {everOpened && (
        <div
          className="cf-drawer-overlay"
          style={{ display: open ? undefined : 'none' }}
          role="dialog"
          aria-modal="true"
          aria-hidden={!open}
          aria-label="Contrôle fiscal"
          onClick={onClose}
        >
          <aside className="cf-drawer" onClick={e => e.stopPropagation()}>
            <div className="cf-drawer-head">
              <span className="cf-drawer-title">
                <ShieldCheck size={16} />
                CONTRÔLE FISCAL
              </span>
              <button
                type="button"
                className="cf-drawer-close"
                onClick={onClose}
                aria-label="Fermer le contrôle fiscal"
              >
                <X size={18} />
              </button>
            </div>
            <div ref={hostRef} className="cf-scope cf-drawer-body" />
          </aside>
        </div>
      )}
    </>
  );
}
