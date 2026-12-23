import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import AccessGate, { isAuthorized } from './AccessGate';
import App from './App';
import { registerPwa } from './lib/pwa';
import { initSnowTheme } from './lib/snowTheme';
import './index.css';

const root = ReactDOM.createRoot(document.getElementById('root')!);

function render() {
  const authorized = isAuthorized();
  root.render(
    <React.StrictMode>
      <BrowserRouter basename="/eurex">
        {authorized ? <App /> : <AccessGate onAuthorized={render} />}
      </BrowserRouter>
    </React.StrictMode>
  );
}

render();

// Thème Neige automatique (fenêtre calendaire du 1er janv. au 3 janv. 2027,
// cf. lib/snowTheme.ts) : couvre l'AccessGate et toutes les routes.
initSnowTheme();

// Installation sur le telephone + mises a jour automatiques (voir lib/pwa.ts).
registerPwa();
