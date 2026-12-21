import React from 'react';
import ReactDOM from 'react-dom/client';
import { MobileApp } from './MobileApp';
import { ErrorBoundary } from '../../src/components/ErrorBoundary';
import './styles.css';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary label="phone app" className="m-4">
      <MobileApp />
    </ErrorBoundary>
  </React.StrictMode>
);
