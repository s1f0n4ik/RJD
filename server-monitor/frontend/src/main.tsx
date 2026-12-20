import React from 'react';
import ReactDOM from 'react-dom/client';
// Дизайн-система RJD: общие слои до стилей портала, иначе экранные правила проигрывают базовым
import '@rjd/styles/tokens.css';
import '@rjd/styles/ui.css';
import '@rjd/app/shell.css';
import '@rjd/screens/login/login.css';
import './portal.css';
import './cards.css';
import './export.css';
import './mobile/mobile.css';
import './mobile/auto.css';
import './mobile/motion.css';
import { TipLayer } from '@rjd/app/TipLayer';
import { App } from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <App />
        <TipLayer />
    </React.StrictMode>,
);
