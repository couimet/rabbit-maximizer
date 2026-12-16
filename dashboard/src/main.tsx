import { toDashboardConfig } from './context/index.js';
import { fetchConfig } from './api.js';
import App from './App.js';

import './App.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

const rootElement = document.getElementById('root')!;

fetchConfig()
  .then((response) => {
    createRoot(rootElement).render(
      <StrictMode>
        <App config={toDashboardConfig(response)} />
      </StrictMode>,
    );
  })
  .catch((error: unknown) => {
    console.error('Failed to load dashboard configuration', error);
    createRoot(rootElement).render(<div role="alert">Failed to load dashboard configuration.</div>);
  });
