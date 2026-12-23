import { useEffect, useState } from 'react';
import { EMPTY_MODEL_CATALOG, type ModelCatalog } from '../../../shared/modelCatalog';

/** Claude and Gemini models the CLIs offer (main reads them at startup and when an account is connected). */
export function useModelCatalog(): ModelCatalog {
  const [catalog, setCatalog] = useState<ModelCatalog>(EMPTY_MODEL_CATALOG);
  useEffect(() => {
    let alive = true;
    const read = () =>
      window.commandDeck
        .getModelCatalog()
        .then((c) => alive && c && setCatalog(c))
        .catch(() => {});
    void read();
    const unsub = window.commandDeck.onStreamEvent((ev) => {
      if (ev.type === 'provider-status') void read();
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, []);
  return catalog;
}
