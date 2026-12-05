import type { Approval, ApprovalKind } from '@dot/shared';
import { db } from '../core/db.js';
import { hub } from '../core/hub.js';
import { redactDeep } from '../core/vault.js';
import { json, now, parseJson, uid } from '../core/util.js';

interface ApprovalRow {
  id: string;
  task_id: string | null;
  profile_id: string | null;
  tool: string;
  kind: ApprovalKind;
  title: string;
  summary: string;
  reason: string;
  payload: string;
  editable: string;
  status: Approval['status'];
  created_at: number;
  decided_at: number | null;
  decided_via: Approval['decidedVia'];
  note: string | null;
  tool_call_id: string | null;
  args: string;
  activity_id: string | null;
  telegram_message_id: number | null;
}

export interface ApprovalRecord extends Approval {
  toolCallId: string | null;
  args: Record<string, unknown>;
  activityId: string | null;
  telegramMessageId: number | null;
}

const toRecord = (r: ApprovalRow): ApprovalRecord => ({
  id: r.id,
  taskId: r.task_id,
  profileId: r.profile_id,
  tool: r.tool,
  kind: r.kind,
  title: r.title,
  summary: r.summary,
  reason: r.reason,
  payload: parseJson<Record<string, unknown>>(r.payload, {}),
  editableFields: parseJson<string[]>(r.editable, []),
  status: r.status,
  createdAt: r.created_at,
  decidedAt: r.decided_at,
  decidedVia: r.decided_via,
  note: r.note,
  toolCallId: r.tool_call_id,
  args: parseJson<Record<string, unknown>>(r.args, {}),
  activityId: r.activity_id,
  telegramMessageId: r.telegram_message_id,
});

export const publicApproval = (a: ApprovalRecord): Approval => ({
  id: a.id,
  taskId: a.taskId,
  profileId: a.profileId,
  tool: a.tool,
  kind: a.kind,
  title: a.title,
  summary: a.summary,
  reason: a.reason,
  payload: redactDeep(a.payload),
  editableFields: a.editableFields,
  status: a.status,
  createdAt: a.createdAt,
  decidedAt: a.decidedAt,
  decidedVia: a.decidedVia,
  note: a.note,
});

export function createApproval(a: Omit<ApprovalRecord, 'id' | 'status' | 'createdAt' | 'decidedAt' | 'decidedVia' | 'note' | 'telegramMessageId'>): ApprovalRecord {
  const rec: ApprovalRecord = {
    ...a,
    id: uid('apr'),
    status: 'pending',
    createdAt: now(),
    decidedAt: null,
    decidedVia: null,
    note: null,
    telegramMessageId: null,
  };
  db.prepare(
    `INSERT INTO approvals (id, task_id, profile_id, tool, kind, title, summary, reason, payload, editable, status, created_at, tool_call_id, args, activity_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    rec.id,
    rec.taskId,
    rec.profileId,
    rec.tool,
    rec.kind,
    rec.title,
    rec.summary,
    rec.reason,
    json(redactDeep(rec.payload)),
    json(rec.editableFields),
    rec.status,
    rec.createdAt,
    rec.toolCallId,
    // What runs is what the card showed: a secret in the arguments is stored (and later run) redacted, like the payload.
    json(redactDeep(rec.args)),
    rec.activityId,
  );
  hub.send({ type: 'approval', approval: publicApproval(rec) });
  hub.emit('approval.created', { ...rec, payload: redactDeep(rec.payload), args: redactDeep(rec.args) });
  return rec;
}

export function getApproval(id: string): ApprovalRecord | null {
  const r = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
  return r ? toRecord(r) : null;
}

export function saveApproval(a: ApprovalRecord) {
  db.prepare(
    'UPDATE approvals SET status=?, payload=?, decided_at=?, decided_via=?, note=?, args=?, telegram_message_id=? WHERE id=?',
  ).run(a.status, json(redactDeep(a.payload)), a.decidedAt, a.decidedVia, a.note, json(redactDeep(a.args)), a.telegramMessageId, a.id);
  hub.send({ type: 'approval', approval: publicApproval(a) });
}

export function listApprovals(limit = 100): ApprovalRecord[] {
  return (
    db
      .prepare("SELECT * FROM approvals ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT ?")
      .all(limit) as ApprovalRow[]
  ).map(toRecord);
}

export function pendingApprovals(): ApprovalRecord[] {
  return (db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at").all() as ApprovalRow[]).map(toRecord);
}

export function cancelApprovalsForTask(taskId: string) {
  for (const a of pendingApprovals().filter((x) => x.taskId === taskId)) {
    a.status = 'cancelled';
    a.decidedAt = now();
    saveApproval(a);
    hub.emit('approval.decided', a);
  }
}
