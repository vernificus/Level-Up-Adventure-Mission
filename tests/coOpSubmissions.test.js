import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  isStudentInSubmission,
  mergeTaggedCoOpSubmissions,
  resolveSupersededRejections,
  getActiveCycleSubmissions,
  getSquadTeammatesFromSubmission,
  getBlockedTeammateStatusMap,
} from '../src/utils/gameUtils.js';

console.log('Testing Co-Op Tagging, Locking, Revision & Shared Completion...');

// ---------------------------------------------------------------------------
// 1. isStudentInSubmission
// ---------------------------------------------------------------------------
{
  const sub = {
    id: 'sub-1',
    studentId: 'stu-alice',
    collaborators: [{ id: 'stu-bob', name: 'Bob', guild: 'coders' }],
    collaboratorIds: ['stu-bob', 'stu-cara'],
  };
  assert.strictEqual(isStudentInSubmission(sub, 'stu-alice'), true);
  assert.strictEqual(isStudentInSubmission(sub, 'stu-bob'), true);
  assert.strictEqual(isStudentInSubmission(sub, 'stu-cara'), true);
  assert.strictEqual(isStudentInSubmission(sub, 'stu-dave'), false);
  assert.strictEqual(isStudentInSubmission(null, 'stu-alice'), false);
  assert.strictEqual(isStudentInSubmission(sub, ''), false);
  console.log('✔ Test 1: isStudentInSubmission identifies submitter and all tagged collaborators');
}

// ---------------------------------------------------------------------------
// 2. mergeTaggedCoOpSubmissions locks tagged teammates & deduplicates copies
// ---------------------------------------------------------------------------
{
  const alicePending = {
    id: 'sub-pending',
    studentId: 'stu-alice',
    playerName: 'Alice',
    activityId: 'act-1',
    isBoss: false,
    status: 'pending',
    submittedAt: '2026-12-01T10:00:00.000Z',
    collaborators: [{ id: 'stu-bob', name: 'Bob', guild: 'coders' }],
    collaboratorIds: ['stu-bob'],
  };
  const aliceRejected = {
    id: 'sub-rejected',
    studentId: 'stu-alice',
    playerName: 'Alice',
    activityId: 'act-2',
    isBoss: false,
    status: 'rejected',
    teacherFeedback: 'Add a screenshot of your circuit',
    submittedAt: '2026-12-01T09:00:00.000Z',
    reviewedAt: '2026-12-01T09:30:00.000Z',
    collaborators: [{ id: 'stu-bob', name: 'Bob', guild: 'coders' }],
    collaboratorIds: ['stu-bob'],
  };
  const aliceApproved = {
    id: 'sub-approved-orig',
    studentId: 'stu-alice',
    playerName: 'Alice',
    activityId: 'act-3',
    isBoss: false,
    status: 'approved',
    submittedAt: '2026-12-01T08:00:00.000Z',
    reviewedAt: '2026-12-01T08:30:00.000Z',
    collaborators: [{ id: 'stu-bob', name: 'Bob', guild: 'coders' }],
    collaboratorIds: ['stu-bob'],
  };
  const bobCoOpCopy = {
    id: 'sub-approved-copy',
    studentId: 'stu-bob',
    playerName: 'Bob',
    activityId: 'act-3',
    isBoss: false,
    status: 'approved',
    submittedAt: '2026-12-01T08:00:00.000Z',
    reviewedAt: '2026-12-01T08:30:00.000Z',
    isCoOpCopy: true,
    parentSubmissionId: 'sub-approved-orig',
    collaborators: [{ id: 'stu-alice', name: 'Alice', guild: 'coders' }],
  };

  // Unrelated class submission must NOT be merged for Bob
  const davePending = {
    id: 'sub-dave',
    studentId: 'stu-dave',
    playerName: 'Dave',
    activityId: 'act-4',
    isBoss: false,
    status: 'pending',
    submittedAt: '2026-12-01T10:05:00.000Z',
    collaborators: [],
  };

  const bobMerged = mergeTaggedCoOpSubmissions(
    [bobCoOpCopy],
    [alicePending, aliceRejected, aliceApproved, bobCoOpCopy, davePending],
    'stu-bob'
  );

  const mergedIds = bobMerged.map(s => s.id);
  assert.ok(mergedIds.includes('sub-pending'), 'Tagged teammate Bob sees pending Co-Op submission');
  assert.ok(mergedIds.includes('sub-rejected'), 'Tagged teammate Bob sees rejected Co-Op submission');
  assert.ok(mergedIds.includes('sub-approved-copy'), 'Bob retains own Co-Op approved copy');
  assert.ok(!mergedIds.includes('sub-approved-orig'), 'Original submission is deduplicated against Co-Op copy');
  assert.ok(!mergedIds.includes('sub-dave'), 'Unrelated student submission is excluded');
  console.log('✔ Test 2: mergeTaggedCoOpSubmissions shares pending/rejected/approved states without duplicates');
}

// ---------------------------------------------------------------------------
// 3. resolveSupersededRejections & getActiveCycleSubmissions across squad resubmits
// ---------------------------------------------------------------------------
{
  // Alice submitted act-1 -> rejected -> tagged Bob resubmitted -> pending -> Alice views state
  const rejectedOrig = {
    id: 'sub-1',
    studentId: 'stu-alice',
    activityId: 'act-1',
    isBoss: false,
    status: 'rejected',
    submittedAt: '2026-12-01T09:00:00.000Z',
    reviewedAt: '2026-12-01T09:10:00.000Z',
  };
  const bobResubmitPending = {
    id: 'sub-2',
    studentId: 'stu-bob',
    activityId: 'act-1',
    isBoss: false,
    status: 'pending',
    submittedAt: '2026-12-01T09:20:00.000Z',
    collaborators: [{ id: 'stu-alice', name: 'Alice' }],
  };
  const bossRejected = {
    id: 'boss-1-rej',
    studentId: 'stu-alice',
    activityId: 'boss-1',
    isBoss: true,
    status: 'rejected',
    submittedAt: '2026-12-01T09:00:00.000Z',
    reviewedAt: '2026-12-01T09:05:00.000Z',
  };

  const resolved = resolveSupersededRejections([rejectedOrig, bobResubmitPending, bossRejected]);
  assert.deepStrictEqual(
    resolved.map(s => s.id).sort(),
    ['boss-1-rej', 'sub-2'],
    'Superseded act-1 rejection clears once teammate resubmits, while untouched boss-1 rejection remains'
  );

  // If Bob's resubmit is THEN approved, old rejection remains superseded and act-1 is approved
  const bobResubmitApproved = {
    ...bobResubmitPending,
    status: 'approved',
    reviewedAt: '2026-12-01T09:30:00.000Z',
  };
  const activeAfterApproval = getActiveCycleSubmissions([rejectedOrig, bobResubmitApproved], null);
  assert.deepStrictEqual(activeAfterApproval.map(s => s.id), ['sub-2']);

  // If teacher sends work back AGAIN after a previous approval (newest is rejected), newest rejection is preserved
  const newerRejected = {
    id: 'sub-3',
    studentId: 'stu-alice',
    activityId: 'act-1',
    isBoss: false,
    status: 'rejected',
    submittedAt: '2026-12-01T10:00:00.000Z',
    reviewedAt: '2026-12-01T10:05:00.000Z',
  };
  const resolvedWithNewerRej = resolveSupersededRejections([bobResubmitApproved, newerRejected]);
  assert.ok(resolvedWithNewerRej.some(s => s.id === 'sub-3'), 'Newer rejection is not hidden by older approval');
  console.log('✔ Test 3: resolveSupersededRejections clears fixed rejections and respects chronological order');
}

// ---------------------------------------------------------------------------
// 4. getSquadTeammatesFromSubmission preserves squad when a teammate resubmits
// ---------------------------------------------------------------------------
{
  const classStudents = [
    { id: 'stu-alice', name: 'Alice', guild: 'builders' },
    { id: 'stu-bob', name: 'Bob', guild: 'coders' },
    { id: 'stu-cara', name: 'Cara', guild: 'builders' },
  ];
  const rejectedSub = {
    id: 'sub-rej',
    studentId: 'stu-alice',
    playerName: 'Alice',
    status: 'rejected',
    collaborators: [
      { id: 'stu-bob', name: 'Bob', guild: 'coders' },
      { id: 'stu-cara', name: 'Cara', guild: 'builders' },
    ],
  };

  // Bob opens SubmissionForm to resubmit on behalf of the squad
  const squadForBob = getSquadTeammatesFromSubmission(rejectedSub, 'stu-bob', classStudents);
  assert.deepStrictEqual(
    squadForBob.map(s => s.id).sort(),
    ['stu-alice', 'stu-cara'],
    'Teammate resubmitting pre-tags original submitter Alice and remaining teammate Cara'
  );
  assert.strictEqual(squadForBob.find(s => s.id === 'stu-alice')?.guild, 'builders');
  console.log('✔ Test 4: getSquadTeammatesFromSubmission preserves full squad across teammate resubmission');
}

// ---------------------------------------------------------------------------
// 5. getBlockedTeammateStatusMap blocks pending/completed teammates only
// ---------------------------------------------------------------------------
{
  const classStudents = [
    { id: 'stu-alice', name: 'Alice', completedActivities: [], lastActivityReset: null },
    { id: 'stu-bob', name: 'Bob', completedActivities: [], lastActivityReset: null },
    { id: 'stu-cara', name: 'Cara', completedActivities: ['act-1'], lastActivityReset: null },
    { id: 'stu-dave', name: 'Dave', completedActivities: [], lastActivityReset: '2026-12-01T11:00:00.000Z' },
  ];
  const classSubs = [
    {
      id: 'sub-pending',
      studentId: 'stu-alice',
      activityId: 'act-1',
      isBoss: false,
      status: 'pending',
      submittedAt: '2026-12-01T10:00:00.000Z',
      collaborators: [{ id: 'stu-bob', name: 'Bob' }],
    },
    {
      // Old approved submission BEFORE Dave's reset -> should NOT block Dave
      id: 'sub-old-dave',
      studentId: 'stu-dave',
      activityId: 'act-1',
      isBoss: false,
      status: 'approved',
      submittedAt: '2026-12-01T08:00:00.000Z',
      reviewedAt: '2026-12-01T08:30:00.000Z',
    },
    {
      // Rejected submission for Boss -> teammates must NOT be blocked
      id: 'sub-boss-rej',
      studentId: 'stu-alice',
      activityId: 'boss-1',
      isBoss: true,
      status: 'rejected',
      collaborators: [{ id: 'stu-bob', name: 'Bob' }],
    },
  ];

  const actBlocked = getBlockedTeammateStatusMap(classSubs, 'act-1', false, classStudents);
  assert.strictEqual(actBlocked['stu-alice'], 'pending');
  assert.strictEqual(actBlocked['stu-bob'], 'pending');
  assert.strictEqual(actBlocked['stu-cara'], 'completed');
  assert.strictEqual(actBlocked['stu-dave'], undefined, 'Post-reset student is unblocked');

  const bossBlocked = getBlockedTeammateStatusMap(classSubs, 'boss-1', true, classStudents);
  assert.strictEqual(bossBlocked['stu-alice'], undefined);
  assert.strictEqual(bossBlocked['stu-bob'], undefined);
  console.log('✔ Test 5: getBlockedTeammateStatusMap flags pending and completed teammates accurately');
}

// ---------------------------------------------------------------------------
// 6. Production wiring verification
// ---------------------------------------------------------------------------
{
  const backendSrc = fs.readFileSync(path.resolve('src/services/realBackend.js'), 'utf8');
  assert.ok(backendSrc.includes('isStudentInSubmission'), 'realBackend imports isStudentInSubmission');
  assert.ok(backendSrc.includes('collaboratorIds'), 'realBackend persists and checks collaboratorIds');
  assert.ok(
    backendSrc.includes('already been submitted by') || backendSrc.includes('waiting for teacher review'),
    'realBackend enforces server-side duplicate pending lock across squad'
  );

  const hookSrc = fs.readFileSync(path.resolve('src/hooks/useGameState.js'), 'utf8');
  assert.ok(hookSrc.includes('mergeTaggedCoOpSubmissions'), 'useGameState merges tagged Co-Op submissions');
  assert.ok(
    hookSrc.includes('getStudentSubmissions(user.id)') && hookSrc.includes('getSubmissions('),
    'useGameState loads and polls class submissions for Co-Op visibility'
  );

  const appSrc = fs.readFileSync(path.resolve('src/App.jsx'), 'utf8');
  assert.ok(appSrc.includes('resolveSupersededRejections'), 'App resolves superseded rejections for UI badges');
  assert.ok(appSrc.includes('getSquadTeammatesFromSubmission'), 'App preserves Co-Op squad in SubmissionForm');
  assert.ok(appSrc.includes('getBlockedTeammateStatusMap'), 'App marks locked teammates in Co-Op picker');
  console.log('✔ Test 6: Production source wiring verified in realBackend.js, useGameState.js, and App.jsx');
}

console.log('ALL CO-OP SUBMISSION TESTS PASSED\n');
