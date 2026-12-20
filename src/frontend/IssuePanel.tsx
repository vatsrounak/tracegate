import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AttestCommand,
  Command,
  Decision,
  Finding,
  PanelModel,
  RpcResult,
} from '../shared/contracts';
import { view } from '@forge/bridge';
import { call, errorText, newRequestId } from './rpc';
import { Badge, causeLabel, formatClock, formatInstant, linkModeLabel, type Tone } from './shared';

const DEFAULT_SCENARIO_NOTE = 'Scenario history: heading corrected yesterday';
const MAX_RATIONALE = 1000;
const FOCUS_REFRESH_MIN_MS = 1500;

interface Status {
  label: string;
  tone: Tone;
}

function findingFor(m: PanelModel, area: Finding['area']): Finding | undefined {
  return m.evaluation.findings.find((f) => f.area === area && f.code !== 'UNABLE_TO_VERIFY');
}

function verificationStatus(m: PanelModel): Status {
  const rev = m.requirement?.rev ?? '?';
  switch (findingFor(m, 'verification')?.code) {
    case 'BLOCKED_FAILED_VERIFICATION':
      return { label: `FAILED FOR REV ${rev}`, tone: 'bad' };
    case 'BLOCKED_MISSING_VERIFICATION':
      return { label: `NO RUN FOR REV ${rev}`, tone: 'bad' };
    case 'BLOCKED_STALE_VERIFICATION':
      return { label: `STALE FOR REV ${rev}`, tone: 'bad' };
    default:
      break;
  }
  const t = m.lastTest;
  if (t && t.result === 'PASS' && t.reqRev === m.requirement?.rev && t.buildId === m.requirement?.buildId) {
    return { label: `PASSED FOR REV ${rev}`, tone: 'ok' };
  }
  return { label: 'UNKNOWN', tone: 'neutral' };
}

function attestationStatus(m: PanelModel): Status {
  const rev = m.requirement?.rev ?? '?';
  switch (findingFor(m, 'attestation')?.code) {
    case 'BLOCKED_MISSING_ATTESTATION':
      return { label: 'NO REVIEW RECORDED', tone: 'bad' };
    case 'BLOCKED_STALE_ATTESTATION':
      return { label: `STALE FOR REV ${rev}`, tone: 'bad' };
    default:
      break;
  }
  const a = m.lastReview;
  if (a && a.reqRev === m.requirement?.rev && a.pageVersion === m.page?.version) {
    return { label: `CURRENT FOR REV ${rev}`, tone: 'ok' };
  }
  return { label: 'UNKNOWN', tone: 'neutral' };
}

function verdict(m: PanelModel): { title: string; detail: string; tone: Tone; glyph: string } {
  const e = m.evaluation;
  if (e.allow) {
    return {
      title: 'READY TO APPROVE',
      detail: 'Verification and SOP impact review both match the active requirement revision.',
      tone: 'ok',
      glyph: '✓',
    };
  }
  if (e.primary === 'UNABLE_TO_VERIFY') {
    return {
      title: 'UNABLE TO VERIFY',
      detail: 'Approval is blocked until the evidence can be read and confirmed.',
      tone: 'warn',
      glyph: '!',
    };
  }
  return {
    title: 'BLOCKED',
    detail: 'Approval is blocked: the recorded evidence does not match the active requirement revision.',
    tone: 'bad',
    glyph: '✕',
  };
}

type Notice = { tone: 'bad' | 'ok'; text: string } | null;

export function IssuePanel() {
  const [model, setModel] = useState<PanelModel | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | 'refresh' | 'verify' | 'attest' | 'reset'>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  // Responses carry a ticket; only the newest ticket may update the screen.
  const ticket = useRef(0);
  const lastLoad = useRef(0);
  const pendingId = useRef<{ key: string; id: string } | null>(null);

  const apply = useCallback((n: number, r: RpcResult<PanelModel>): boolean => {
    if (n !== ticket.current) return false; // out-of-order response: discard
    if (r.ok) {
      setModel(r.data);
      setLoadError(null);
    } else {
      setLoadError(errorText[r.error] ?? errorText.UNAVAILABLE!);
    }
    return true;
  }, []);

  const load = useCallback(
    async (quiet = false) => {
      const n = ++ticket.current;
      lastLoad.current = Date.now();
      if (!quiet) setBusy('refresh');
      const r = await call('getPanel', {});
      apply(n, r);
      if (n === ticket.current && !quiet) setBusy(null);
    },
    [apply],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh when the user returns from editing the SOP in Confluence.
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastLoad.current < FOCUS_REFRESH_MIN_MS) return;
      void load(true);
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [load]);

  const command = useCallback(
    (key: string): Command | null => {
      if (!model) return null;
      // Reuse the request id while retrying the same action so the server can de-duplicate.
      const fingerprint = `${key}:${model.generation}:${model.ledgerSeq}`;
      if (pendingId.current?.key !== fingerprint) pendingId.current = { key: fingerprint, id: newRequestId() };
      return { requestId: pendingId.current.id, generation: model.generation, expectedSeq: model.ledgerSeq };
    },
    [model],
  );

  const run = useCallback(
    async (kind: 'verify' | 'attest' | 'reset', send: () => Promise<RpcResult<PanelModel>>, success: string) => {
      setBusy(kind);
      setNotice(null);
      const n = ++ticket.current;
      const r = await send();
      if (r.ok) {
        pendingId.current = null;
        apply(n, r);
        setNotice({ tone: 'ok', text: success });
        if (kind === 'reset') {
          // Best-effort: refresh Jira's top-level status pill (Approved -> In Review).
          try {
            await view.refresh();
          } catch {
            /* ignore: the panel itself is already up to date */
          }
        }
      } else {
        if (r.error === 'CONFLICT' || r.error === 'DENIED' || r.error === 'INVALID') pendingId.current = null;
        setNotice({ tone: 'bad', text: errorText[r.error] ?? errorText.UNAVAILABLE! });
        if (r.error === 'CONFLICT') void load(true);
      }
      setBusy(null);
    },
    [apply, load],
  );

  const onVerify = () => {
    const cmd = command('verify');
    if (cmd) void run('verify', () => call('runVerification', cmd), 'Verification recorded for the active revision.');
  };

  const onAttest = (decision: Decision, rationale: string) => {
    if (!model?.requirement || !model.page) return;
    const base = command(`attest:${decision}:${rationale}`);
    if (!base) return;
    const cmd: AttestCommand = {
      ...base,
      displayedReqRev: model.requirement.rev,
      displayedPageId: model.page.pageId,
      displayedPageVersion: model.page.version,
      decision,
      rationale,
    };
    void run('attest', () => call('attest', cmd), 'Owner impact review recorded.');
  };

  const onReset = () => {
    const cmd = command('reset');
    setConfirmReset(false);
    if (cmd) void run('reset', () => call('reset', cmd), 'Scenario reset. The change is blocked again.');
  };

  if (!model) {
    return (
      <main className="panel" aria-busy={busy === 'refresh'}>
        {loadError ? (
          <div className="banner banner-warn" role="alert">
            <span className="banner-glyph" aria-hidden="true">!</span>
            <div className="banner-body">
              <h2 className="banner-title">UNABLE TO VERIFY</h2>
              <p className="banner-detail">{loadError}</p>
            </div>
            <button type="button" className="btn" onClick={() => void load()}>
              Retry
            </button>
          </div>
        ) : (
          <p className="muted pad">Checking evidence…</p>
        )}
      </main>
    );
  }

  const v = verdict(model);
  const req = model.requirement;
  const page = model.page;
  const notReady = model.phase !== 'READY';
  const vs = verificationStatus(model);
  const as = attestationStatus(model);
  const unknownFindings = model.evaluation.findings.filter((f) => f.code === 'UNABLE_TO_VERIFY');
  const t = model.lastTest;
  const a = model.lastReview;

  return (
    <main className="panel" aria-busy={busy === 'refresh'}>
      <section className={`banner banner-${v.tone}`} role="status" aria-live="polite">
        <span className="banner-glyph" aria-hidden="true">{v.glyph}</span>
        <div className="banner-body">
          <h2 className="banner-title">{v.title}</h2>
          <p className="banner-detail">{v.detail}</p>
          {req && (
            <p className="banner-meta">
              Active requirement: <strong>Rev {req.rev}</strong> · candidate build <strong>{req.buildId}</strong>
            </p>
          )}
        </div>
        <div className="banner-actions">
          <span className="checked">Checked {formatClock(model.evaluation.checkedAt)}</span>
          <button type="button" className="btn" onClick={() => void load()} disabled={busy !== null}>
            {busy === 'refresh' ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </section>

      {loadError && (
        <p className="notice notice-bad" role="alert">
          {loadError} Showing the last result.
        </p>
      )}
      {notice && (
        <p className={`notice notice-${notice.tone}`} role={notice.tone === 'bad' ? 'alert' : 'status'}>
          {notice.text}
        </p>
      )}

      {notReady && (
        <p className="notice notice-warn" role="status">
          The scenario is {model.phase.toLowerCase()}. Open <strong>TraceGate Setup</strong> in Jira settings (Apps) to
          finish seeding.
        </p>
      )}

      {unknownFindings.length > 0 && (
        <ul className="unknowns" aria-label="Evidence that could not be read">
          {unknownFindings.map((f, i) => (
            <li key={i}>
              {f.message}
              {f.cause ? ` (${causeLabel[f.cause]})` : ''}
            </li>
          ))}
        </ul>
      )}

      <div className="legend" aria-hidden="true">
        <span>Recent activity</span>
        <span>Evidence for the active revision</span>
      </div>

      {/* ---------------- Verification ---------------- */}
      <section className="row" aria-labelledby="row-verification">
        <h3 id="row-verification" className="row-title">Verification</h3>
        <div className="cell cell-activity">
          <p className="cell-label">Activity</p>
          {t ? (
            <>
              <p className="cell-line">
                <Badge tone={t.result === 'PASS' ? 'ok' : 'bad'}>{t.result === 'PASS' ? 'PASSED' : 'FAILED'}</Badge>{' '}
                <span className="strong">
                  Rev {t.reqRev} / {t.buildId}
                </span>
              </p>
              <p className="muted small">
                {formatInstant(t.at)} · {t.source === 'FIXTURE_BASELINE' ? 'seeded history' : 'TraceGate runner'}
              </p>
              <details className="small">
                <summary>What was checked</summary>
                <p className="mono">{t.expected}</p>
                <p className="mono">{t.observed}</p>
              </details>
            </>
          ) : (
            <p className="muted">No test run recorded.</p>
          )}
        </div>
        <div className="cell cell-evidence">
          <p className="cell-label">Evidence{req ? ` for Rev ${req.rev}` : ''}</p>
          <p className="cell-line">
            <Badge tone={vs.tone}>{vs.label}</Badge>
          </p>
          <p className="muted small">{findingFor(model, 'verification')?.message ?? 'Latest run matches the active revision and build.'}</p>
          <button
            type="button"
            className={vs.tone === 'ok' ? 'btn' : 'btn btn-primary'}
            onClick={onVerify}
            disabled={!model.canVerify || busy !== null}
          >
            {busy === 'verify' ? 'Running…' : `Run Rev ${req?.rev ?? ''} Verification${req ? ` (${req.buildId})` : ''}`}
          </button>
          {!model.canVerify && <p className="muted small">Verification is unavailable until the scenario is ready.</p>}
        </div>
      </section>

      {/* ---------------- SOP impact review ---------------- */}
      <section className="row" aria-labelledby="row-sop">
        <h3 id="row-sop" className="row-title">SOP Impact Review</h3>
        <div className="cell cell-activity">
          <p className="cell-label">Activity (live from Confluence)</p>
          {page ? (
            <>
              <p className="cell-line">
                <a href={page.webUrl} target="_blank" rel="noreferrer" className="strong">
                  {page.title}
                </a>{' '}
                <span className="chip">v{page.version}</span>
              </p>
              <p className="muted small">Edited {formatInstant(page.editedAt)}</p>
              <p className="muted small">{model.scenarioNote ?? DEFAULT_SCENARIO_NOTE}</p>
            </>
          ) : (
            <p className="muted">The linked SOP could not be read.</p>
          )}
        </div>
        <div className="cell cell-evidence">
          <p className="cell-label">Evidence{req ? ` for Rev ${req.rev}` : ''}</p>
          <p className="cell-line">
            {a ? (
              <span className="strong">
                Last Impact Review: Rev {a.reqRev} at SOP v{a.pageVersion}
              </span>
            ) : (
              <span className="strong">Last Impact Review: none</span>
            )}{' '}
            <span aria-hidden="true">→</span> <Badge tone={as.tone}>{as.label}</Badge>
          </p>
          {a && (
            <p className="muted small">
              {a.decision === 'UPDATED' ? 'Procedure updated' : 'No change needed'} · {formatInstant(a.at)}
            </p>
          )}
          <p className="muted small">{findingFor(model, 'attestation')?.message ?? 'Latest review matches the active revision and live SOP version.'}</p>
          {req && page && model.canAttest ? (
            <ReviewForm
              key={`${req.rev}-${page.version}-${model.ledgerSeq}`}
              rev={req.rev}
              version={page.version}
              busy={busy === 'attest'}
              disabled={busy !== null}
              onSubmit={onAttest}
            />
          ) : (
            <p className="muted small">
              {page ? 'Only the SOP owner can record the impact review.' : 'Recording is unavailable until the SOP can be read.'}
            </p>
          )}
        </div>
      </section>

      <footer className="foot">
        <span className="muted small">
          SOP linked via {linkModeLabel[model.linkMode]}
          {!model.graph.ok ? ` · link ${causeLabel[model.graph.cause]}` : ''} · generation {model.generation}
        </span>
        <span className="reset">
          {confirmReset ? (
            <span role="group" aria-label="Confirm reset">
              <span className="small">Reset restores the SOP baseline and clears Rev {req?.rev ?? ''} evidence.</span>{' '}
              <button type="button" className="btn btn-danger" onClick={onReset} disabled={busy !== null}>
                Confirm reset
              </button>{' '}
              <button type="button" className="btn btn-subtle" onClick={() => setConfirmReset(false)}>
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn btn-subtle"
              onClick={() => setConfirmReset(true)}
              disabled={busy !== null || notReady}
            >
              {busy === 'reset' ? 'Resetting…' : 'Reset Scenario'}
            </button>
          )}
        </span>
      </footer>
    </main>
  );
}

function ReviewForm(props: {
  rev: number;
  version: number;
  busy: boolean;
  disabled: boolean;
  onSubmit: (decision: Decision, rationale: string) => void;
}) {
  const [decision, setDecision] = useState<Decision>('NO_CHANGE_NEEDED');
  const [rationale, setRationale] = useState('');
  const trimmed = rationale.trim();
  const valid = trimmed.length > 0 && rationale.length <= MAX_RATIONALE;

  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) props.onSubmit(decision, trimmed);
      }}
    >
      <fieldset>
        <legend>
          Owner impact review for Rev {props.rev} · SOP v{props.version}
        </legend>
        <label className="radio">
          <input
            type="radio"
            name="decision"
            checked={decision === 'NO_CHANGE_NEEDED'}
            onChange={() => setDecision('NO_CHANGE_NEEDED')}
          />
          <span>
            <strong>No change needed</strong>
            <span className="muted small"> Reviewed against Rev {props.rev}; the procedure still applies.</span>
          </span>
        </label>
        <label className="radio">
          <input
            type="radio"
            name="decision"
            checked={decision === 'UPDATED'}
            onChange={() => setDecision('UPDATED')}
          />
          <span>
            <strong>Updated</strong>
            <span className="muted small"> The procedure was updated for Rev {props.rev}.</span>
          </span>
        </label>
      </fieldset>
      <label className="field" htmlFor="rationale">
        Rationale
      </label>
      <textarea
        id="rationale"
        value={rationale}
        maxLength={MAX_RATIONALE}
        rows={3}
        onChange={(e) => setRationale(e.target.value)}
        aria-describedby="rationale-count"
        placeholder="Why does the SOP still apply, or what changed?"
      />
      <p id="rationale-count" className="muted small counter">
        {rationale.length}/{MAX_RATIONALE}
      </p>
      <button type="submit" className="btn btn-primary" disabled={!valid || props.disabled}>
        {props.busy ? 'Recording…' : 'Record Owner Impact Review'}
      </button>
    </form>
  );
}
