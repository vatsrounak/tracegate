/**
 * Single-document tenant store: `tg1:<cloudId>:state` holds `{ scenario, ledger }` in Forge KVS.
 *
 * - Every read is runtime-decoded; anything malformed is `BAD_DATA` (the gate then fails closed).
 * - Writes are fenced on (generation, seq, phase, step). KVS has no compare-and-set for plain keys,
 *   so the fence is a read-then-write check that closes all but a very small window. The pure
 *   lifecycle (`src/core/lifecycle.ts`) is the authority on generation / expectedSeq / requestId, and
 *   the validator re-reads before allowing a transition.
 * - The first write uses `keyPolicy: FAIL_IF_EXISTS`, so two parallel first seeds cannot both win.
 */
import { kvs } from '@forge/kvs';
import { decodeLedger, isNonEmpty, isNonNegInt, isPosInt, isInstant } from '../core/decode';
import { isObject, safeId } from '../integrations/http';
import type {
  ID,
  Read,
  Resources,
  ScenarioState,
  TenantStoreDoc,
} from '../shared/contracts';
import { fenceOf, type Fence, type Store } from './deps';

export const stateKey = (cloudId: ID): string | undefined => {
  const id = safeId(cloudId);
  return id ? `tg1:${id}:state` : undefined;
};

const PHASES = ['EMPTY', 'SEEDING', 'READY', 'RESETTING', 'RECOVERY'] as const;
const CAUSES = ['ACCESS', 'MISSING', 'EMPTY', 'AMBIGUOUS', 'PARTIAL', 'BAD_DATA', 'TIMEOUT', 'UPSTREAM', 'SETUP', 'CONFLICT'];

const optStr = (v: unknown) => v === undefined || isNonEmpty(v);

function decodeResources(v: unknown): Resources | undefined {
  if (!isObject(v)) return undefined;
  const keys = [
    'projectId',
    'projectKey',
    'approveTransitionId',
    'reopenTransitionId',
    'spaceId',
    'changeId',
    'changeKey',
    'requirementId',
    'testId',
    'pageId',
    'remoteLinkId',
    'changeIssueTypeId',
    'approvedStatusId',
    'pageTitle',
  ] as const;
  if (!keys.every((k) => optStr(v[k]))) return undefined;
  const b = v.baselineReviewedVersion;
  if (b !== undefined && !isPosInt(b)) return undefined;
  return v as Resources;
}

export function decodeScenario(v: unknown): ScenarioState | undefined {
  if (!isObject(v)) return undefined;
  const resources = decodeResources(v.resources);
  if (
    v.schema !== 1 ||
    !isNonEmpty(v.cloudId) ||
    !isNonEmpty(v.scenarioId) ||
    !isNonEmpty(v.ownerId) ||
    (v.linkMode !== 'TEAMWORK_GRAPH' && v.linkMode !== 'JIRA_REMOTE_LINK_FALLBACK') ||
    !isPosInt(v.generation) ||
    !isNonNegInt(v.seq) ||
    !PHASES.includes(v.phase as (typeof PHASES)[number]) ||
    typeof v.step !== 'string' ||
    !resources ||
    (v.lastError !== undefined && !CAUSES.includes(v.lastError as string))
  ) {
    return undefined;
  }
  const sr = v.seedRequest;
  if (sr !== undefined && !(isObject(sr) && isNonEmpty(sr.requestId) && isNonEmpty(sr.fingerprint))) return undefined;
  const wp = v.workflowProbe;
  if (
    wp !== undefined &&
    !(isObject(wp) && isNonEmpty(wp.transitionId) && isInstant(wp.at) && typeof wp.blocked === 'boolean')
  ) {
    return undefined;
  }
  return v as unknown as ScenarioState;
}

/** Pure decoder for a stored document. READY and RESETTING scenarios must carry a valid ledger. */
export function decodeDoc(v: unknown, cloudId: ID): Read<TenantStoreDoc> {
  if (!isObject(v)) return { ok: false, cause: 'BAD_DATA' };
  const scenario = decodeScenario(v.scenario);
  if (!scenario) return { ok: false, cause: 'BAD_DATA' };
  if (scenario.cloudId !== cloudId) return { ok: false, cause: 'CONFLICT' };
  let ledger: TenantStoreDoc['ledger'] = null;
  if (v.ledger !== null && v.ledger !== undefined) {
    if (!decodeLedger(v.ledger)) return { ok: false, cause: 'BAD_DATA' };
    ledger = v.ledger;
  }
  const needsLedger = scenario.phase === 'READY' || scenario.phase === 'RESETTING';
  if (needsLedger && !ledger) return { ok: false, cause: 'BAD_DATA' };
  return { ok: true, value: { scenario, ledger } };
}

/** Strip `undefined` values so the stored JSON is stable. */
const clean = (doc: TenantStoreDoc): TenantStoreDoc => JSON.parse(JSON.stringify(doc)) as TenantStoreDoc;

export function kvsStore(): Store {
  const load: Store['load'] = async (cloudId) => {
    const key = stateKey(cloudId);
    if (!key) return { ok: false, cause: 'BAD_DATA' };
    try {
      const raw = await kvs.get<unknown>(key);
      if (raw === undefined || raw === null) return { ok: true, value: null };
      const d = decodeDoc(raw, cloudId);
      return d.ok ? { ok: true, value: d.value } : d;
    } catch {
      return { ok: false, cause: 'UPSTREAM' };
    }
  };
  return {
    load,
    async create(cloudId, doc) {
      const key = stateKey(cloudId);
      if (!key) return { ok: false, cause: 'BAD_DATA' };
      try {
        await kvs.set(key, clean(doc), { keyPolicy: 'FAIL_IF_EXISTS' });
        return { ok: true, value: null };
      } catch {
        // FAIL_IF_EXISTS and transport errors both land here; a re-read tells the caller which.
        return { ok: false, cause: 'CONFLICT' };
      }
    },
    async save(cloudId, doc, expected: Fence) {
      const key = stateKey(cloudId);
      if (!key) return { ok: false, cause: 'BAD_DATA' };
      try {
        const current = await load(cloudId);
        if (!current.ok) return current;
        if (!current.value) return { ok: false, cause: 'CONFLICT' };
        const f = fenceOf(current.value);
        if (
          f.generation !== expected.generation ||
          f.seq !== expected.seq ||
          f.phase !== expected.phase ||
          f.step !== expected.step
        ) {
          return { ok: false, cause: 'CONFLICT' };
        }
        await kvs.set(key, clean(doc));
        return { ok: true, value: null };
      } catch {
        return { ok: false, cause: 'UPSTREAM' };
      }
    },
  };
}
