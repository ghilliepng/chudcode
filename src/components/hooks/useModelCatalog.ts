import { useEffect, useState } from 'react';
import { EMPTY_MODEL_CATALOG, type ModelCatalog } from '../../../shared/modelCatalog';

/** Claude and Gemini models the CLIs offered when the app started (main reads them once at startup). */
export function useModelCatalog(): ModelCatalog {
  const [catalog, setCatalog] = useState<ModelCatalog>(EMPTY_MODEL_CATALOG);
  useEffect(() => {
    let alive = true;
    window.commandDeck
      .getModelCatalog()
      .then((c) => alive && c && setCatalog(c))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return catalog;
}
