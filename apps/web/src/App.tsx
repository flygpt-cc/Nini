import { useState } from 'react';

interface Health {
  ok: boolean;
  name: string;
  version: string;
}

export default function App() {
  const [status, setStatus] = useState('not checked');

  async function checkHealth() {
    setStatus('checking…');
    try {
      const response = await fetch('/health');
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const health = (await response.json()) as Health;
      setStatus(health.ok ? `ok · ${health.name} v${health.version}` : 'unhealthy');
    } catch (error) {
      setStatus(`offline: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return (
    <main>
      <h1>Nini</h1>
      <p>Remote control for your coding agent.</p>
      <button type="button" onClick={checkHealth}>
        Check service
      </button>
      <p>
        Service: <code>{status}</code>
      </p>
    </main>
  );
}
