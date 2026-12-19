import React from 'react';
import {createRoot} from 'react-dom/client';
import {I18nProvider} from '../src/i18n';
import {ResourceGovernance} from '../src/components/ResourceGovernance';
import '../src/index.css';
import '../src/console.css';
import '../src/management.css';
createRoot(document.getElementById('root')!).render(<I18nProvider><main className="kb-content"><ResourceGovernance clusterId="" /></main></I18nProvider>);
