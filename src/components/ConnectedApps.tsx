"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type App = { clientId: string; name: string; hosts: string; connected: string; renewed: string };

export function ConnectedApps({ apps }: { apps: App[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function disconnect(app: App) {
    if (!confirm(`Disconnect ${app.name}? It loses access right away. To use it again you must connect it again.`)) return;
    setBusy(app.clientId);
    setError(null);
    try {
      const res = await fetch(`/api/connected-apps/${encodeURIComponent(app.clientId)}`, { method: "DELETE" });
      // 404: it was already disconnected, so just show the current list.
      if (!res.ok && res.status !== 404) throw new Error();
      router.refresh();
    } catch {
      setError(`${app.name} was not disconnected. Reload the page and try again.`);
    } finally {
      setBusy(null);
    }
  }

  if (apps.length === 0) return <p className="muted">No app can use your account right now.</p>;
  return (
    <div className="stack">
      <p className="muted" style={{ fontSize: 14 }}>
        These apps can use your email and calendars. Apps choose their own names. If you don&apos;t
        recognize one, disconnect it.
      </p>
      {error && <div className="alert alert-error">{error}</div>}
      {apps.map((a) => (
        <div key={a.clientId} className="row row-between" style={{ gap: 16 }}>
          <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <strong>{a.name}</strong>
            <div className="muted" style={{ fontSize: 14 }}>
              {a.hosts} · connected {a.connected} · access last renewed {a.renewed}
            </div>
            <div className="muted" style={{ fontSize: 12 }}>App ID {a.clientId}</div>
          </div>
          <button type="button" className="btn btn-sm btn-danger" disabled={busy !== null} onClick={() => disconnect(a)}>
            {busy === a.clientId ? "Disconnecting…" : "Disconnect"}
          </button>
        </div>
      ))}
    </div>
  );
}
