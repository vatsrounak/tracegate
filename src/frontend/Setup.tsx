import { useCallback, useEffect, useRef, useState } from 'react';
import type { RpcResult, SetupModel } from '../shared/contracts';
import { call, errorText, newRequestId } from './rpc';
import { Badge, linkModeLabel, type Tone } from './shared';

const workflowText: Record<SetupModel['workflow'], { label: string; tone: Tone }> = {
  CONFIGURED: { label: 'VALIDATOR ATTACHED', tone: 'ok' },
  PROBE_CONFIRMED: { label: 'BLOCK CONFIRMED BY PROBE', tone: 'ok' },
  MISSING: { label: 'VALIDATOR NOT ATTACHED', tone: 'bad' },
  UNKNOWN: { label: 'NOT CHECKED YET', tone: 'warn' },
};

const sourceText: Record<NonNullable<SetupModel['workflowSource']>, string> = {
  WORKFLOWS_API: 'checked through the Jira workflows API',
  NEGATIVE_PROBE: 'checked by attempting Approve on the seeded change',
};

const phaseText: Record<SetupModel['phase'], string> = {
  EMPTY: 'Not set up',
  SEEDING: 'Setting up',
  READY: 'Ready',
  RESETTING: 'Resetting',
  RECOVERY: 'Needs recovery',
};

export function Setup() {
  const [model, setModel] = useState<SetupModel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | 'seed' | 'resume' | 'check' | 'load'>(null);
  const [spaceId, setSpaceId] = useState('');
  const [manualSpace, setManualSpace] = useState(false);
  const [projectKey, setProjectKey] = useState('');
  const [replacementKey, setReplacementKey] = useState('');
  const replacementAttempt = useRef<{ key: string; seq: number; id: string } | null>(null);
  const ticket = useRef(0);
  // One request id per seed attempt, so a double click is de-duplicated by the server.
  const seedId = useRef<string | null>(null);

  const take = useCallback((n: number, r: RpcResult<SetupModel>) => {
    if (n !== ticket.current) return;
    if (r.ok) {
      setModel(r.data);
      setError(null);
    } else {
      setError((r.reason && errorText[r.reason]) || errorText[r.error] || errorText.UNAVAILABLE!);
    }
  }, []);

  const load = useCallback(async () => {
    const n = ++ticket.current;
    setBusy('load');
    take(n, await call('getSetup', {}));
    if (n === ticket.current) setBusy(null);
  }, [take]);

  useEffect(() => {
    void load();
  }, [load]);

  // Auto-select the first space once the list arrives (never overwrite a choice the user made).
  const firstSpace = model?.spaces?.[0]?.id;
  useEffect(() => {
    if (firstSpace) setSpaceId((cur) => cur || firstSpace);
  }, [firstSpace]);

  const seed = async () => {
    if (!spaceId.trim()) return;
    seedId.current ??= newRequestId();
    const n = ++ticket.current;
    setBusy('seed');
    const key = projectKey.trim().toUpperCase();
    const r = await call('seed', {
      requestId: seedId.current,
      spaceId: spaceId.trim(),
      ...(key ? { projectKey: key } : {}),
    });
    take(n, r);
    if (r.ok) seedId.current = null;
    // A resolver call is time-boxed, so a long seed comes back still SEEDING. Keep resuming a few times.
    let last = r;
    for (let i = 0; i < 4 && last.ok && last.data.phase === 'SEEDING' && !last.data.projectKeyCollision && !last.data.instructions.includes('Last problem'); i++) {
      setBusy('resume');
      last = await call('resume', { requestId: newRequestId() });
      take(n, last);
    }
    setBusy(null);
  };

  const resume = async () => {
    const collision = model?.projectKeyCollision;
    const key = replacementKey.trim().toUpperCase();
    if (collision && (!collision.canReplace || !key || key === collision.key)) return;
    const n = ++ticket.current;
    setBusy('resume');
    if (collision) {
      const seq = collision.expectedSeq;
      if (replacementAttempt.current?.key !== key || replacementAttempt.current.seq !== seq) {
        replacementAttempt.current = { key, seq, id: newRequestId() };
      }
      const result = await call('resume', {
        requestId: replacementAttempt.current.id,
        replacement: { projectKey: key, expectedSeq: seq },
      });
      if (!result.ok && result.error === 'CONFLICT') {
        await load();
        return;
      }
      take(n, result);
      if (result.ok) setReplacementKey('');
    } else {
      take(n, await call('resume', { requestId: newRequestId() }));
    }
    setBusy(null);
  };

  const check = async () => {
    const n = ++ticket.current;
    setBusy('check');
    take(n, await call('checkSetup', {}));
    setBusy(null);
  };

  if (!model) {
    return (
      <main className="panel setup" aria-busy={busy === 'load'}>
        <h2 className="setup-title">TraceGate Setup</h2>
        {error ? (
          <p className="notice notice-bad" role="alert">
            {error}{' '}
            <button type="button" className="btn" onClick={() => void load()}>
              Retry
            </button>
          </p>
        ) : (
          <p className="muted">Loading…</p>
        )}
      </main>
    );
  }

  const wf = workflowText[model.workflow];
  const needsWorkflow = model.workflow === 'MISSING' || model.workflow === 'UNKNOWN';
  const canSeed = model.phase === 'EMPTY';
  const canResume = model.phase === 'SEEDING' || model.phase === 'RESETTING' || model.phase === 'RECOVERY';
  const spaces = model.spaces ?? [];
  const useSelect = spaces.length > 0 && !manualSpace;

  return (
    <main className="panel setup" aria-busy={busy !== null}>
      <h2 className="setup-title">TraceGate Setup</h2>
      <p className="muted">
        Seeds one demo change (Requirement Rev 4, test history at Rev 3, and a Confluence SOP you own) and confirms the
        approval gate is attached. One Atlassian account is enough.
      </p>

      {error && (
        <p className="notice notice-bad" role="alert">
          {error}
        </p>
      )}

      <section className="row row-single" aria-labelledby="setup-status">
        <h3 id="setup-status" className="row-title">Status</h3>
        <dl className="facts">
          <dt>Scenario</dt>
          <dd>
            <Badge tone={model.phase === 'READY' ? 'ok' : model.phase === 'EMPTY' ? 'neutral' : 'warn'}>
              {phaseText[model.phase].toUpperCase()}
            </Badge>{' '}
            <span className="muted small">step: {model.step}</span>
          </dd>
          <dt>SOP link</dt>
          <dd>{linkModeLabel[model.linkMode]}</dd>
          <dt>Approval gate</dt>
          <dd>
            <Badge tone={wf.tone}>{wf.label}</Badge>
            {model.workflowSource && <span className="muted small"> {sourceText[model.workflowSource]}</span>}
          </dd>
          {model.changeUrl && (
            <>
              <dt>Change issue</dt>
              <dd>
                <a href={model.changeUrl} target="_blank" rel="noreferrer">
                  Open the demo change
                </a>
              </dd>
            </>
          )}
        </dl>
        <p className="small">{model.instructions}</p>
      </section>

      {canSeed && (
        <form
          className="row row-single form"
          onSubmit={(e) => {
            e.preventDefault();
            void seed();
          }}
        >
          <h3 className="row-title">Seed the demo</h3>
          {useSelect ? (
            <>
              <label className="field" htmlFor="space">
                Confluence space (the SOP page is created here)
              </label>
              <select id="space" value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
                {spaces.map((sp) => (
                  <option key={sp.id} value={sp.id}>
                    {sp.name} ({sp.key})
                  </option>
                ))}
              </select>
              <div>
                <button type="button" className="btn btn-link" onClick={() => setManualSpace(true)}>
                  Enter a space ID instead
                </button>
              </div>
            </>
          ) : (
            <>
              <label className="field" htmlFor="space">
                {spaces.length === 0
                  ? 'Confluence space ID (no spaces were found automatically)'
                  : 'Confluence space ID'}
              </label>
              <input id="space" value={spaceId} onChange={(e) => setSpaceId(e.target.value)} inputMode="numeric" autoComplete="off" />
              {spaces.length > 0 && (
                <div>
                  <button type="button" className="btn btn-link" onClick={() => setManualSpace(false)}>
                    Pick from the list
                  </button>
                </div>
              )}
            </>
          )}
          <label className="field" htmlFor="project">
            Jira project key (optional, defaults to TGDEMO). Use a key that is not already used on this site; a new
            company-managed project is created.
          </label>
          <input
            id="project"
            value={projectKey}
            onChange={(e) => setProjectKey(e.target.value)}
            maxLength={10}
            autoComplete="off"
            placeholder="TGDEMO"
          />
          <div>
            <button type="submit" className="btn btn-primary" disabled={!spaceId.trim() || busy !== null}>
              {busy === 'seed' ? 'Seeding…' : 'Seed demo'}
            </button>
          </div>
        </form>
      )}

      {model.projectKeyCollision?.canReplace && (
        <form className="row row-single form" onSubmit={(e) => { e.preventDefault(); void resume(); }}>
          <label className="field" htmlFor="replacement-key">New Jira project key</label>
          <input id="replacement-key" value={replacementKey} onChange={(e) => setReplacementKey(e.target.value.toUpperCase())}
            required pattern="[A-Z][A-Z0-9]{1,9}" maxLength={10} autoComplete="off"
            title="Use 2–10 uppercase letters or digits, starting with a letter." />
          <div>
            <button type="submit" className="btn btn-primary"
              disabled={busy !== null || !replacementKey || replacementKey === model.projectKeyCollision.key}>
              {busy === 'resume' ? 'Resuming…' : 'Resume with new key'}
            </button>
          </div>
        </form>
      )}

      {model.projectKeyCollision && (
        <button type="button" className="btn" onClick={() => void load()} disabled={busy !== null}>Refresh setup</button>
      )}

      {canResume && !model.projectKeyCollision && (
        <section className="row row-single">
          <h3 className="row-title">Setup did not finish</h3>
          <p className="small">Resume continues from the last completed step and never creates duplicates.</p>
          <div>
            <button type="button" className="btn btn-primary" onClick={() => void resume()} disabled={busy !== null}>
              {busy === 'resume' ? 'Resuming…' : 'Resume setup'}
            </button>
          </div>
        </section>
      )}

      {needsWorkflow && model.phase !== 'EMPTY' && !model.projectKeyCollision && (
        <section className="row row-single" aria-labelledby="attach">
          <h3 id="attach" className="row-title">Attach the approval gate (about one minute)</h3>
          <ol className="steps small">
            <li>Open the project's workflow in Jira settings and switch to the draft editor.</li>
            <li>
              Select the <strong>In Review → Approved</strong> transition, open <strong>Validators</strong>, and add{' '}
              <strong>TraceGate evidence gate</strong>.
            </li>
            <li>Publish the workflow, then press Check approval gate below.</li>
          </ol>
        </section>
      )}

      {model.phase !== 'EMPTY' && !model.projectKeyCollision && (
        <div>
          <button type="button" className="btn" onClick={() => void check()} disabled={busy !== null}>
            {busy === 'check' ? 'Checking…' : 'Check approval gate'}
          </button>
        </div>
      )}
    </main>
  );
}
