import type { AuditEntry, CustomRule, CustomRuleInput, DocumentRecord, ExtractedDate, RuleCondition, Tier } from '@dot/shared';
import { db } from '../core/db.js';
import { hub } from '../core/hub.js';
import { redact, redactDeep } from '../core/vault.js';
import { json, now, parseJson, truncate, uid } from '../core/util.js';

// ─── Documents ──────────────────────────────────────────────────────────────

interface DocRow {
  id: string;
  profile_id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  path: string;
  source: DocumentRecord['source'];
  status: DocumentRecord['status'];
  title: string | null;
  doc_type: string | null;
  summary: string | null;
  facts: string;
  dates: string;
  text: string | null;
  created_at: number;
  error: string | null;
}

export interface DocFull extends DocumentRecord {
  sha256: string;
  path: string;
  text: string | null;
}

const toDoc = (r: DocRow): DocFull => ({
  id: r.id,
  profileId: r.profile_id,
  name: r.name,
  mime: r.mime,
  size: r.size,
  source: r.source,
  status: r.status,
  title: r.title,
  docType: r.doc_type,
  summary: r.summary,
  facts: parseJson(r.facts, []),
  dates: parseJson<ExtractedDate[]>(r.dates, []),
  createdAt: r.created_at,
  error: r.error,
  sha256: r.sha256,
  path: r.path,
  text: r.text,
});

export const publicDoc = (d: DocFull): DocumentRecord => ({
  id: d.id,
  profileId: d.profileId,
  name: d.name,
  mime: d.mime,
  size: d.size,
  source: d.source,
  status: d.status,
  title: d.title,
  docType: d.docType,
  summary: d.summary,
  facts: d.facts,
  dates: d.dates,
  createdAt: d.createdAt,
  error: d.error,
});

export const docs = {
  insert(d: Omit<DocFull, 'createdAt'>): DocFull {
    const rec: DocFull = { ...d, createdAt: now() };
    db.prepare(
      `INSERT INTO documents (id, profile_id, name, mime, size, sha256, path, source, status, title, doc_type, summary, facts, dates, text, created_at, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rec.id,
      rec.profileId,
      rec.name,
      rec.mime,
      rec.size,
      rec.sha256,
      rec.path,
      rec.source,
      rec.status,
      rec.title,
      rec.docType,
      rec.summary,
      json(rec.facts),
      json(rec.dates),
      rec.text,
      rec.createdAt,
      rec.error,
    );
    hub.send({ type: 'document', document: publicDoc(rec) });
    return rec;
  },
  update(id: string, patch: Partial<DocFull>): DocFull | null {
    const cur = docs.get(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    db.prepare('UPDATE documents SET profile_id=?, path=?, status=?, title=?, doc_type=?, summary=?, facts=?, dates=?, text=?, error=? WHERE id=?').run(
      next.profileId,
      next.path,
      next.status,
      next.title,
      next.docType,
      next.summary,
      json(next.facts),
      json(next.dates),
      next.text,
      next.error,
      id,
    );
    hub.send({ type: 'document', document: publicDoc(next) });
    return next;
  },
  get(id: string): DocFull | null {
    const r = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocRow | undefined;
    return r ? toDoc(r) : null;
  },
  bySha(sha: string, profileId: string): DocFull | null {
    const r = db.prepare('SELECT * FROM documents WHERE sha256 = ? AND profile_id = ?').get(sha, profileId) as DocRow | undefined;
    return r ? toDoc(r) : null;
  },
  list(profiles?: string[] | null, limit = 300): DocFull[] {
    // Filter in SQL: another profile's newer documents must not push this profile's out of the limit.
    if (profiles && !profiles.length) return [];
    const rows = (
      profiles
        ? db
            .prepare(`SELECT * FROM documents WHERE profile_id IN (${profiles.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT ?`)
            .all(...profiles, limit)
        : db.prepare('SELECT * FROM documents ORDER BY created_at DESC LIMIT ?').all(limit)
    ) as DocRow[];
    return rows.map(toDoc);
  },
  remove(id: string): DocFull | null {
    const d = docs.get(id);
    if (!d) return null;
    db.prepare('DELETE FROM documents WHERE id = ?').run(id);
    hub.send({ type: 'document.removed', id });
    return d;
  },
};

// ─── Custom rules (Tier 2) ──────────────────────────────────────────────────

interface RuleRow {
  id: string;
  profile_id: string | null;
  name: string;
  description: string;
  enabled: number;
  tools: string;
  conditions: string;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  use_count: number;
}

const toRule = (r: RuleRow): CustomRule => ({
  id: r.id,
  profileId: r.profile_id,
  name: r.name,
  description: r.description,
  enabled: !!r.enabled,
  tools: parseJson<string[]>(r.tools, []),
  conditions: parseJson<RuleCondition[]>(r.conditions, []),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastUsedAt: r.last_used_at,
  useCount: r.use_count,
});

export const rules = {
  list(): CustomRule[] {
    return (db.prepare('SELECT * FROM rules ORDER BY created_at').all() as RuleRow[]).map(toRule);
  },
  get(id: string): CustomRule | null {
    const r = db.prepare('SELECT * FROM rules WHERE id = ?').get(id) as RuleRow | undefined;
    return r ? toRule(r) : null;
  },
  create(input: CustomRuleInput): CustomRule {
    const ts = now();
    const rule: CustomRule = {
      id: uid('rul'),
      profileId: input.profileId ?? null,
      name: input.name.trim() || 'Untitled rule',
      description: input.description ?? '',
      enabled: input.enabled ?? true,
      tools: input.tools ?? [],
      conditions: input.conditions ?? [],
      createdAt: ts,
      updatedAt: ts,
      lastUsedAt: null,
      useCount: 0,
    };
    db.prepare(
      'INSERT INTO rules (id, profile_id, name, description, enabled, tools, conditions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(rule.id, rule.profileId, rule.name, rule.description, rule.enabled ? 1 : 0, json(rule.tools), json(rule.conditions), ts, ts);
    hub.send({ type: 'rule', rule });
    return rule;
  },
  update(id: string, patch: Partial<CustomRuleInput>): CustomRule | null {
    const cur = rules.get(id);
    if (!cur) return null;
    const next: CustomRule = {
      ...cur,
      ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      updatedAt: now(),
    } as CustomRule;
    db.prepare('UPDATE rules SET profile_id=?, name=?, description=?, enabled=?, tools=?, conditions=?, updated_at=? WHERE id=?').run(
      next.profileId,
      next.name,
      next.description,
      next.enabled ? 1 : 0,
      json(next.tools),
      json(next.conditions),
      next.updatedAt,
      id,
    );
    hub.send({ type: 'rule', rule: next });
    return next;
  },
  remove(id: string): boolean {
    const r = db.prepare('DELETE FROM rules WHERE id = ?').run(id);
    if (r.changes) hub.send({ type: 'rule.removed', id });
    return r.changes > 0;
  },
  touch(id: string) {
    db.prepare('UPDATE rules SET use_count = use_count + 1, last_used_at = ? WHERE id = ?').run(now(), id);
    const r = rules.get(id);
    if (r) hub.send({ type: 'rule', rule: r });
  },
};

// ─── Audit log ──────────────────────────────────────────────────────────────

export function audit(e: Omit<AuditEntry, 'id' | 'ts'>) {
  db.prepare('INSERT INTO audit_log (ts, task_id, profile_id, tool, tier, decision, rule_id, args, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    now(),
    e.taskId,
    e.profileId,
    e.tool,
    e.tier,
    e.decision,
    e.ruleId,
    json(redactDeep(e.args)),
    e.result ? truncate(redact(e.result), 2000) : null,
  );
}

export function auditEntries(limit = 200): AuditEntry[] {
  return (
    db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) as Array<{
      id: number;
      ts: number;
      task_id: string | null;
      profile_id: string | null;
      tool: string;
      tier: Tier;
      decision: AuditEntry['decision'];
      rule_id: string | null;
      args: string | null;
      result: string | null;
    }>
  ).map((r) => ({
    id: r.id,
    ts: r.ts,
    taskId: r.task_id,
    profileId: r.profile_id,
    tool: r.tool,
    tier: r.tier,
    decision: r.decision,
    ruleId: r.rule_id,
    args: parseJson(r.args, null),
    result: r.result,
  }));
}

// ─── Observations / dedupe ──────────────────────────────────────────────────

export interface Observation {
  id: string;
  profileId: string;
  source: string;
  kind: string;
  title: string;
  body: string | null;
  data: unknown;
  urgency: 'low' | 'normal' | 'high';
  createdAt: number;
}

/** Returns true the first time a key is seen. */
export function markSeen(key: string, profileId: string | null, kind: string, data?: unknown): boolean {
  const r = db.prepare('INSERT OR IGNORE INTO seen (key, profile_id, kind, first_seen, data) VALUES (?, ?, ?, ?, ?)').run(key, profileId, kind, now(), json(data ?? null));
  return r.changes > 0;
}

export function wasSeen(key: string): boolean {
  return !!db.prepare('SELECT 1 FROM seen WHERE key = ?').get(key);
}

export function addObservation(o: Omit<Observation, 'id' | 'createdAt'>): Observation {
  const obs: Observation = { ...o, id: uid('obs'), createdAt: now() };
  db.prepare('INSERT INTO observations (id, profile_id, source, kind, title, body, data, urgency, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    obs.id,
    obs.profileId,
    obs.source,
    obs.kind,
    redact(obs.title),
    obs.body ? redact(obs.body) : null,
    json(redactDeep(obs.data)),
    obs.urgency,
    obs.createdAt,
  );
  hub.emit('observation', obs);
  return obs;
}

/** Put items a failed triage took back in the queue, unless they are a day old (so one that always fails can't loop). */
export function releaseObservations(ids: string[]) {
  const stmt = db.prepare('UPDATE observations SET processed_at = NULL WHERE id = ? AND created_at > ?');
  const since = now() - 86400_000;
  db.transaction(() => ids.forEach((id) => stmt.run(id, since)))();
}

export function takeObservations(profileId: string, limit = 40): Observation[] {
  const rows = db
    .prepare('SELECT * FROM observations WHERE profile_id = ? AND processed_at IS NULL ORDER BY created_at LIMIT ?')
    .all(profileId, limit) as Array<{
    id: string;
    profile_id: string;
    source: string;
    kind: string;
    title: string;
    body: string | null;
    data: string;
    urgency: Observation['urgency'];
    created_at: number;
  }>;
  const ts = now();
  const mark = db.prepare('UPDATE observations SET processed_at = ? WHERE id = ?');
  db.transaction(() => rows.forEach((r) => mark.run(ts, r.id)))();
  return rows.map((r) => ({
    id: r.id,
    profileId: r.profile_id,
    source: r.source,
    kind: r.kind,
    title: r.title,
    body: r.body,
    data: parseJson(r.data, null),
    urgency: r.urgency,
    createdAt: r.created_at,
  }));
}

export function pendingObservationCount(profileId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM observations WHERE profile_id = ? AND processed_at IS NULL').get(profileId) as { n: number }).n;
}

// ─── Calendar cache ─────────────────────────────────────────────────────────

export interface CachedEvent {
  id: string;
  accountId: string;
  profileId: string;
  calendar: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  /** Shown as busy (not "free"/transparent). Kept in the row's data column. */
  busy?: boolean;
}

export function replaceCalendarCache(accountId: string, profileId: string, events: CachedEvent[]) {
  db.transaction(() => {
    db.prepare('DELETE FROM calendar_cache WHERE account_id = ?').run(accountId);
    const ins = db.prepare(
      'INSERT OR REPLACE INTO calendar_cache (id, account_id, profile_id, calendar, title, start_ts, end_ts, all_day, data, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const e of events)
      ins.run(`${accountId}:${e.id}`, accountId, profileId, e.calendar, e.title, e.start, e.end, e.allDay ? 1 : 0, JSON.stringify({ busy: e.busy !== false }), now());
  })();
}

export function cachedEvents(from: number, to: number): CachedEvent[] {
  return (
    db.prepare('SELECT * FROM calendar_cache WHERE end_ts > ? AND start_ts < ? ORDER BY start_ts').all(from, to) as Array<{
      id: string;
      account_id: string;
      profile_id: string;
      calendar: string;
      title: string;
      start_ts: number;
      end_ts: number;
      all_day: number;
      data: string | null;
    }>
  ).map((r) => ({
    id: r.id,
    accountId: r.account_id,
    profileId: r.profile_id,
    calendar: r.calendar,
    title: r.title,
    start: r.start_ts,
    end: r.end_ts,
    allDay: !!r.all_day,
    busy: (() => {
      try {
        return r.data ? (JSON.parse(r.data) as { busy?: boolean }).busy !== false : true;
      } catch {
        return true;
      }
    })(),
  }));
}
