import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import { applyCachedThemeSync } from './utils/startupCache';
import { installFocusProbe } from './utils/focusProbe';
import { isWindowHidden, subscribeWindowVisibility } from './utils/windowVisibility';

// Apply last theme CSS variables synchronously before first React paint to prevent theme flash
applyCachedThemeSync();

// Lets CSS pause decorative animations while the window is hidden or minimized (see .doc-hidden in index.css)
const syncDocHidden = (hidden = isWindowHidden()) =>
  document.documentElement.classList.toggle('doc-hidden', hidden);
syncDocHidden();
subscribeWindowVisibility(syncDocHidden);
installFocusProbe();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
