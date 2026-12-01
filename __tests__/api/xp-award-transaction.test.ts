/**
 * Regression tests for #324: the XP award must commit or roll back together
 * with the approval that earns it.
 *
 * The real updateUserXpAndSkills runs here against an in-memory database that
 * supports rollback. When the XP write fails, the approval (assignment status,
 * completion record) has to be undone too. Before the fix the approval was
 * already committed, so the adventurer kept a completed quest with no XP and
 * every retry was answered with 409 "already processed".
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;

const db: {
  user: Row;
  profile: Row;
  submission: Row;
  assignment: Row;
  quest: Row;
  completions: Row[];
  transactions: Row[];
  notifications: Row[];
} = {
  user: {},
  profile: {},
  submission: {},
  assignment: {},
  quest: {},
  completions: [],
  transactions: [],
  notifications: [],
};
// Failure injection lives outside `db` so a rollback does not reset it.
const control = { failXpWrite: false };

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      return Object.entries(cond).every(([op, val]) => {
        if (op === 'not') return row[key] !== val;
        if (op === 'notIn') return !(val as unknown[]).includes(row[key]);
        if (op === 'in') return (val as unknown[]).includes(row[key]);
        if (op === 'equals') return row[key] === val;
        throw new Error(`fake db: unsupported operator ${op}`);
      });
    }
    return row[key] === cond;
  });
}

function applyData(row: Row, data: Row) {
  for (const [key, val] of Object.entries(data)) {
    if (val && typeof val === 'object' && !(val instanceof Date) && 'increment' in val) {
      row[key] = (row[key] ?? 0) + (val as Row).increment;
    } else if (val !== undefined) {
      row[key] = val;
    }
  }
}

const client: Row = {
  questSubmission: {
    findUnique: async () => ({
      ...db.submission,
      assignment: { ...db.assignment, quest: { companyId: 'company-1' } },
    }),
    findUniqueOrThrow: async () => ({ ...db.submission }),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      if (!matches(db.submission, where)) return { count: 0 };
      applyData(db.submission, data);
      return { count: 1 };
    },
    update: async ({ data }: { data: Row }) => {
      applyData(db.submission, data);
      return { ...db.submission };
    },
  },
  questAssignment: {
    findUnique: async () => ({
      ...db.assignment,
      quest: { ...db.quest, companyId: 'company-1' },
      user: { id: db.assignment.userId },
      submissions: [{ ...db.submission }],
    }),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      if (!matches(db.assignment, where)) return { count: 0 };
      applyData(db.assignment, data);
      return { count: 1 };
    },
    update: async ({ data }: { data: Row }) => {
      applyData(db.assignment, data);
      return { ...db.assignment };
    },
    count: async ({ where }: { where: Row }) => (matches(db.assignment, where) ? 1 : 0),
  },
  quest: { findUnique: async () => ({ ...db.quest }) },
  questCompletion: {
    upsert: async ({ create }: { create: Row }) => {
      if (!db.completions.some((c) => c.questId === create.questId && c.userId === create.userId)) {
        db.completions.push(create);
      }
      return create;
    },
    count: async () => db.completions.length,
  },
  dailyUpdate: { count: async () => 0 },
  bootcampLink: { findUnique: async () => null, update: async () => ({}) },
  transaction: {
    create: async ({ data }: { data: Row }) => {
      db.transactions.push(data);
      return data;
    },
  },
  user: {
    findUnique: async () => ({ ...db.user }),
    update: async ({ data }: { data: Row }) => {
      if (control.failXpWrite) throw new Error('connection terminated unexpectedly');
      applyData(db.user, data);
      return { ...db.user };
    },
  },
  adventurerProfile: {
    findUnique: async () => ({ ...db.profile }),
    update: async ({ data }: { data: Row }) => {
      applyData(db.profile, data);
      return { ...db.profile };
    },
  },
  notification: {
    create: async ({ data }: { data: Row }) => {
      db.notifications.push(data);
      return data;
    },
  },
};

// Like a database transaction: take a copy up front, put it back if the callback throws.
client.$transaction = async (fn: (tx: Row) => Promise<unknown>) => {
  const before = structuredClone(db);
  try {
    return await fn(client);
  } catch (err) {
    Object.assign(db, before);
    throw err;
  }
};

jest.mock('@/lib/db', () => ({ prisma: client }));
jest.mock('@/lib/api-auth', () => {
  const admin = { id: 'admin-1', role: 'admin' };
  return { requireAuth: async () => admin, getAuthUser: async () => admin };
});
jest.mock('@/lib/quest-lifecycle', () => ({ syncQuestLifecycleStatus: async () => undefined }));
jest.mock('@/lib/activity-logger', () => ({ logActivity: async () => undefined }));
jest.mock('@/lib/streak-utils', () => ({ updateStreak: async () => undefined }));
jest.mock('@/lib/achievement-checker', () => ({ checkAchievements: async () => undefined }));
jest.mock('@/lib/guild-score', () => ({ recalculateGuildScore: async () => undefined }));
jest.mock('@/lib/referral-utils', () => ({ processReferralMilestone: async () => undefined }));

function resetState(assignmentStatus: string) {
  db.user = { id: 'u1', xp: 0, level: 1, rank: 'F', skillPoints: 0 };
  db.profile = { userId: 'u1', streakMultiplier: 1.0, totalQuestsCompleted: 0, questCompletionRate: 0 };
  db.submission = { id: 's1', assignmentId: 'a1', status: 'pending', reviewNotes: null };
  db.assignment = {
    id: 'a1',
    questId: 'q1',
    userId: 'u1',
    status: assignmentStatus,
    startedAt: new Date(),
    assignedAt: new Date(),
  };
  db.quest = {
    id: 'q1',
    title: 'Real quest',
    track: 'FRONTEND',
    source: 'COMPANY',
    xpReward: 100,
    skillPointsReward: 5,
    monetaryReward: 1000,
  };
  db.completions = [];
  db.transactions = [];
  db.notifications = [];
  control.failXpWrite = false;
}

function jsonRequest(method: string, body: unknown) {
  return new NextRequest('http://localhost:3000/api/test', {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

const routes: Array<{ name: string; startStatus: string; call: () => Promise<Response> }> = [
  {
    name: 'PUT /api/quests/submissions',
    startStatus: 'submitted',
    call: async () => {
      const { PUT } = await import('@/app/api/quests/submissions/route');
      return PUT(jsonRequest('PUT', { submissionId: 's1', status: 'approved', quality_score: 90 }));
    },
  },
  {
    name: 'POST /api/qa/reviews',
    startStatus: 'submitted',
    call: async () => {
      const { POST } = await import('@/app/api/qa/reviews/route');
      return POST(jsonRequest('POST', { submissionId: 's1', status: 'approved', quality_score: 90 }));
    },
  },
  {
    name: 'PATCH /api/admin/qa-queue/[assignmentId]',
    startStatus: 'pending_admin_review',
    call: async () => {
      const { PATCH } = await import('@/app/api/admin/qa-queue/[assignmentId]/route');
      return PATCH(jsonRequest('PATCH', { action: 'approve' }), {
        params: Promise.resolve({ assignmentId: 'a1' }),
      });
    },
  },
];

describe.each(routes)('XP award is part of the approval transaction: $name', ({ startStatus, call }) => {
  beforeEach(() => {
    resetState(startStatus);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('awards XP and skill points on the normal approval path', async () => {
    const res = await call();

    expect(res.status).toBe(200);
    expect(db.assignment.status).toBe('completed');
    expect(db.completions).toHaveLength(1);
    expect(db.user.xp).toBe(100);
    expect(db.user.level).toBe(2);
    expect(db.user.skillPoints).toBe(5);
    expect(db.profile.totalQuestsCompleted).toBe(1);
  });

  it('undoes the approval when the XP write fails', async () => {
    control.failXpWrite = true;

    const res = await call();

    expect(res.status).toBe(500);
    expect(db.assignment.status).toBe(startStatus);
    expect(db.submission.status).toBe('pending');
    expect(db.completions).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
    expect(db.user.xp).toBe(0);
  });

  it('awards the XP when the same approval is retried after a failed XP write', async () => {
    control.failXpWrite = true;
    await call();
    control.failXpWrite = false;

    const retry = await call();

    expect(retry.status).toBe(200);
    expect(db.assignment.status).toBe('completed');
    expect(db.completions).toHaveLength(1);
    expect(db.user.xp).toBe(100);
  });
});
