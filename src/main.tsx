import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import ProjectManagerApp from './ProjectManagerApp';
import './index.css';
import { applyCachedThemeSync } from './utils/startupCache';

// Apply last theme CSS variables synchronously before first React paint to prevent theme flash
applyCachedThemeSync();

// Lets CSS pause decorative animations while the window is hidden (see .doc-hidden in index.css)
const syncDocHidden = () =>
  document.documentElement.classList.toggle('doc-hidden', document.visibilityState === 'hidden');
syncDocHidden();
document.addEventListener('visibilitychange', syncDocHidden);

const isProjectManagerWindow = (() => {
  try {
    return new URLSearchParams(window.location.search).get('mode') === 'pm';
  } catch {
    return false;
  }
})();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isProjectManagerWindow ? <ProjectManagerApp /> : <App />}
  </React.StrictMode>
);
