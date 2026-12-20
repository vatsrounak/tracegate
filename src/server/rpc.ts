/**
 * RPC implementation behind the Custom UI resolvers. No `@forge/*` imports: `resolvers.ts` wires this
 * to `@forge/resolver`, tests call it directly with fakes.
 *
 * Every request payload is runtime-decoded. Identity (account, cloud, issue) comes from the trusted
 * invocation context passed in as `actor`, never from the payload. Mutations go through the pure
 * lifecycle (`generation` / `expectedSeq` / `requestId` + fingerprint) and are persisted with a fence.
 */
import { isNonEmpty, isNonNegInt, isPosInt } from '../core/decode';
import { applyAttestation, applyVerification } from '../core/lifecycle';
import type { Step } from '../core/lifecycle';
import { runVerification as runFixtureVerification } from '../core/verify';
import { getPageSnapshot } from '../integrations/confluence';
import { isObject } from '../integrations/http';
import type { AttestCommand, Command, PanelModel, RPC, RpcResult, TenantStoreDoc } from '../shared/contracts';
import { fenceOf, type Actor, type Deps } from './deps';
import { buildPanel, evaluateDoc, evaluateIssue } from './evaluation';
import { conflict, denied, fromFailure, invalid, ok, unavailable } from './result';
import { checkSetup, getSetup, resetScenario, resumeScenario, seedScenario } from './scenario';

const id = (v: unknown): v is string => isNonEmpty(v) && v.length <= 128;
const isProjectKey = (v: unknown): v is string => typeof v === 'string' && /^[A-Z][A-Z0-9]{1,9}$/.test(v);

export function decodeCommand(p: unknown): Command | undefined {
  if (!isObject(p)) return undefined;
  if (!id(p.requestId) || !isPosInt(p.generation) || !isNonNegInt(p.expectedSeq)) return undefined;
  return { requestId: p.requestId, generation: p.generation, expectedSeq: p.expectedSeq };
}

export function decodeAttest(p: unknown): AttestCommand | undefined {
  const base = decodeCommand(p);
  if (!base || !isObject(p)) return undefined;
  if (
    !isPosInt(p.displayedReqRev) ||
    !id(p.displayedPageId) ||
    !isPosInt(p.displayedPageVersion) ||
    (p.decision !== 'UPDATED' && p.decision !== 'NO_CHANGE_NEEDED') ||
    typeof p.rationale !== 'string' ||
    p.rationale.length > 4000
  ) {
    return undefined;
  }
  return {
    ...base,
    displayedReqRev: p.displayedReqRev,
    displayedPageId: p.displayedPageId,
    displayedPageVersion: p.displayedPageVersion,
    decision: p.decision,
    rationale: p.rationale,
  };
}

type Handler<K extends keyof RPC> = (actor: Actor, payload: unknown) => Promise<RpcResult<RPC[K][1]>>;

export type Rpc = { [K in keyof RPC]: Handler<K> };

export function createRpc(deps: Deps): Rpc {
  /** The stored document, only when `actor` is looking at the controlled Change issue. */
  async function loadManaged(actor: Actor): Promise<{ ok: true; doc: TenantStoreDoc } | { ok: false; result: RpcResult<never> }> {
    if (!actor.issueId) return { ok: false, result: denied() };
    const loaded = await deps.store.load(actor.cloudId);
    if (!loaded.ok) return { ok: false, result: unavailable() };
    const doc = loaded.value;
    if (!doc || doc.scenario.resources.changeId !== actor.issueId) return { ok: false, result: denied() };
    return { ok: true, doc };
  }

  async function persistAndPanel(actor: Actor, before: TenantStoreDoc, step: Extract<Step, { ok: true }>): Promise<RpcResult<PanelModel>> {
    if (!step.replay) {
      const saved = await deps.store.save(actor.cloudId, step.doc, fenceOf(before));
      if (!saved.ok) return saved.cause === 'CONFLICT' ? conflict() : unavailable();
    }
    const ev = await evaluateDoc(deps, { cloudId: actor.cloudId, issueId: actor.issueId!, surface: 'PANEL' }, step.doc);
    return ok(buildPanel(ev, actor.accountId));
  }

  return {
    getSetup: (actor) => getSetup(deps, actor),

    async seed(actor, payload) {
      if (!isObject(payload) || !id(payload.requestId) || typeof payload.spaceId !== 'string' || !/^\d{1,20}$/.test(payload.spaceId)) {
        return invalid();
      }
      const key = payload.projectKey;
      if (key !== undefined && !isProjectKey(key)) return invalid();
      return seedScenario(deps, actor, { requestId: payload.requestId, spaceId: payload.spaceId, ...(key ? { projectKey: key } : {}) });
    },

    async resume(actor, payload) {
      if (!isObject(payload) || !id(payload.requestId)) return invalid();
      const replacement = payload.replacement;
      if (replacement !== undefined) {
        if (!isObject(replacement) || !isProjectKey(replacement.projectKey) || !isNonNegInt(replacement.expectedSeq)) return invalid();
        return resumeScenario(deps, actor, {
          requestId: payload.requestId,
          replacement: { projectKey: replacement.projectKey, expectedSeq: replacement.expectedSeq },
        });
      }
      return resumeScenario(deps, actor, { requestId: payload.requestId });
    },

    checkSetup: (actor) => checkSetup(deps, actor),

    async getPanel(actor) {
      if (!actor.issueId) return denied();
      const ev = await evaluateIssue(deps, { cloudId: actor.cloudId, issueId: actor.issueId, surface: 'PANEL' });
      return ok(buildPanel(ev, actor.accountId));
    },

    async runVerification(actor, payload) {
      const cmd = decodeCommand(payload);
      if (!cmd) return invalid();
      const m = await loadManaged(actor);
      if (!m.ok) return m.result;
      const build = m.doc.ledger?.active.buildId;
      if (build !== 'DEMO-003' && build !== 'DEMO-004') return invalid();
      const step = applyVerification(m.doc, cmd, {
        outcome: runFixtureVerification(build, 'EXACT'),
        runId: deps.newId(),
        now: deps.now(),
      });
      if (!step.ok) return fromFailure(step.error);
      return persistAndPanel(actor, m.doc, step);
    },

    async attest(actor, payload) {
      const cmd = decodeAttest(payload);
      if (!cmd) return invalid();
      const m = await loadManaged(actor);
      if (!m.ok) return m.result;
      if (!m.doc.ledger) return conflict();
      // The owner check needs the live page. If it cannot be read the attestation is refused (fail closed).
      const page = await getPageSnapshot({
        http: deps.confUser,
        cloudId: actor.cloudId,
        pageId: m.doc.ledger.active.expectedPageId,
        deadlineMs: deps.deadlineMs,
      });
      if (!page.ok) return unavailable();
      const step = applyAttestation(m.doc, cmd, {
        actorId: actor.accountId,
        page: page.value,
        attestationId: deps.newId(),
        now: deps.now(),
      });
      if (!step.ok) return fromFailure(step.error);
      return persistAndPanel(actor, m.doc, step);
    },

    async reset(actor, payload) {
      const cmd = decodeCommand(payload);
      if (!cmd) return invalid();
      return resetScenario(deps, actor, cmd);
    },
  };
}
