import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { view } from '@forge/bridge';
import { IssuePanel } from './IssuePanel';
import { Setup } from './Setup';
import './styles.css';

type Surface = 'loading' | 'panel' | 'setup';

function App() {
  const [surface, setSurface] = useState<Surface>('loading');

  useEffect(() => {
    // Atlassian design tokens (light/dark). Failure only costs theming, so ignore it.
    void view.theme.enable().catch(() => undefined);
    view
      .getContext()
      .then((ctx) => {
        const ext = (ctx as { extension?: { type?: string } }).extension;
        const key = (ctx as { moduleKey?: string }).moduleKey;
        setSurface(ext?.type === 'jira:adminPage' || ext?.type === 'jira:globalPage' || key === 'tracegate-setup' || key === 'tracegate-home' ? 'setup' : 'panel');
      })
      .catch(() => setSurface('panel'));
  }, []);

  if (surface === 'loading') return <p className="muted pad">Loading TraceGate…</p>;
  return surface === 'setup' ? <Setup /> : <IssuePanel />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
