import fs from 'fs';
import path from 'path';
import { getOrionStage } from '../config/environmentGuard';

const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, '../../logs');
const STABILITY_FILE = path.join(LOG_DIR, 'stability_events.jsonl');

export type StabilityEventType =
  | 'worker.started'
  | 'worker.stopped'
  | 'worker.cycle'
  | 'worker.error'
  | 'worker.stalled'
  | 'worker.recovered'
  | 'worker.duplicate_blocked'
  | 'worker.lock_lost'
  | 'worker.lock_reacquired'
  | 'api.down'
  | 'api.recovered'
  | 'order.opened'
  | 'order.closed'
  | 'order.failed'
  | 'order.uncertain'
  | 'reconcile.run'
  | 'backup.ok'
  | 'backup.failed'
  | 'backup.remote_ok'
  | 'backup.remote_failed'
  | 'mt5.auth_rejected'
  | 'ops.alert';

export interface StabilityEvent {
  ts: string;
  stage: string;
  type: StabilityEventType;
  ok: boolean;
  message: string;
  meta?: Record<string, unknown>;
}

export interface StabilitySummary {
  file: string;
  totalEvents: number;
  firstEventAt: string | null;
  lastEventAt: string | null;
  durationHours: number;
  countsByType: Record<string, number>;
  errorEvents: number;
  stalledEvents: number;
  duplicateWorkersBlocked: number;
  backupsOk: number;
  backupsFailed: number;
  uncertainOrders: number;
  lastEvents: StabilityEvent[];
}

export function recordStabilityEvent(
  input: Omit<StabilityEvent, 'ts' | 'stage'>,
  filePath = STABILITY_FILE
): StabilityEvent {
  const evt: StabilityEvent = {
    ts: new Date().toISOString(),
    stage: getOrionStage(),
    ...input,
  };
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.appendFileSync(filePath, JSON.stringify(evt) + '\n', 'utf-8');
  } catch {
    /* never crash trading loop if log disk is transiently busy */
  }
  return evt;
}

export function summarizeStabilityLog(filePath = STABILITY_FILE): StabilitySummary {
  const countsByType: Record<string, number> = {};
  if (!fs.existsSync(filePath)) {
    return {
      file: filePath,
      totalEvents: 0,
      firstEventAt: null,
      lastEventAt: null,
      durationHours: 0,
      countsByType,
      errorEvents: 0,
      stalledEvents: 0,
      duplicateWorkersBlocked: 0,
      backupsOk: 0,
      backupsFailed: 0,
      uncertainOrders: 0,
      lastEvents: [],
    };
  }

  const lines = fs
    .readFileSync(filePath, 'utf-8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  const events: StabilityEvent[] = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as StabilityEvent);
    } catch {
      /* ignore partial line */
    }
  }

  let errorEvents = 0;
  let stalledEvents = 0;
  let duplicateWorkersBlocked = 0;
  let backupsOk = 0;
  let backupsFailed = 0;
  let uncertainOrders = 0;

  for (const e of events) {
    countsByType[e.type] = (countsByType[e.type] || 0) + 1;
    if (!e.ok || e.type === 'worker.error') errorEvents++;
    if (e.type === 'worker.stalled') stalledEvents++;
    if (e.type === 'worker.duplicate_blocked') duplicateWorkersBlocked++;
    if (e.type === 'backup.ok') backupsOk++;
    if (e.type === 'backup.failed') backupsFailed++;
    if (e.type === 'order.uncertain') uncertainOrders++;
  }

  const firstEventAt = events[0]?.ts ?? null;
  const lastEventAt = events[events.length - 1]?.ts ?? null;
  const durationHours =
    firstEventAt && lastEventAt
      ? Math.round(((new Date(lastEventAt).getTime() - new Date(firstEventAt).getTime()) / 3_600_000) * 100) / 100
      : 0;

  return {
    file: filePath,
    totalEvents: events.length,
    firstEventAt,
    lastEventAt,
    durationHours,
    countsByType,
    errorEvents,
    stalledEvents,
    duplicateWorkersBlocked,
    backupsOk,
    backupsFailed,
    uncertainOrders,
    lastEvents: events.slice(-25).reverse(),
  };
}
