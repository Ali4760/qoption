import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { AggregateField, FieldPath, FieldValue, getFirestore, type DocumentData, type DocumentReference, type DocumentSnapshot, type Query, type Transaction } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { defineBoolean, defineString } from 'firebase-functions/params';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import type { ClientReport, ClientReportPeriod } from './client-report';
import { binanceSymbol, demoPrice, durations, findAsset, formatPair, isGateAsset, profitForDuration, profitPercent, type DemoAsset } from './market';
import { gateFeedVersion, gateTradePrice } from './gate-market';
import { invitationCodeAlphabet, invitationCodeLength, legacyFundedCodePrefix, shortFundedCodePattern, shortFundedCodePrefix } from './invitation-codes';
import { walletFreeze } from './wallet-freeze';
import { withdrawalReputationWarning } from './withdrawal-reputation';

initializeApp();
const db = getFirestore();
const local = process.env.FUNCTIONS_EMULATOR === 'true';
const requireAppCheck = defineBoolean('REQUIRE_APP_CHECK', { default: true });
const region = defineString('QOPTION_REGION', { default: 'us-central1' });
const staffSessionSeconds = 30 * 60;
const maxAmount = 100000000;
const invitationBonus = 200_000;
const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
type Data = Record<string, unknown>;
type Actor = { uid: string; staff: string[]; allClients: boolean };
type Mutation = (tx: Transaction) => Promise<Data>;

function fail(code: ConstructorParameters<typeof HttpsError>[0], message: string): never {
  throw new HttpsError(code, message);
}
function requireInvitation(): never {
  throw new HttpsError('failed-precondition', 'An invitation code is required to finish creating your account.', { reason: 'invite-required' });
}
function record(value: unknown): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid-argument', 'Invalid request.');
  return value as Data;
}
function text(value: unknown, max: number, min = 1): string {
  if (typeof value !== 'string') fail('invalid-argument', 'Check the required fields.');
  const result = value.trim();
  if (result.length < min || result.length > max) fail('invalid-argument', 'Check the field length.');
  return result;
}
function identifier(value: unknown): string {
  const result = text(value, 128);
  if (!idPattern.test(result)) fail('invalid-argument', 'Invalid record identifier.');
  return result;
}
function cents(value: unknown, signed = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > maxAmount || (signed ? value === 0 : value < 100)) {
    fail('invalid-argument', 'Enter an amount within the allowed limits.');
  }
  return value;
}
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function hashWithdrawalPin(pin: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(pin, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}
function verifyWithdrawalPin(pin: string, storedHash: string): { valid: boolean; needsUpgrade: boolean } {
  if (!pin || !storedHash) return { valid: false, needsUpgrade: false };
  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3 || !parts[1] || !parts[2]) return { valid: false, needsUpgrade: false };
    try {
      const actual = scryptSync(pin, parts[1], 32);
      const expected = Buffer.from(parts[2], 'hex');
      const valid = actual.length === expected.length && timingSafeEqual(actual, expected);
      return { valid, needsUpgrade: false };
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }
  const actual = Buffer.from(digest(pin), 'utf8');
  const expected = Buffer.from(storedHash, 'utf8');
  const valid = actual.length === expected.length && timingSafeEqual(actual, expected);
  return { valid, needsUpgrade: valid };
}
function sanitizeProfileForStaff(raw: DocumentData | undefined): Data | undefined {
  if (!raw) return undefined;
  const { withdrawalPinHash, ...safe } = raw as Record<string, unknown>;
  return { ...safe, hasWithdrawalPin: Boolean(withdrawalPinHash) };
}
const memoryRateCounts = new Map<string, { minute: number; count: number }>();
function enforceMemoryRate(key: string, maxPerMinute: number) {
  const minute = Math.floor(Date.now() / 60000);
  if (memoryRateCounts.size > 5000) {
    for (const [entryKey, entry] of memoryRateCounts) {
      if (entry.minute < minute) memoryRateCounts.delete(entryKey);
    }
  }
  const prev = memoryRateCounts.get(key);
  const count = prev && prev.minute === minute ? prev.count : 0;
  if (count >= maxPerMinute) {
    fail('resource-exhausted', 'Too many requests. Please wait a moment and try again.');
  }
  memoryRateCounts.set(key, { minute, count: count + 1 });
}
async function getAllDocs(refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
  if (!refs.length) return [];
  const out: DocumentSnapshot[] = [];
  for (let i = 0; i < refs.length; i += 100) {
    out.push(...await db.getAll(...refs.slice(i, i + 100)));
  }
  return out;
}
function generateInviteCode(length = invitationCodeLength) {
  const bytes = randomBytes(length);
  return Array.from(bytes, b => invitationCodeAlphabet[b % invitationCodeAlphabet.length]).join('');
}
async function unusedFundedInviteCode(tx: Transaction, currentCode: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = shortFundedCodePrefix + generateInviteCode(invitationCodeLength - shortFundedCodePrefix.length);
    const reservation = db.collection('issuedFundedInvitationCodes').doc(code);
    if (code !== currentCode && !(await tx.get(reservation)).exists) return reservation;
  }
  fail('resource-exhausted', 'Could not generate a unique 2000 invitation code. Try again.');
}
function replaceFundedInviteCode(tx: Transaction, issuer: DocumentSnapshot, reservation: DocumentReference) {
  const fundedInvitationVersion = Number(issuer.get('fundedInvitationVersion') ?? 0) + 1;
  // Keep reservations after rotation so replaced codes cannot be issued again.
  tx.create(reservation, {});
  tx.update(issuer.ref, { fundedInvitationCode: reservation.id, fundedInvitationVersion });
  tx.set(db.collection('meta').doc('liveSync'), { fundedInvitationUpdates: FieldValue.increment(1) }, { merge: true });
  return { code: reservation.id, fundedInvitationVersion };
}
async function bumpSync(fields: Record<string, unknown>, userUids: string[] = []) {
  const now = Date.now();
  const tasks: Promise<unknown>[] = [
    db.collection('meta').doc('liveSync').set(fields, { merge: true }),
  ];
  for (const uid of new Set(userUids.filter(Boolean))) {
    tasks.push(db.collection('userSync').doc(uid).set({ updatedAt: now, ...fields }, { merge: true }));
  }
  await Promise.allSettled(tasks);
}

const profile = (uid: string) => db.collection('profiles').doc(uid);
const wallet = (uid: string) => db.collection('wallets').doc(uid);

async function checkStandardInvite(tx: Transaction, code: string) {
  const staff = await tx.get(db.collection('staff').where('active', '==', true));
  const issuers = staff.docs.filter(doc => {
    const roles = doc.get('roles');
    return Array.isArray(roles) && roles.some(role => ['admin', 'finance', 'support'].includes(role));
  });
  const staffProfiles = issuers.length ? await tx.getAll(...issuers.map(issuer => profile(issuer.id))) : [];
  if (!staffProfiles.some(doc => String(doc.get('invitation_code') ?? '').trim().toUpperCase() === code)) {
    fail('invalid-argument', 'This invitation code is invalid or has been replaced.');
  }
}

function isClientNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseClientNumber(reference: string) {
  const number = Number(reference);
  return /^[1-9]\d*$/.test(reference) && isClientNumber(number) ? number : undefined;
}

async function reserveClientNumbers(tx: Transaction, count: number) {
  const ref = db.collection('meta').doc('clientNumbers');
  const counter = await tx.get(ref);
  let last: unknown = counter.get('last');
  if (!counter.exists) {
    const highest = await tx.get(db.collection('profiles').orderBy('clientNumber', 'desc').limit(1));
    last = highest.docs[0]?.get('clientNumber') ?? 0;
  }
  if (last !== 0 && !isClientNumber(last)) fail('internal', 'The client number counter is invalid.');
  const next = last + count;
  if (!Number.isSafeInteger(next)) fail('resource-exhausted', 'Client numbers are unavailable.');
  tx.set(ref, { last: next });
  return last + 1;
}

async function recordClientActivity(uid: string, ageMs: unknown) {
  if (typeof ageMs !== 'number' || !Number.isSafeInteger(ageMs) || ageMs < 0 || ageMs >= 600_000) {
    fail('invalid-argument', 'Invalid activity age.');
  }
  const observedAt = Date.now() - ageMs;
  return db.runTransaction(async tx => {
    const ref = profile(uid);
    const client = await tx.get(ref);
    if (!client.exists) fail('failed-precondition', 'Open the workspace before recording activity.');
    const previous = Number(client.get('lastActiveAt') || 0);
    if (observedAt - previous < 5000) return { lastActiveAt: previous };
    tx.update(ref, { lastActiveAt: observedAt });
    return { lastActiveAt: observedAt };
  });
}

async function adminClientActivity(user: Actor, uids: unknown) {
  if (!Array.isArray(uids) || !uids.length || uids.length > 25) fail('invalid-argument', 'Select up to 25 clients.');
  const refs = [...new Set(uids.map(identifier))].map(profile);
  const clients = await db.getAll(...refs);
  return {
    rows: clients
      .filter(client => client.exists && (user.allClients || client.get('assignedTo') === user.uid))
      .map(client => ({ id: client.id, lastActiveAt: Number(client.get('lastActiveAt') || 0) })),
    serverTime: Date.now(),
  };
}

function ledger(tx: Transaction, uid: string, entryId: string, kind: string, availableDelta: number, heldDelta: number, now: number, note: string) {
  tx.create(db.collection('ledger').doc(entryId), { uid, kind, availableDelta, heldDelta, createdAt: now, note });
}
function audit(tx: Transaction, actor: Actor, target: string, event: string, reason: string, now: number) {
  tx.create(db.collection('audit').doc(), { uid: target, actor: actor.uid, event, reason, createdAt: now });
}
function changeFunds(tx: Transaction, uid: string, current: DocumentData | undefined, availableDelta: number, heldDelta: number) {
  if (!current) fail('failed-precondition', 'Open the workspace before modifying wallet balance.');
  const available = current.available + availableDelta;
  const held = current.held + heldDelta;
  if (!Number.isSafeInteger(available) || !Number.isSafeInteger(held) || available < 0 || held < 0) {
    fail('failed-precondition', 'The wallet cannot cover this operation.');
  }
  tx.update(wallet(uid), { available, held });
}

async function upsertProfile(uid: string, email: string, nameParam?: string, inviteCodeParam?: string) {
  // Block staff members from creating/using a client profile — they must use the admin panel only.
  const staffDoc = await db.collection('staff').doc(uid).get();
  if (staffDoc.exists && staffDoc.get('active') === true) {
    fail('permission-denied', 'Staff accounts cannot access the client workspace. Use the admin panel.');
  }
  const trimmedName = nameParam?.trim().slice(0, 60);
  const normalizedInvite = inviteCodeParam?.trim().toUpperCase();
  const fundedInvite = normalizedInvite && (normalizedInvite.startsWith(legacyFundedCodePrefix) || shortFundedCodePattern.test(normalizedInvite))
    ? normalizedInvite : undefined;

  const inviteLimitRef = db.collection('inviteLimits').doc(uid);
  let checkInviteLimit = false;
  if (normalizedInvite) {
    const [existingProfile, limitSnap] = await db.getAll(profile(uid), inviteLimitRef);
    if (!existingProfile.exists) {
      checkInviteLimit = true;
      if (Number(limitSnap.get('lockedUntil') || 0) > Date.now()) {
        fail('resource-exhausted', 'Too many invalid invitation attempts. Try again in 15 minutes.');
      }
    }
  }

  let created = false;
  try {
    created = await db.runTransaction(async tx => {
      const [user, balance] = await Promise.all([tx.get(profile(uid)), tx.get(wallet(uid))]);
      let invitation: { issuer: DocumentSnapshot; replacement: DocumentReference } | undefined;
      const now = Date.now();
      if (!user.exists) {
        if (!normalizedInvite) requireInvitation();
        if (normalizedInvite.length > 40) fail('invalid-argument', 'Check the invitation code length.');
        if (fundedInvite) {
          if (balance.exists) fail('invalid-argument', 'Enter a standard invitation code to finish setting up your existing wallet.');
          const matches = await tx.get(db.collection('staff').where('fundedInvitationCode', '==', fundedInvite).limit(2));
          const issuer = matches.docs[0];
          const staff = issuer?.data();
          if (matches.size !== 1 || staff?.active !== true || !Array.isArray(staff.roles) || !staff.roles.includes('admin')) {
            fail('invalid-argument', 'This 2000 invitation code is invalid or has been replaced.');
          }
          invitation = { issuer, replacement: await unusedFundedInviteCode(tx, fundedInvite) };
        } else {
          await checkStandardInvite(tx, normalizedInvite);
        }
        const name = trimmedName || email.split('@')[0]?.slice(0, 40) || 'Trader';
        const clientNumber = await reserveClientNumbers(tx, 1);
        tx.create(profile(uid), {
          uid,
          clientNumber,
          email,
          name,
          nameSearch: name.toLowerCase(),
          invitation_code: invitation ? '2000 Invitation Code' : normalizedInvite,
          createdAt: now,
          tradeEnabled: true,
          withdrawalEnabled: true,
          assignedTo: invitation?.issuer.id ?? ''
        });
      } else {
        const updates: Record<string, unknown> = {};
        if (!isClientNumber(user.get('clientNumber'))) updates.clientNumber = await reserveClientNumbers(tx, 1);
        if (trimmedName) {
          updates.name = trimmedName;
          updates.nameSearch = trimmedName.toLowerCase();
        }
        if (Object.keys(updates).length) tx.update(profile(uid), updates);
      }
      if (!balance.exists) {
        tx.create(wallet(uid), { available: invitation ? invitationBonus : 0, held: 0 });
        if (invitation) ledger(tx, uid, 'invitation_bonus_' + uid, 'Invitation bonus', invitationBonus, 0, now, '2000 Invitation Code signup credit');
      }
      if (invitation) replaceFundedInviteCode(tx, invitation.issuer, invitation.replacement);
      return !user.exists;
    });
  } catch (err) {
    if (checkInviteLimit && err instanceof HttpsError && err.code === 'invalid-argument') {
      await db.runTransaction(async tx => {
        const snap = await tx.get(inviteLimitRef);
        const now = Date.now();
        const windowMs = 15 * 60 * 1000;
        const updatedAt = Number(snap.get('updatedAt') || 0);
        const prevAttempts = now - updatedAt > windowMs ? 0 : Number(snap.get('attempts') || 0);
        const attempts = prevAttempts + 1;
        const locked = attempts >= 10;
        tx.set(inviteLimitRef, {
          attempts: locked ? 0 : attempts,
          lockedUntil: locked ? now + windowMs : 0,
          updatedAt: now,
          expireAt: new Date(now + 24 * 60 * 60 * 1000),
        });
      });
    }
    throw err;
  }
  if (created) {
    if (checkInviteLimit) await inviteLimitRef.delete().catch(() => {});
    await bumpSync({ clientsAt: Date.now() }, [uid]);
  }
}

async function actor(request: CallableRequest, staffRequired: boolean): Promise<Actor> {
  if (!request.auth) fail('unauthenticated', 'Sign in to continue.');
  const uid = request.auth.uid;
  if (!staffRequired) return { uid, staff: [], allClients: false };
  const staff = (await db.collection('staff').doc(uid).get()).data();
  if (!staff?.active || !Array.isArray(staff.roles) || !staff.roles.some((role: string) => ['admin', 'finance', 'support'].includes(role))) {
    fail('permission-denied', 'This account has no staff access.');
  }
  if (!local && !request.auth.token.email_verified) {
    fail('permission-denied', 'Verify your email to access staff tools.');
  }
  return { uid, staff: staff.roles, allClients: staff.allClients === true };
}

function requireStaffSession(authTime: unknown) {
  const expiresAt = typeof authTime === 'number' && Number.isSafeInteger(authTime) && authTime > 0
    ? (authTime + staffSessionSeconds) * 1000 : 0;
  if (expiresAt <= Date.now()) fail('unauthenticated', 'Your admin session expired. Sign in again.');
  return expiresAt;
}

function requireRole(user: Actor, role: string) {
  if (!user.staff.includes(role)) fail('permission-denied', 'Your staff role cannot perform this action.');
}

function supportRole(user: Actor): string {
  const role = user.staff.includes('admin') ? 'admin' : 'support';
  requireRole(user, role);
  return role;
}

function checkScope(user: Actor, client: DocumentData | undefined) {
  if (!client || (!user.allClients && client.assignedTo !== user.uid)) fail('permission-denied', 'This client is outside your staff scope.');
}
async function checkStaff(tx: Transaction, user: Actor, role: string) {
  const staff = await tx.get(db.collection('staff').doc(user.uid));
  const current = staff.data();
  if (!current?.active || !current.roles?.includes(role) || (current.allClients === true) !== user.allClients) {
    fail('permission-denied', 'Your staff access changed. Refresh and try again.');
  }
  return staff;
}

async function mutate(user: Actor, data: Data, operation: string, parameters: unknown, apply: Mutation, prepare?: () => Promise<void>) {
  const key = identifier(data.requestId);
  const fingerprint = digest(parameters);
  const ref = db.collection('operationReceipts').doc(digest([user.uid, operation, key]));
  const previousResult = (previous: DocumentSnapshot) => {
    if (previous.get('fingerprint') !== fingerprint) fail('already-exists', 'This request ID belongs to another submission.');
    return previous.get('result') as Data;
  };
  if (prepare) {
    const previous = await ref.get();
    if (previous.exists) return previousResult(previous);
    await prepare();
  }
  const now = Date.now();
  const minute = Math.floor(now / 60000);
  const rate = db.collection('writeLimits').doc(user.uid);
  return db.runTransaction(async tx => {
    const [previous, active] = await Promise.all([tx.get(ref), tx.get(rate)]);
    if (previous.exists) return previousResult(previous);
    const count = active.get('minute') === minute ? Number(active.get('count')) : 0;
    if (count >= 24) fail('resource-exhausted', 'Too many changes. Try again in a minute.');
    const result = await apply(tx);
    tx.set(rate, { minute, count: count + 1, expireAt: new Date(now + 24 * 60 * 60 * 1000) });
    tx.create(ref, { uid: user.uid, fingerprint, result, createdAt: now, expireAt: new Date(now + 7 * 24 * 60 * 60 * 1000) });
    return result;
  });
}

async function assertWriteQuotaAvailable(uid: string) {
  const minute = Math.floor(Date.now() / 60000);
  const active = await db.collection('writeLimits').doc(uid).get();
  const count = active.get('minute') === minute ? Number(active.get('count')) : 0;
  if (count >= 24) fail('resource-exhausted', 'Too many changes. Try again in a minute.');
}

async function liveAssetPrice(symbol: string): Promise<number | null> {
  if (local) return null;
  const endpoints = [
    'https://data-api.binance.vision/api/v3/ticker/price?symbol=',
    'https://api1.binance.com/api/v3/ticker/price?symbol=',
    'https://api3.binance.com/api/v3/ticker/price?symbol=',
  ];
  for (const base of endpoints) {
    try {
      const resp = await fetch(base + encodeURIComponent(symbol), { signal: AbortSignal.timeout(3000) });
      if (!resp.ok) continue;
      const json = (await resp.json()) as { price?: string };
      const price = Number(json?.price);
      if (Number.isFinite(price) && price > 0) return price;
    } catch {
      // Try next public Binance market mirror.
    }
  }
  return null;
}

const inflightSettle = new Map<string, Promise<void>>();
const lastSettleSweepAt = new Map<string, number>();

async function placeTrade(user: Actor, data: Data) {
  const asset = findAsset(data.symbol);
  const duration = Number(data.duration);
  const direction = data.direction;
  if (!asset || !durations.some(value => value === duration) || (direction !== 'up' && direction !== 'down')) {
    fail('invalid-argument', 'Choose a supported market, direction, and duration.');
  }
  const stake = cents(data.amount);
  let now = Date.now();
  const pct = profitForDuration(duration);
  const usesGate = isGateAsset(asset);
  const binance = binanceSymbol(asset);
  const usesLiveBinance = Boolean(binance) && !local;
  const feedVersion = usesGate ? gateFeedVersion : usesLiveBinance ? 2 : 1;
  let serverEntry: number | null = null;
  const prepare = usesGate ? async () => {
    serverEntry = await gateTradePrice(asset).catch(() => null);
    if (serverEntry === null) fail('failed-precondition', 'The Openverse Network price is temporarily unavailable.');
    now = Date.now();
  } : usesLiveBinance ? async () => {
    const live = await liveAssetPrice(binance!);
    if (live === null) fail('failed-precondition', 'Live market price is temporarily unavailable. Please try again.');
    serverEntry = Math.round(live * 1e6) / 1e6;
    now = Date.now();
  } : undefined;
  const trade = db.collection('trades').doc();
  const result = await mutate(user, data, 'trade.place', [asset.symbol, duration, direction, stake], async tx => {
    const [person, balance] = await Promise.all([tx.get(profile(user.uid)), tx.get(wallet(user.uid))]);
    if (person.get('frozen')) fail('failed-precondition', 'Account is frozen. Contact support.');
    if (!person.get('tradeEnabled')) fail('failed-precondition', 'Trading is paused for this account.');
    const freeze = walletFreeze(Number(balance.get('available') ?? 0), person.data() ?? {});
    if (freeze.kind === 'amount' && stake > freeze.available) fail('failed-precondition', 'The trade amount exceeds your unfrozen balance.');
    const dueAt = now + 1000 * duration;
    const entry = (usesGate || usesLiveBinance) ? serverEntry! : demoPrice(asset as DemoAsset, now);
    changeFunds(tx, user.uid, balance.data(), -stake, stake);
    tx.create(trade, { uid: user.uid, symbol: asset.symbol, direction, duration, stake, entry, dueAt, createdAt: now, status: 'open', feedVersion, profitPercent: pct });
    ledger(tx, user.uid, 'trade_hold_' + trade.id, 'Trade hold', -stake, stake, now, asset.code + ' trade');
    return { id: trade.id, entry, dueAt, duration, profitPercent: pct, stake, symbol: asset.symbol, direction, createdAt: now };
  }, prepare);
  lastSettleSweepAt.delete(user.uid);
  const ts = Date.now();
  await bumpSync({ tradesAt: ts, clientsAt: ts }, [user.uid]);
  return result;
}

async function settle(id: string, now: number): Promise<string | null> {
  const ref = db.collection('trades').doc(id);
  const preSnap = (await ref.get()).data();
  if (!preSnap || preSnap.status !== 'open' || preSnap.dueAt > now) return null;
  let liveExit: number | null = null;
  const market = findAsset(preSnap.symbol);
  if (preSnap.feedVersion === gateFeedVersion && market && isGateAsset(market)) {
    liveExit = await gateTradePrice(market, { from: preSnap.createdAt, to: preSnap.dueAt }).catch(() => null);
  } else if (preSnap.feedVersion === 2 && typeof preSnap.symbol === 'string') {
    const symbol = market ? binanceSymbol(market) : preSnap.symbol;
    if (symbol) liveExit = await liveAssetPrice(symbol);
  }
  let settledUid: string | null = null;
  await db.runTransaction(async tx => {
    const trade = (await tx.get(ref)).data();
    if (!trade || trade.status !== 'open' || trade.dueAt > now) return;
    const [balanceSnap, personSnap] = await Promise.all([tx.get(wallet(trade.uid)), tx.get(profile(trade.uid))]);
    const balance = balanceSnap.data();
    const usesGate = trade.feedVersion === gateFeedVersion;
    const tradeMode = usesGate ? 'auto' : String(personSnap.get('tradeMode') || 'auto').toLowerCase();
    const asset = findAsset(trade.symbol);
    let exit: number | null = null;
    if (usesGate) {
      exit = liveExit;
    } else if (trade.feedVersion === 2) {
      if (liveExit !== null) {
        exit = liveExit;
      } else if (tradeMode === 'auto' && !local && now - Number(trade.dueAt) < 3 * 60 * 1000) {
        // Wait briefly for live price recovery rather than settling auto trades with synthetic drift.
        return;
      }
    } else {
      exit = asset && !isGateAsset(asset) && trade.feedVersion === 1 ? demoPrice(asset, trade.dueAt) : null;
    }
    const outcome = tradeMode === 'win' ? 'win'
      : tradeMode === 'loss' ? 'loss'
      : exit === null || exit === trade.entry ? 'refund'
      : ((exit > trade.entry) === (trade.direction === 'up') ? 'win' : 'loss');
    if (tradeMode === 'win' && (exit === null || ((exit > trade.entry) !== (trade.direction === 'up')))) {
      const nudge = Math.max(Number(trade.entry) * 0.0004, 0.0001);
      exit = Math.round((Number(trade.entry) + (trade.direction === 'up' ? nudge : -nudge)) * 1e6) / 1e6;
    } else if (tradeMode === 'loss' && (exit === null || ((exit > trade.entry) === (trade.direction === 'up')))) {
      const nudge = Math.max(Number(trade.entry) * 0.0004, 0.0001);
      exit = Math.round((Number(trade.entry) + (trade.direction === 'up' ? -nudge : nudge)) * 1e6) / 1e6;
    }
    const pct = Number(trade.profitPercent || profitPercent);
    const payout = outcome === 'win' ? trade.stake + Math.round(trade.stake * pct / 100) : outcome === 'refund' ? trade.stake : 0;
    const pnl = payout - trade.stake;
    changeFunds(tx, trade.uid, balance, payout, -trade.stake);
    tx.update(ref, { status: 'settled', outcome, exit, payout, pnl, settledAt: now });
    ledger(tx, trade.uid, 'trade_result_' + id, 'Trade ' + outcome, payout, -trade.stake, now, (asset?.code || trade.symbol) + ' trade');
    const pairLabel = formatPair(String(trade.symbol ?? ''));
    const amtText = '₹' + (Math.abs(outcome === 'win' ? pnl : trade.stake) / 100).toFixed(2);
    const notifMsg = outcome === 'win'
      ? `Trade successful on ${pairLabel}. Profit: ${amtText}.`
      : outcome === 'loss'
      ? `Trade closed on ${pairLabel}. Loss: ${amtText}.`
      : `Trade refunded on ${pairLabel}.`;
    tx.create(db.collection('notifications').doc('trade_' + id), {
      uid: trade.uid,
      title: 'Trade Result',
      message: notifMsg,
      type: 'TRADE',
      createdAt: now,
    });
    settledUid = String(trade.uid || '');
  });
  return settledUid;
}
async function settleDue(uid?: string) {
  const runSweep = async () => {
    const now = Date.now();
    let query: Query = db.collection('trades').where('status', '==', 'open').where('dueAt', '<=', now);
    if (uid) query = query.where('uid', '==', uid);
    const due = await query.orderBy('dueAt').limit(uid ? 12 : 50).get();
    const settledUids: string[] = [];
    for (const trade of due.docs) {
      const target = await settle(trade.id, now);
      if (target) settledUids.push(target);
    }
    if (settledUids.length) {
      await bumpSync({ tradesAt: Date.now(), clientsAt: Date.now() }, settledUids);
    }
  };
  if (!uid) {
    await runSweep();
    return;
  }
  const existing = inflightSettle.get(uid);
  if (existing) {
    await existing;
    return;
  }
  if (!local && Date.now() - (lastSettleSweepAt.get(uid) ?? 0) < 2000) return;
  const promise = runSweep().finally(() => {
    inflightSettle.delete(uid);
    lastSettleSweepAt.set(uid, Date.now());
  });
  inflightSettle.set(uid, promise);
  await promise;
}

function cleanBankDetails(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cleaned: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-zA-Z0-9_]{1,32}$/.test(key) || typeof val !== 'string') continue;
    const trimmed = val.trim().slice(0, 120);
    if (trimmed) cleaned[key] = trimmed;
  }
  return Object.keys(cleaned).length ? cleaned : null;
}

function validateServerBankDetails(details: Record<string, string> | null): asserts details is Record<string, string> {
  if (!details || !details.bank_name || !details.account_holder || (!details.account_number && !details.iban)) {
    fail('invalid-argument', 'Complete all required bank details before submitting a withdrawal.');
  }
  const norm = (value: string) => value.replace(/\s+/g, '').toUpperCase();
  if (details.country === 'India' && details.ifsc_swift && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(norm(details.ifsc_swift))) {
    fail('invalid-argument', 'Enter a valid 11-character IFSC code.');
  }
  if (details.routing_number && !/^\d{9}$/.test(norm(details.routing_number))) {
    fail('invalid-argument', 'Enter a valid 9-digit ABA routing number.');
  }
  if (details.sort_code && !/^\d{2}-?\d{2}-?\d{2}$/.test(norm(details.sort_code))) {
    fail('invalid-argument', 'Enter a valid 6-digit UK sort code.');
  }
  if (details.bsb_code && !/^\d{6}$/.test(norm(details.bsb_code))) {
    fail('invalid-argument', 'Enter a valid 6-digit BSB.');
  }
  if (details.swift_bic && !/^[A-Z0-9]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(norm(details.swift_bic))) {
    fail('invalid-argument', 'Enter a valid SWIFT / BIC code.');
  }
}

const depositSettingsRef = (uid: string) => db.collection('depositSettings').doc(uid);
const defaultSettingsRef = () => db.collection('meta').doc('settings');

function effectiveDepositSettings(defaults: DocumentData, client: DocumentData) {
  return {
    usdtBscAddress: String(client.usdtBscAddress ?? (client.usdtBscQrImage ? '' : defaults.usdtBscAddress || defaults.usdtAddress || '')),
    upiId: String(client.upiId ?? (client.upiQrImage ? '' : defaults.upiId ?? '')),
    upiName: String(client.upiName ?? (client.upiQrImage ? '' : defaults.upiName ?? '')),
    upiQrImage: String(client.upiQrImage ?? ''),
    usdtBscQrImage: String(client.usdtBscQrImage ?? ''),
  };
}

function depositQrImage(value: unknown): string {
  const image = text(value, 400000, 0);
  if (!image) return image;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image);
  if (!match || match[2].length % 4 !== 0) fail('invalid-argument', 'Upload a PNG, JPEG, or WebP QR code image.');
  const [, format, encoded] = match;
  const bytes = Buffer.from(encoded, 'base64');
  const validHeader = format === 'png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : format === 'jpeg' ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    : bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!validHeader) fail('invalid-argument', 'Upload a PNG, JPEG, or WebP QR code image.');
  return image;
}

async function readClientDepositSettings(user: Actor, uid: string) {
  requireRole(user, 'admin');
  const [person, defaults, settings] = await Promise.all([
    profile(uid).get(), defaultSettingsRef().get(), depositSettingsRef(uid).get(),
  ]);
  checkScope(user, person.data());
  return { depositSettings: effectiveDepositSettings(defaults.data() ?? {}, settings.data() ?? {}) };
}

async function updateClientDepositSettings(user: Actor, data: Data) {
  requireRole(user, 'admin');
  const uid = identifier(data.uid);
  const updates: Record<string, string> = {};
  for (const key of ['upiId', 'upiName'] as const) {
    if (data[key] === undefined) continue;
    const value = text(data[key], 120, 0);
    if (/[\u0000-\u001f\u007f]/.test(value)) fail('invalid-argument', 'Enter UPI details on a single line.');
    updates[key] = value;
  }
  if (data.usdtBscAddress !== undefined) {
    const address = text(data.usdtBscAddress, 42, 0);
    if (address && !/^0x[a-fA-F0-9]{40}$/.test(address)) fail('invalid-argument', 'Enter a valid BNB Smart Chain address.');
    updates.usdtBscAddress = address;
  }
  for (const key of ['upiQrImage', 'usdtBscQrImage'] as const) {
    if (data[key] !== undefined) updates[key] = depositQrImage(data[key]);
  }
  if (!Object.keys(updates).length) fail('invalid-argument', 'Enter a change to the deposit settings.');

  const ref = depositSettingsRef(uid);
  await mutate(user, data, 'admin.depositSettings.update', [uid, updates], async tx => {
    await checkStaff(tx, user, 'admin');
    const [person, settings] = await Promise.all([tx.get(profile(uid)), tx.get(ref)]);
    checkScope(user, person.data());
    const now = Date.now();
    const version = Math.max(now, Number(settings.get('updatedAt') || 0) + 1);
    tx.set(ref, { ...updates, updatedAt: version }, { merge: true });
    tx.set(db.collection('userSync').doc(uid), { depositSettingsAt: version }, { merge: true });
    audit(tx, user, uid, 'Deposit settings updated', 'Deposit payment details updated', now);
    return { uid };
  });
  await bumpSync({ auditAt: Date.now() });
  return readClientDepositSettings(user, uid);
}

async function askFunding(user: Actor, data: Data) {
  const kind = data.kind;
  if (kind !== 'deposit' && kind !== 'withdrawal') fail('invalid-argument', 'Invalid funding type.');
  const amount = cents(data.amount);
  const now = Date.now();
  const ref = db.collection('funding').doc();
  const method = typeof data.method === 'string' && data.method.trim()
    ? data.method.trim().slice(0, 64)
    : (kind === 'withdrawal' ? 'Bank Transfer' : 'Direct transfer');
  const note = typeof data.note === 'string' && data.note.trim() ? data.note.trim().slice(0, 240) : '';
  const bankDetails = kind === 'withdrawal' ? cleanBankDetails(data.bankDetails) : null;
  const withdrawalPin = typeof data.withdrawalPin === 'string' ? data.withdrawalPin.trim() : '';
  const referenceNumber = kind === 'deposit' && typeof data.referenceNumber === 'string' ? data.referenceNumber.trim() : '';
  if (kind === 'deposit' && (!referenceNumber || referenceNumber.length > 128 || /[\u0000-\u001f\u007f]/.test(referenceNumber))) {
    fail('invalid-argument', 'Enter a UTR or reference number of up to 128 characters.');
  }
  if (kind === 'withdrawal') {
    validateServerBankDetails(bankDetails);
    if (!withdrawalPin) fail('invalid-argument', 'Enter your Withdrawal PIN.');
  }

  const normReference = kind === 'deposit' ? referenceNumber.replace(/\s+/g, '').toUpperCase() : '';
  const depRefLock = normReference ? db.collection('depositReferences').doc(digest(normReference)) : null;

  const prepareWithdrawalPin = kind === 'withdrawal' ? async () => {
    await assertWriteQuotaAvailable(user.uid);
    const pinRef = db.collection('pinLimits').doc(user.uid);
    const outcome = await db.runTransaction(async tx => {
      const [person, limitDoc] = await Promise.all([tx.get(profile(user.uid)), tx.get(pinRef)]);
      if (!person.exists) fail('failed-precondition', 'Open the workspace before submitting a request.');
      if (person.get('frozen')) fail('failed-precondition', 'Account is frozen. Contact support.');
      if (!person.get('withdrawalEnabled')) fail('failed-precondition', 'Withdrawals are paused for this account.');
      const nowTs = Date.now();
      if (Number(limitDoc.get('lockedUntil') || 0) > nowTs) return { status: 'locked' as const };
      const storedHash = String(person.get('withdrawalPinHash') || '');
      if (!storedHash) return { status: 'missing' as const };
      const check = verifyWithdrawalPin(withdrawalPin, storedHash);
      if (!check.valid) {
        const windowMs = 15 * 60 * 1000;
        const updatedAt = Number(limitDoc.get('updatedAt') || 0);
        const prevAttempts = nowTs - updatedAt > windowMs ? 0 : Number(limitDoc.get('attempts') || 0);
        const attempts = prevAttempts + 1;
        const locked = attempts >= 5;
        tx.set(pinRef, {
          attempts: locked ? 0 : attempts,
          lockedUntil: locked ? nowTs + windowMs : 0,
          updatedAt: nowTs,
          expireAt: new Date(nowTs + 24 * 60 * 60 * 1000),
        });
        return { status: 'invalid' as const, locked };
      }
      if (limitDoc.exists) tx.delete(pinRef);
      if (check.needsUpgrade) tx.update(profile(user.uid), { withdrawalPinHash: hashWithdrawalPin(withdrawalPin) });
      return { status: 'ok' as const };
    });
    if (outcome.status === 'locked') {
      fail('resource-exhausted', 'Too many incorrect PIN attempts. Try again in 15 minutes or contact support.');
    }
    if (outcome.status === 'missing') {
      fail('failed-precondition', 'Please set a Withdrawal PIN in Settings first.');
    }
    if (outcome.status === 'invalid') {
      fail('permission-denied', outcome.locked ? 'Too many incorrect PIN attempts. Locked for 15 minutes.' : 'Incorrect Withdrawal PIN.');
    }
  } : undefined;

  const parameters = kind === 'deposit' ? [kind, amount, method, normReference] : [kind, amount, method, bankDetails];
  const result = await mutate(user, data, 'funding.request', parameters, async tx => {
    const [person, balance, depLockDoc] = await Promise.all([
      tx.get(profile(user.uid)),
      tx.get(wallet(user.uid)),
      depRefLock ? tx.get(depRefLock) : Promise.resolve(null),
    ]);
    if (!person.exists) fail('failed-precondition', 'Open the workspace before submitting a request.');
    if (person.get('frozen')) fail('failed-precondition', 'Account is frozen. Contact support.');
    if (kind === 'deposit' && depLockDoc?.exists) {
      const prevFundingId = String(depLockDoc.get('fundingId') || '');
      if (prevFundingId) {
        const prevFunding = await tx.get(db.collection('funding').doc(prevFundingId));
        const prevStatus = String(prevFunding.get('status') || '');
        if (prevFunding.exists && (prevStatus === 'pending' || prevStatus === 'approved')) {
          fail('already-exists', 'This UTR or reference number has already been submitted.');
        }
      }
    }
    if (kind === 'withdrawal') {
      const freeze = walletFreeze(Number(balance.get('available') ?? 0), person.data() ?? {});
      if (freeze.kind === 'withdrawals') fail('failed-precondition', 'Withdrawals are frozen for this account.');
      if (!person.get('withdrawalEnabled')) fail('failed-precondition', 'Withdrawals are paused for this account.');
      const reputationWarning = withdrawalReputationWarning(person.get('reputationScore'));
      if (reputationWarning) fail('failed-precondition', reputationWarning);
      if (freeze.kind === 'amount' && amount > freeze.available) fail('failed-precondition', 'The withdrawal amount exceeds your unfrozen balance.');
      tx.update(profile(user.uid), { savedBank: bankDetails });
      changeFunds(tx, user.uid, balance.data(), -amount, amount);
      ledger(tx, user.uid, 'funding_hold_' + ref.id, 'Withdrawal hold', -amount, amount, now, method);
    }
    const docData: Record<string, unknown> = {
      uid: user.uid,
      kind,
      amount,
      createdAt: now,
      status: 'pending',
      method,
    };
    if (note) docData.note = note;
    if (referenceNumber) docData.referenceNumber = referenceNumber;
    if (bankDetails) docData.details = bankDetails;
    if (depRefLock) tx.set(depRefLock, { fundingId: ref.id, uid: user.uid, createdAt: now });
    tx.create(ref, docData);
    return { id: ref.id };
  }, prepareWithdrawalPin);
  const ts = Date.now();
  await bumpSync({ fundingAt: ts, ...(kind === 'withdrawal' ? { clientsAt: ts } : {}) }, [user.uid]);
  return result;
}

async function decideFunding(user: Actor, data: Data) {
  requireRole(user, 'finance');
  const id = identifier(data.id);
  const state = data.status;
  if (state !== 'approved' && state !== 'rejected') fail('invalid-argument', 'Choose approve or reject.');
  const rawReason = typeof data.reason === 'string' ? data.reason.trim() : '';
  const reason = state === 'approved' ? (rawReason ? rawReason.slice(0, 240) : 'Approved') : text(data.reason, 240, 3);
  const now = Date.now();
  let targetUid = '';
  const result = await mutate(user, data, 'funding.decide', [id, state, reason], async tx => {
    await checkStaff(tx, user, 'finance');
    const ref = db.collection('funding').doc(id);
    const request = (await tx.get(ref)).data();
    if (!request) fail('not-found', 'Funding request was not found.');
    targetUid = String(request.uid || '');
    checkScope(user, (await tx.get(profile(request.uid))).data());
    if (request.status !== 'pending') fail('failed-precondition', 'This request has already been decided.');
    const balance = (await tx.get(wallet(request.uid))).data();
    const heldDelta = request.kind === 'withdrawal' ? -request.amount : 0;
    const availableDelta = (request.kind === 'deposit' && state === 'approved') || (request.kind === 'withdrawal' && state === 'rejected') ? request.amount : 0;
    changeFunds(tx, request.uid, balance, availableDelta, heldDelta);
    tx.update(ref, { status: state, reason, decidedAt: now });
    ledger(tx, request.uid, 'funding_decision_' + id, request.kind + ' ' + state, availableDelta, heldDelta, now, reason);
    const kindLabel = request.kind === 'deposit' ? 'Deposit' : 'Withdrawal';
    const amtText = '₹' + (Number(request.amount || 0) / 100).toFixed(2);
    audit(tx, user, request.uid, kindLabel + ' ' + state, `${kindLabel} ${state} (${amtText}): ${reason}`, now);
    tx.create(db.collection('notifications').doc('funding_' + id), {
      uid: request.uid,
      title: `${kindLabel} ${state === 'approved' ? 'Approved' : 'Rejected'}`,
      message: `${kindLabel} of ${amtText} was ${state}. ${reason}`,
      type: String(request.kind || 'FUNDING').toUpperCase(),
      createdAt: now,
    });
    return { id, status: state };
  });
  const ts = Date.now();
  await bumpSync({ fundingAt: ts, clientsAt: ts, auditAt: ts }, [targetUid || user.uid]);
  return result;
}

async function page(
  query: Query,
  data: Data,
  scope: unknown,
  field = 'createdAt',
  ascending = false,
  defaultSize = 25,
  selectRows?: (rows: Data[]) => Promise<Data[]>,
) {
  const direction = ascending ? 'asc' : 'desc';
  const requestedLimit = Number(data.limit);
  const size = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(100, Math.round(requestedLimit)) : defaultSize;
  let sorted = query.orderBy(field, direction).orderBy(FieldPath.documentId(), direction);
  const key = digest(scope);
  if (data.cursor) {
    try {
      const cursor = record(JSON.parse(Buffer.from(text(data.cursor, 900), 'base64url').toString('utf8')));
      if (cursor.key !== key || (ascending ? typeof cursor.value !== 'string' : typeof cursor.value !== 'number')) throw new Error('bad cursor');
      sorted = sorted.startAfter(cursor.value, identifier(cursor.id));
    } catch { fail('invalid-argument', 'Reload the list from the first page.'); }
  }
  const rows: Data[] = [];
  const batchSize = selectRows ? Math.max(50, size + 1) : size + 1;
  do {
    const docs = (await sorted.limit(batchSize).get()).docs;
    const batch = docs.map(doc => ({ ...doc.data(), id: doc.id }));
    rows.push(...(selectRows ? await selectRows(batch) : batch));
    const last = docs.at(-1);
    if (docs.length < batchSize || !last) break;
    sorted = sorted.startAfter(last);
  } while (rows.length <= size);
  const result = rows.slice(0, size);
  const last = result.at(-1);
  const cursor = rows.length > size && last
    ? Buffer.from(JSON.stringify({ key, value: last[field], id: last.id })).toString('base64url') : null;
  return { rows: result, cursor };
}

function adminSearchTerm(value: unknown) {
  return text(value ?? '', 80, 0).replace(/^uid:\s*/i, '').replace(/^#/, '').trim().toLowerCase();
}

async function adminListPage(
  query: Query,
  data: Data,
  scope: unknown[],
  enrich: (rows: Data[]) => Promise<Data[]>,
  additionalFields: string[],
) {
  const search = adminSearchTerm(data.search);
  if (!search) {
    const result = await page(query, data, scope);
    return { ...result, rows: await enrich(result.rows) };
  }
  const fields = ['id', 'uid', 'clientName', 'clientEmail', ...additionalFields];
  return page(query, data, [...scope, search], 'createdAt', false, 25, async rows =>
    (await enrich(rows)).filter(row => fields.some(field => {
      const value = String(row[field] ?? '');
      if (field !== 'symbol') return value.toLowerCase().includes(search);
      const pair = formatPair(value).toLowerCase().replace('/', '');
      const term = search.replace('/', '');
      return /^[a-z0-9]+\/?usdt?$/.test(search) ? pair === term : pair.includes(term);
    })),
  );
}
const own = (collection: string, uid: string) => db.collection(collection).where('uid', '==', uid);
async function home(user: Actor) {
  await settleDue(user.uid);
  const [person, funds, active, defaults, settings] = await Promise.all([
    profile(user.uid).get(), wallet(user.uid).get(),
    own('trades', user.uid).where('status', '==', 'open').orderBy('createdAt', 'desc').limit(8).get(),
    defaultSettingsRef().get(), depositSettingsRef(user.uid).get(),
  ]);
  if (!person.exists) requireInvitation();
  const rawProfile = person.data() || {};
  const { withdrawalPinHash, ...safeProfile } = rawProfile as Record<string, unknown>;
  return {
    profile: { ...safeProfile, hasWithdrawalPin: Boolean(withdrawalPinHash) },
    wallet: funds.data(),
    active: active.docs.map(doc => ({ ...doc.data(), id: doc.id })),
    depositSettings: effectiveDepositSettings(defaults.data() ?? {}, settings.data() ?? {}),
    serverTime: Date.now(),
  };
}

async function message(user: Actor, data: Data, asStaff: boolean) {
  const role = asStaff ? supportRole(user) : null;
  const target = asStaff ? identifier(data.uid) : user.uid;
  const content = text(data.message, 1000);
  const result = await mutate(user, data, 'message.send', [target, content, asStaff], async tx => {
    if (role) await checkStaff(tx, user, role);
    const client = await tx.get(profile(target));
    if (role) checkScope(user, client.data());
    else if (!client.exists) fail('failed-precondition', 'Open your workspace before sending a message.');
    const now = Date.now();
    const ref = db.collection('messages').doc();
    tx.create(ref, { uid: target, sender: asStaff ? 'Support' : 'You', message: content, createdAt: now });
    if (asStaff) {
      const notifRef = db.collection('notifications').doc('msg_' + ref.id);
      tx.create(notifRef, {
        uid: target,
        title: 'New Support Message',
        message: content,
        type: 'MESSAGE',
        messageId: ref.id,
        read: false,
        createdAt: now,
        createdBy: user.uid,
      });
      tx.create(db.collection('androidPushJobs').doc(notifRef.id), { uid: target, createdAt: now });
    } else {
      tx.update(client.ref, { latestSupportMessageId: ref.id, supportNeedsReply: FieldValue.delete() });
    }
    return { id: ref.id };
  });
  await bumpSync({ messagesAt: FieldValue.increment(1) }, asStaff ? [target] : []);
  return result;
}

const supportReadRef = (staffUid: string, clientUid: string) =>
  db.collection('staff').doc(staffUid).collection('supportReads').doc(clientUid);

function supportMessageMarker(client?: DocumentData) {
  return typeof client?.latestSupportMessageId === 'string'
    ? client.latestSupportMessageId
    : client?.supportNeedsReply === true ? 'legacy' : null;
}

async function supportThread(user: Actor, data: Data) {
  supportRole(user);
  const uid = identifier(data.uid);
  const client = (await profile(uid).get()).data();
  checkScope(user, client);
  const thread = await page(own('messages', uid), data, ['admin.messages', user.uid, uid]);
  const marker = supportMessageMarker(client);
  const isFirstPage = !data.cursor;
  const containsUnread = marker && (isFirstPage || thread.rows.some((row: Data) => row.sender === 'You' && (marker === 'legacy' || row.id === marker)));
  if (!containsUnread || (await supportReadRef(user.uid, uid).get()).get('marker') === marker) return thread;
  return { ...thread, supportUnreadMarker: marker };
}

async function readSupportMessage(user: Actor, data: Data) {
  const role = supportRole(user);
  const uid = identifier(data.uid);
  const marker = identifier(data.marker);
  const ref = supportReadRef(user.uid, uid);
  const { read, changed } = await db.runTransaction(async tx => {
    await checkStaff(tx, user, role);
    const [client, receipt] = await Promise.all([tx.get(profile(uid)), tx.get(ref)]);
    checkScope(user, client.data());
    if (supportMessageMarker(client.data()) !== marker) return { read: false, changed: false };
    if (receipt.get('marker') === marker) return { read: true, changed: false };
    tx.set(ref, { marker });
    return { read: true, changed: true };
  });
  if (changed) await bumpSync({ messagesAt: FieldValue.increment(1) });
  return { read };
}

async function adminMessageDelete(user: Actor, data: Data) {
  requireRole(user, 'admin');
  const id = identifier(data.id);
  let targetUid = '';
  const result = await mutate(user, data, 'admin.message.delete', [id], async tx => {
    await checkStaff(tx, user, 'admin');
    const ref = db.collection('messages').doc(id);
    const notifId = 'msg_' + id;
    const notifRef = db.collection('notifications').doc(notifId);
    const pushJobRef = db.collection('androidPushJobs').doc(notifId);
    const [msgDoc, notifDoc, pushJobDoc] = await Promise.all([tx.get(ref), tx.get(notifRef), tx.get(pushJobRef)]);
    if (!msgDoc.exists) fail('not-found', 'Message not found.');
    targetUid = String(msgDoc.get('uid') || '');
    const clientRef = profile(targetUid);
    const readRef = supportReadRef(user.uid, targetUid);
    const [clientDoc, readDoc] = await Promise.all([tx.get(clientRef), tx.get(readRef)]);
    const client = clientDoc.data();
    checkScope(user, client);

    const isLatestMarker = client?.latestSupportMessageId === id;
    const isReadMarker = readDoc.get('marker') === id;
    const recentSnap = isLatestMarker || isReadMarker
      ? await tx.get(own('messages', targetUid).orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc').limit(20))
      : null;

    const now = Date.now();
    tx.delete(ref);
    if (notifDoc.exists) tx.delete(notifRef);
    if (msgDoc.get('sender') === 'Support' || notifDoc.exists || pushJobDoc.exists) {
      if (pushJobDoc.exists) tx.delete(pushJobRef);
      tx.set(db.collection('androidPushJobs').doc('cancel_' + notifId + '_' + now), {
        uid: targetUid, notificationId: notifId, action: 'cancel', createdAt: now,
      });
    }
    if ((isLatestMarker || isReadMarker) && recentSnap) {
      const prevClientMsg = recentSnap.docs.find(doc => doc.id !== id && doc.get('sender') === 'You');
      if (isLatestMarker) {
        tx.update(clientRef, {
          latestSupportMessageId: prevClientMsg ? prevClientMsg.id : FieldValue.delete(),
          supportNeedsReply: FieldValue.delete(),
        });
      }
      const nextMarker = isLatestMarker ? prevClientMsg?.id : client?.latestSupportMessageId;
      if (typeof nextMarker === 'string' && nextMarker) tx.set(readRef, { marker: nextMarker });
      else if (readDoc.exists) tx.delete(readRef);
    }
    const preview = String(msgDoc.get('message') || '').trim().slice(0, 80);
    audit(tx, user, targetUid, 'Message deleted', `Deleted message (${String(msgDoc.get('sender') || 'Support')}): ${preview}`, now);
    return { id, deleted: true };
  });
  await bumpSync({ messagesAt: FieldValue.increment(1), auditAt: Date.now() }, targetUid ? [targetUid] : []);
  return result;
}

async function updateProfile(user: Actor, data: Data) {
  const rawName = typeof data.name === 'string' ? data.name.trim() : '';
  const rawPass = typeof data.password === 'string' ? data.password.trim() : '';
  const rawPin = typeof data.withdrawalPin === 'string' ? data.withdrawalPin.trim() : '';
  if (!rawName && !rawPass && !rawPin) fail('invalid-argument', 'Enter a name, new password, or withdrawal PIN to update.');
  if (rawName && (rawName.length < 2 || rawName.length > 50)) fail('invalid-argument', 'Full name must be 2 to 50 characters.');
  if (rawPass && rawPass.length < 6) fail('invalid-argument', 'Password must be at least 6 characters.');
  if (rawPin && (rawPin.length < 4 || rawPin.length > 12)) fail('invalid-argument', 'Withdrawal PIN must be 4 to 12 characters.');

  const updates: Record<string, unknown> = {};
  if (rawName) {
    updates.name = rawName;
    updates.nameSearch = rawName.toLowerCase();
  }
  if (rawPin) {
    updates.withdrawalPinHash = hashWithdrawalPin(rawPin);
  }
  const preparePassword = rawPass ? async () => {
    await assertWriteQuotaAvailable(user.uid);
    await getAuth().updateUser(user.uid, { password: rawPass });
  } : undefined;

  const result = await mutate(user, data, 'profile.update', [rawName, Boolean(rawPass), Boolean(rawPin)], async tx => {
    if (Object.keys(updates).length) tx.update(profile(user.uid), updates);
    if (rawPin) tx.delete(db.collection('pinLimits').doc(user.uid));
    const parts: string[] = [];
    if (rawName) parts.push(`Name changed to ${rawName}`);
    if (rawPass) parts.push('Password updated by client');
    if (rawPin) parts.push('Withdrawal PIN updated by client');
    if (parts.length) {
      audit(tx, user, user.uid, 'Client profile updated', parts.join(', '), Date.now());
    }
    return { ...(rawName ? { name: rawName } : {}), pinUpdated: Boolean(rawPin), passwordUpdated: Boolean(rawPass) };
  }, preparePassword);
  const ts = Date.now();
  await bumpSync({ clientsAt: ts, auditAt: ts }, [user.uid]);
  return result;
}

async function staffQuery(user: Actor, collection: string) {
  let query: Query = db.collection(collection);
  if (user.allClients) return query;
  if (collection === 'profiles') return query.where('assignedTo', '==', user.uid);
  const assigned = (await db.collection('profiles').where('assignedTo', '==', user.uid).limit(31).get()).docs;
  if (assigned.length > 30) fail('failed-precondition', 'This staff scope exceeds the prototype assignment limit.');
  return query.where('uid', 'in', assigned.length ? assigned.map(doc => doc.id) : ['__empty_staff_scope__']);
}

async function adminOverview(user: Actor) {
  const [clients, trades, funding, staffProfile, staffAccount] = await Promise.all([
    staffQuery(user, 'profiles'), staffQuery(user, 'trades'), staffQuery(user, 'funding'),
    profile(user.uid).get(),
    user.staff.includes('admin') ? db.collection('staff').doc(user.uid).get() : null,
  ]);
  const [clientCount, tradeCount, deposits, withdrawals] = await Promise.all([
    clients.count().get(), trades.where('status', '==', 'open').count().get(),
    funding.where('kind', '==', 'deposit').where('status', '==', 'pending').count().get(),
    funding.where('kind', '==', 'withdrawal').where('status', '==', 'pending').count().get(),
  ]);
  const computeAssets = user.staff.includes('admin') || user.staff.includes('finance');
  const [recent, pending, totalClientAssets] = await Promise.all([
    user.staff.includes('admin') ? trades.orderBy('createdAt', 'desc').limit(4).get() : null,
    user.staff.includes('finance') ? funding.where('status', '==', 'pending').orderBy('createdAt', 'desc').limit(4).get() : null,
    computeAssets ? (async () => {
      if (user.allClients) {
        const [agg, staffSnap] = await Promise.all([
          db.collection('wallets').aggregate({ total: AggregateField.sum('available') }).get(),
          db.collection('staff').where('active', '==', true).get(),
        ]);
        let total = Number(agg.data().total || 0);
        if (staffSnap.docs.length) {
          const staffWallets = await getAllDocs(staffSnap.docs.map(d => wallet(d.id)));
          for (const w of staffWallets) total -= Number(w.get('available') || 0);
        }
        return Math.max(0, total);
      }
      const [assignedSnap, staffSnap] = await Promise.all([
        db.collection('profiles').where('assignedTo', '==', user.uid).select().get(),
        db.collection('staff').where('active', '==', true).get(),
      ]);
      const staffIds = new Set(staffSnap.docs.map(d => d.id));
      const clientUids = assignedSnap.docs.map(d => d.id).filter(id => !staffIds.has(id));
      if (!clientUids.length) return 0;
      const walletDocs = await getAllDocs(clientUids.map(wallet));
      return walletDocs.reduce((sum, doc) => sum + Number(doc.get('available') || 0), 0);
    })() : Promise.resolve(undefined),
  ]);
  return {
    clients: clientCount.data().count,
    trades: tradeCount.data().count,
    deposits: deposits.data().count,
    withdrawals: withdrawals.data().count,
    ...(totalClientAssets !== undefined ? { totalClientAssets } : {}),
    invitationCode: staffProfile.get('invitation_code') || '',
    fundedInvitationCode: staffAccount?.get('fundedInvitationCode') || '',
    fundedInvitationVersion: staffAccount?.get('fundedInvitationVersion') ?? 0,
    recent: recent?.docs.map(doc => ({ ...doc.data(), id: doc.id })) ?? [],
    pending: pending?.docs.map(doc => ({ ...doc.data(), id: doc.id })) ?? []
  };
}
async function adminBadges(user: Actor) {
  const funding = await staffQuery(user, 'funding');
  const [deposits, withdrawals] = await Promise.all([
    funding.where('kind', '==', 'deposit').where('status', '==', 'pending').count().get(),
    funding.where('kind', '==', 'withdrawal').where('status', '==', 'pending').count().get(),
  ]);
  return { deposits: deposits.data().count, withdrawals: withdrawals.data().count };
}
async function adminInviteRefresh(user: Actor, data: Data) {
  const kind = data.kind ?? 'standard';
  if (kind !== 'standard' && kind !== 'funded') fail('invalid-argument', 'Choose an invitation code type.');
  const funded = kind === 'funded';
  if (funded) requireRole(user, 'admin');
  const result = await mutate(user, data, 'admin.invite.refresh', [kind], async tx => {
    const staff = await checkStaff(tx, user, funded ? 'admin' : user.staff[0]);
    const replacement = funded
      ? await unusedFundedInviteCode(tx, staff.get('fundedInvitationCode') || '')
      : undefined;
    const generated = replacement ? replaceFundedInviteCode(tx, staff, replacement) : { code: generateInviteCode() };
    if (!funded) {
      tx.set(profile(user.uid), { invitation_code: generated.code }, { merge: true });
    }
    audit(tx, user, user.uid, 'Invitation code refreshed', funded ? '2000 Invitation Code generated' : 'Client Invitation Code generated', Date.now());
    return generated;
  });
  await bumpSync({ auditAt: Date.now() });
  return result;
}
async function clientView(user: Actor, data: Data) {
  const uid = identifier(data.uid);
  const state = (await profile(uid).get()).data();
  checkScope(user, state);
  const funds = user.staff.some(role => role !== 'support') ? (await wallet(uid).get()).data() : undefined;
  const activity = await page(own(user.staff.some(role => role !== 'support') ? 'ledger' : 'messages', uid), data, ['client', user.uid, uid]);
  return { profile: sanitizeProfileForStaff(state), wallet: funds ?? null, activity };
}

function reportDate(value: unknown) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
    fail('invalid-argument', 'Choose valid report dates.');
  }
  return value;
}

function reportActivity(collection: string, uid: string, period: ClientReportPeriod) {
  let query = own(collection, uid);
  if (period.from !== null) query = query.where('createdAt', '>=', period.from);
  if (period.until !== null) query = query.where('createdAt', '<', period.until);
  return period.from !== null || period.until !== null ? query.orderBy('createdAt', 'desc') : query;
}

async function clientReport(user: Actor, data: Data): Promise<ClientReport> {
  if (!user.staff.includes('admin') && !user.staff.includes('finance')) {
    fail('permission-denied', 'You do not have access to client financial reports.');
  }
  const uid = identifier(data.uid);
  const period = { from: reportDate(data.from), until: reportDate(data.until) };
  if (period.from !== null && period.until !== null && period.from >= period.until) {
    fail('invalid-argument', 'The end date must be on or after the start date.');
  }

  return db.runTransaction(async tx => {
    const [client, staffAccount] = await Promise.all([tx.get(profile(uid)), tx.get(db.collection('staff').doc(uid))]);
    const state = client.data();
    checkScope(user, state);
    if (staffAccount.get('active') === true) fail('permission-denied', 'This account does not have a client report.');

    // Use the existing client activity indexes and read only the fields needed for the totals.
    const [funds, trades, funding] = await Promise.all([
      tx.get(wallet(uid)),
      tx.get(reportActivity('trades', uid, period).select('status', 'outcome', 'pnl')),
      tx.get(reportActivity('funding', uid, period).where('status', '==', 'approved').select('kind', 'amount')),
    ]);

    let netProfit = 0, wins = 0, losses = 0;
    for (const trade of trades.docs) {
      if (trade.get('status') !== 'settled') continue;
      netProfit += Number(trade.get('pnl') ?? 0);
      if (trade.get('outcome') === 'win') wins++;
      if (trade.get('outcome') === 'loss') losses++;
    }
    let deposits = 0, withdrawals = 0;
    for (const request of funding.docs) {
      if (request.get('kind') === 'deposit') deposits += Number(request.get('amount') ?? 0);
      if (request.get('kind') === 'withdrawal') withdrawals += Number(request.get('amount') ?? 0);
    }
    const available = Number(funds.get('available') ?? 0);
    const held = Number(funds.get('held') ?? 0);
    const freeze = walletFreeze(available, state ?? {});
    const status = freeze.kind === 'account' ? 'Frozen'
      : freeze.kind !== 'none' || state?.tradeEnabled === false || state?.withdrawalEnabled === false ? 'Restricted' : 'Active';

    return {
      generatedAt: Date.now(), period,
      client: {
        uid, number: isClientNumber(state?.clientNumber) ? state.clientNumber : null,
        name: String(state?.name || 'Client'), email: String(state?.email || ''), status,
        vipLevel: String(state?.vipLevel || 'VIP1'), reputation: Number(state?.reputationScore ?? 100),
        currency: String(state?.currency || 'INR'),
      },
      available, held, netProfit, deposits, withdrawals, trades: trades.size, wins, losses,
    };
  }, { readOnly: true });
}

async function assignClientNumbers(user: Actor, uids: string[]) {
  if (!uids.length) return new Map<string, number>();
  return db.runTransaction(async tx => {
    const clients = await tx.getAll(...uids.map(profile));
    const assigned = new Map<string, number>();
    const missing: DocumentSnapshot[] = [];
    for (const client of clients) {
      checkScope(user, client.data());
      const number = client.get('clientNumber');
      if (isClientNumber(number)) assigned.set(client.id, number);
      else missing.push(client);
    }
    if (missing.length) {
      let number = await reserveClientNumbers(tx, missing.length);
      for (const client of missing) {
        tx.update(client.ref, { clientNumber: number });
        assigned.set(client.id, number++);
      }
    }
    return assigned;
  });
}

async function resolveClientRoute(user: Actor, data: Data) {
  const reference = identifier(data.reference);
  const number = parseClientNumber(reference);
  const matches = number === undefined ? null : await db.collection('profiles').where('clientNumber', '==', number).limit(2).get();
  if (matches && matches.size > 1) fail('failed-precondition', 'The client number is duplicated.');
  const client = matches?.docs[0] ?? await profile(reference).get();
  checkScope(user, client.data());
  if ((await db.collection('staff').doc(client.id).get()).get('active') === true) {
    fail('permission-denied', 'This account does not have a client page.');
  }
  const current = client.get('clientNumber');
  const clientNumber = isClientNumber(current) ? current : (await assignClientNumbers(user, [client.id])).get(client.id);
  if (!isClientNumber(clientNumber)) fail('internal', 'The client number could not be assigned.');
  return { uid: client.id, clientNumber };
}
async function adminUpdate(user: Actor, data: Data, adjusting: boolean) {
  const role = adjusting ? 'finance' : 'admin';
  requireRole(user, role);
  const uid = identifier(data.uid);
  const delta = adjusting ? cents(data.amount, true) : 0;
  const rawReason = typeof data.reason === 'string' ? data.reason.trim() : '';
  const ledgerReason = adjusting
    ? (rawReason ? rawReason.slice(0, 240) : (delta > 0 ? 'Funds added by admin' : 'Funds deducted by admin'))
    : text(data.reason, 240, 3);
  const tradeEnabled = data.tradeEnabled === true, withdrawalEnabled = data.withdrawalEnabled === true;
  if (!adjusting && (typeof data.tradeEnabled !== 'boolean' || typeof data.withdrawalEnabled !== 'boolean')) fail('invalid-argument', 'Invalid restriction.');
  const result = await mutate(user, data, adjusting ? 'admin.adjust' : 'admin.restrict', [uid, ledgerReason, delta, tradeEnabled, withdrawalEnabled], async tx => {
    await checkStaff(tx, user, role);
    const current = (await tx.get(profile(uid))).data();
    checkScope(user, current);
    const now = Date.now();
    let auditReason = ledgerReason;
    if (adjusting) {
      changeFunds(tx, uid, (await tx.get(wallet(uid))).data(), delta, 0);
      ledger(tx, uid, db.collection('ledger').doc().id, 'Staff adjustment', delta, 0, now, ledgerReason);
      const amtText = '₹' + (Math.abs(delta) / 100).toFixed(2);
      auditReason = `Balance updated: ${delta > 0 ? '+' : '-'}${amtText}${rawReason ? ' — ' + rawReason.slice(0, 180) : ''}`;
    } else {
      const diffs: string[] = [];
      if (Boolean(current?.tradeEnabled) !== tradeEnabled) diffs.push(`Trading: ${tradeEnabled ? 'enabled' : 'disabled'}`);
      if (Boolean(current?.withdrawalEnabled) !== withdrawalEnabled) diffs.push(`Withdrawals: ${withdrawalEnabled ? 'enabled' : 'disabled'}`);
      auditReason = (diffs.length ? diffs.join(', ') + ' — ' : '') + ledgerReason;
      tx.update(profile(uid), { tradeEnabled, withdrawalEnabled });
    }
    audit(tx, user, uid, adjusting ? 'Balance updated' : 'Restrictions updated', auditReason, now);
    return { uid };
  });
  const ts = Date.now();
  await bumpSync({ clientsAt: ts, auditAt: ts }, [uid]);
  return result;
}

async function adminClientUpdate(user: Actor, data: Data) {
  requireRole(user, 'admin');
  const uid = identifier(data.uid);
  const updates: Record<string, unknown> = {};
  if (typeof data.name === 'string' && data.name.trim()) {
    updates.name = data.name.trim().slice(0, 60);
    updates.nameSearch = String(updates.name).toLowerCase();
  }
  if (typeof data.vipLevel === 'string' && data.vipLevel.trim()) updates.vipLevel = data.vipLevel.trim().slice(0, 20);
  if (typeof data.reputationScore === 'number' && Number.isFinite(data.reputationScore)) {
    updates.reputationScore = Math.max(0, Math.min(1000, Math.round(data.reputationScore)));
  }
  if (typeof data.tradeEnabled === 'boolean') updates.tradeEnabled = data.tradeEnabled;
  if (typeof data.withdrawalEnabled === 'boolean') updates.withdrawalEnabled = data.withdrawalEnabled;
  if (typeof data.frozen === 'boolean') updates.frozen = data.frozen;
  if (typeof data.freezeAmount === 'boolean') updates.freezeAmount = data.freezeAmount;
  if (data.frozenAmount !== undefined) {
    const requested = data.frozenAmount;
    const amount = typeof requested === 'number' ? Math.round(requested * 100) : NaN;
    if (typeof requested !== 'number' || !Number.isSafeInteger(amount) || (requested !== 0 && requested < 0.01)) {
      fail('invalid-argument', 'Enter a valid amount to freeze.');
    }
    updates.frozenAmount = amount;
  }
  if (typeof data.currency === 'string' && data.currency.trim()) updates.currency = data.currency.trim().slice(0, 10);
  if (typeof data.tradeMode === 'string' && ['auto', 'win', 'loss'].includes(data.tradeMode.toLowerCase())) {
    updates.tradeMode = data.tradeMode.toLowerCase();
  }
  if (typeof data.withdrawalPin === 'string' && data.withdrawalPin.trim()) {
    updates.withdrawalPinHash = hashWithdrawalPin(data.withdrawalPin.trim());
  }
  const newPassword = typeof data.password === 'string' && data.password.trim() ? data.password.trim() : '';
  if (newPassword && newPassword.length < 6) fail('invalid-argument', 'Login password must be at least 6 characters.');
  if (!Object.keys(updates).length && !newPassword) fail('invalid-argument', 'No fields to update.');

  const preparePassword = newPassword ? async () => {
    await assertWriteQuotaAvailable(user.uid);
    const [targetDoc, targetStaff] = await db.getAll(profile(uid), db.collection('staff').doc(uid));
    if (targetStaff.exists && targetStaff.get('active') === true) {
      fail('permission-denied', 'Staff accounts cannot be modified through client management.');
    }
    checkScope(user, targetDoc.data());
    await getAuth().updateUser(uid, { password: newPassword });
  } : undefined;

  const result = await mutate(user, data, 'admin.client.update', [uid, updates, Boolean(newPassword)], async tx => {
    await checkStaff(tx, user, 'admin');
    const [targetDoc, targetStaff] = await Promise.all([tx.get(profile(uid)), tx.get(db.collection('staff').doc(uid))]);
    if (targetStaff.exists && targetStaff.get('active') === true) {
      fail('permission-denied', 'Staff accounts cannot be modified through client management.');
    }
    const current = targetDoc.data();
    checkScope(user, current);
    const changes: string[] = [];
    if (updates.name !== undefined && updates.name !== current?.name) {
      changes.push(`Name updated: ${String(current?.name || '—')} → ${String(updates.name)}`);
    }
    if (newPassword) changes.push('Login password changed');
    if (updates.withdrawalPinHash !== undefined) changes.push('Withdrawal PIN changed');
    if (updates.vipLevel !== undefined && updates.vipLevel !== current?.vipLevel) {
      changes.push(`VIP Level updated: ${String(current?.vipLevel || 'VIP1')} → ${String(updates.vipLevel)}`);
    }
    if (updates.reputationScore !== undefined && Number(updates.reputationScore) !== Number(current?.reputationScore ?? 100)) {
      changes.push(`Reputation score updated: ${Number(current?.reputationScore ?? 100)} → ${Number(updates.reputationScore)}`);
    }
    if (updates.tradeEnabled !== undefined && Boolean(updates.tradeEnabled) !== Boolean(current?.tradeEnabled)) {
      changes.push(`Trading ${updates.tradeEnabled ? 'enabled' : 'disabled'}`);
    }
    if (updates.withdrawalEnabled !== undefined && Boolean(updates.withdrawalEnabled) !== Boolean(current?.withdrawalEnabled)) {
      changes.push(`Withdrawals ${updates.withdrawalEnabled ? 'enabled' : 'disabled'}`);
    }
    if (updates.frozen !== undefined && Boolean(updates.frozen) !== Boolean(current?.frozen)) {
      changes.push(`Account ${updates.frozen ? 'frozen' : 'unfrozen'}`);
    }
    if (updates.freezeAmount !== undefined && Boolean(updates.freezeAmount) !== Boolean(current?.freezeAmount)) {
      changes.push(`Amount freeze ${updates.freezeAmount ? 'enabled' : 'disabled'}`);
    }
    if (updates.frozenAmount !== undefined && updates.frozenAmount !== (current?.frozenAmount ?? 0)) {
      changes.push(`Frozen amount updated to ${(Number(updates.frozenAmount) / 100).toFixed(2)}`);
    }
    if (updates.currency !== undefined && updates.currency !== (current?.currency || 'INR')) {
      changes.push(`Currency updated: ${String(current?.currency || 'INR')} → ${String(updates.currency)}`);
    }
    if (updates.tradeMode !== undefined && String(updates.tradeMode) !== String(current?.tradeMode || 'auto').toLowerCase()) {
      changes.push(`Trade mode updated: ${String(current?.tradeMode || 'auto').toUpperCase()} → ${String(updates.tradeMode).toUpperCase()}`);
    }
    if (Object.keys(updates).length) tx.update(profile(uid), updates);
    if (updates.withdrawalPinHash !== undefined) tx.delete(db.collection('pinLimits').doc(uid));
    const auditReason = changes.length ? changes.join(', ') : 'Profile saved (no field changes)';
    audit(tx, user, uid, 'Profile updated', auditReason, Date.now());
    return { uid };
  }, preparePassword);
  const ts = Date.now();
  await bumpSync({ clientsAt: ts, auditAt: ts }, [uid]);
  return result;
}

async function adminClientCreate(user: Actor, data: Data) {
  requireRole(user, 'admin');
  const name = text(data.name, 60, 2);
  const email = text(data.email, 120, 5).toLowerCase();
  const password = text(data.password, 128, 6);
  const vipLevel = typeof data.vipLevel === 'string' && data.vipLevel.trim() ? data.vipLevel.trim().slice(0, 20) : 'Unverified';
  const reputationScore = typeof data.reputationScore === 'number' && Number.isFinite(data.reputationScore)
    ? Math.max(0, Math.min(1000, Math.round(data.reputationScore))) : 100;
  const tradeEnabled = data.tradeEnabled !== false;
  const withdrawalEnabled = data.withdrawalEnabled !== false;
  const frozen = data.frozen === true;
  const created = await getAuth().createUser({ email, password, displayName: name });
  const now = Date.now();
  await db.runTransaction(async tx => {
    await checkStaff(tx, user, 'admin');
    const clientNumber = await reserveClientNumbers(tx, 1);
    tx.create(profile(created.uid), {
      uid: created.uid,
      clientNumber,
      email,
      name,
      nameSearch: name.toLowerCase(),
      invitation_code: '',
      createdAt: now,
      tradeEnabled,
      withdrawalEnabled,
      frozen,
      freezeAmount: false,
      vipLevel,
      reputationScore,
      tradeMode: 'auto',
      assignedTo: user.allClients ? '' : user.uid,
    });
    tx.create(wallet(created.uid), { available: 0, held: 0 });
    audit(tx, user, created.uid, 'Client created', `Created client account: ${name} (${email})`, now);
  });
  await bumpSync({ clientsAt: now, auditAt: now });
  return { uid: created.uid };
}

async function adminNotificationsList(user: Actor, data: Data) {
  if (!user.staff.includes('admin') && !user.staff.includes('support')) {
    fail('permission-denied', 'Your staff role cannot perform this action.');
  }
  const uid = identifier(data.uid);
  checkScope(user, (await profile(uid).get()).data());
  const snap = await db.collection('notifications').where('uid', '==', uid).limit(50).get();
  const rows = snap.docs
    .map(doc => ({ ...doc.data(), id: doc.id }))
    .sort((a: Data, b: Data) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return { rows };
}

async function adminNotificationPush(user: Actor, data: Data) {
  if (!user.staff.includes('admin') && !user.staff.includes('support')) {
    fail('permission-denied', 'Your staff role cannot perform this action.');
  }
  const uid = identifier(data.uid);
  const title = text(data.title, 100, 1);
  const message = text(data.message, 1000, 1);
  const role = user.staff.includes('admin') ? 'admin' : 'support';
  const result = await mutate(user, data, 'admin.notifications.push', [uid, title, message], async tx => {
    await checkStaff(tx, user, role);
    checkScope(user, (await tx.get(profile(uid))).data());
    const ref = db.collection('notifications').doc();
    const now = Date.now();
    tx.create(ref, { uid, title, message, read: false, createdAt: now, createdBy: user.uid });
    tx.create(db.collection('androidPushJobs').doc(ref.id), { uid, createdAt: now });
    audit(tx, user, uid, 'Notification pushed', `Notification pushed: ${title}`, now);
    return { id: ref.id };
  });
  await bumpSync({ auditAt: Date.now() }, [uid]);
  return result;
}

async function updateAndroidPushDevice(user: Actor, data: Data, registering: boolean) {
  const installation = text(data.installation, 36, 36);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(installation)) {
    fail('invalid-argument', 'Invalid Android installation.');
  }
  const token = registering ? text(data.token, 512, 16) : '';
  if (registering && !/^[A-Za-z0-9:_-]+$/.test(token)) fail('invalid-argument', 'Invalid Android notification token.');
  const rawVersion = Number(data.versionCode);
  const versionCode = Number.isSafeInteger(rawVersion) && rawVersion > 0 ? rawVersion : 0;
  const device = db.collection('androidPushDevices').doc(digest(installation));
  await db.runTransaction(async tx => {
    const current = await tx.get(device);
    if (registering) {
      const storedVersion = Number(current.get('appVersionCode') || 0);
      const nextVersion = versionCode > 0 ? versionCode : storedVersion;
      if (current.get('uid') !== user.uid || current.get('token') !== token || (versionCode > 0 && storedVersion !== versionCode)) {
        tx.set(device, nextVersion > 0
          ? { uid: user.uid, token, appVersionCode: nextVersion, updatedAt: Date.now() }
          : { uid: user.uid, token, updatedAt: Date.now() });
      }
    } else if (current.get('uid') === user.uid) {
      tx.delete(device);
    }
  });
  return { registered: registering };
}

export const deliverAndroidPush = onDocumentCreated({ document: 'androidPushJobs/{id}', region, retry: true }, async event => {
  if (local || !event.data) return;
  const job = event.data.ref;
  const id = event.params.id;
  const pending = await job.get();
  if (!pending.exists) return;
  const uid = String(pending.get('uid') || '');
  const action = String(pending.get('action') || '');
  const targetId = action === 'cancel' ? String(pending.get('notificationId') || '') : id;
  const ttl = 24 * 60 * 60 * 1000 - (Date.now() - Number(pending.get('createdAt') || 0));
  if (ttl <= 0 || !uid || !targetId) {
    await job.delete();
    return;
  }

  let payload: Record<string, string>;
  if (action === 'cancel') {
    payload = { id: targetId, uid, action: 'cancel' };
  } else {
    const notification = await db.collection('notifications').doc(targetId).get();
    if (!notification.exists || notification.get('uid') !== uid) {
      await job.delete();
      return;
    }
    payload = { id: targetId, uid, title: String(notification.get('title')), body: String(notification.get('message')) };
  }

  const devices = (await db.collection('androidPushDevices').where('uid', '==', uid).limit(100).get()).docs;
  if (devices.length) {
    const tokens = devices.map(device => String(device.get('token')));
    const batch = await getMessaging().sendEachForMulticast({
      tokens,
      data: payload,
      android: { priority: 'high', ttl },
    });
    const unregistered = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);
    const retryable = new Set(['messaging/server-unavailable', 'messaging/internal-error', 'messaging/unknown-error',
      'messaging/message-rate-exceeded', 'messaging/device-message-rate-exceeded', 'messaging/quota-exceeded']);
    let retry = false;
    await Promise.all(batch.responses.map(async (response, index) => {
      if (response.success) return;
      const code = response.error?.code || 'messaging/unknown-error';
      if (retryable.has(code)) retry = true;
      else if (unregistered.has(code)) {
        const device = devices[index].ref;
        await db.runTransaction(async tx => {
          const current = await tx.get(device);
          if (current.get('uid') === uid && current.get('token') === tokens[index]) tx.delete(device);
        });
      } else {
        logger.error('Android notification could not be sent', { notificationId: targetId, action: action || 'notify', code });
      }
    }));
    if (retry) throw new Error('Android notification delivery will be retried.');
  }
  await job.delete();
});

async function adminNotificationDelete(user: Actor, data: Data) {
  if (!user.staff.includes('admin') && !user.staff.includes('support')) {
    fail('permission-denied', 'Your staff role cannot perform this action.');
  }
  const id = identifier(data.id);
  const role = user.staff.includes('admin') ? 'admin' : 'support';
  let targetUid = '';
  const result = await mutate(user, data, 'admin.notifications.delete', [id], async tx => {
    await checkStaff(tx, user, role);
    const ref = db.collection('notifications').doc(id);
    const pushJobRef = db.collection('androidPushJobs').doc(id);
    const [doc, pushJobDoc] = await Promise.all([tx.get(ref), tx.get(pushJobRef)]);
    if (!doc.exists) fail('not-found', 'Notification not found.');
    targetUid = String(doc.get('uid') || '');
    checkScope(user, (await tx.get(profile(targetUid))).data());
    const now = Date.now();
    tx.delete(ref);
    if (pushJobDoc.exists) tx.delete(pushJobRef);
    tx.set(db.collection('androidPushJobs').doc('cancel_' + id + '_' + now), {
      uid: targetUid, notificationId: id, action: 'cancel', createdAt: now,
    });
    audit(tx, user, targetUid, 'Notification removed', `Notification removed: ${String(doc.get('title') || id)}`, now);
    return { id, deleted: true };
  });
  await bumpSync({ auditAt: Date.now() }, [targetUid]);
  return result;
}

async function enrichWithProfiles(rows: Data[]) {
  const uids = [...new Set(rows.map(r => String(r.uid || '')).filter(Boolean))];
  if (!uids.length) return rows;
  const profileMap = new Map<string, { name: string; email: string }>();
  const docs = await getAllDocs(uids.map(uid => profile(uid)));
  for (const doc of docs) {
    if (doc.exists) profileMap.set(doc.id, { name: String(doc.get('name') || ''), email: String(doc.get('email') || '') });
  }
  return rows.map(r => {
    const p = profileMap.get(String(r.uid || ''));
    return p ? { ...r, clientName: p.name, clientEmail: p.email } : r;
  });
}

async function enrichAuditRows(rows: Data[]) {
  if (!rows.length) return rows;
  const clientUids = [...new Set(rows.map(r => String(r.uid || '')).filter(Boolean))];
  const actorUids = [...new Set(rows.map(r => String(r.actor || '')).filter(Boolean))];
  const allUids = [...new Set([...clientUids, ...actorUids])];
  const profileMap = new Map<string, { name: string; email: string }>();
  const docs = await getAllDocs(allUids.map(uid => profile(uid)));
  for (const doc of docs) {
    if (doc.exists) profileMap.set(doc.id, { name: String(doc.get('name') || ''), email: String(doc.get('email') || '') });
  }
  const missingActors = actorUids.filter(uid => !profileMap.get(uid)?.name);
  const actorNameMap = new Map<string, string>();
  for (const uid of actorUids) {
    const p = profileMap.get(uid);
    if (p?.name) actorNameMap.set(uid, p.name);
  }
  if (missingActors.length) {
    const staffDocs = await getAllDocs(missingActors.map(uid => db.collection('staff').doc(uid)));
    const stillMissing: string[] = [];
    for (const doc of staffDocs) {
      const staffName = String(doc.get('name') || doc.get('displayName') || '').trim();
      if (staffName) actorNameMap.set(doc.id, staffName);
      else stillMissing.push(doc.id);
    }
    if (stillMissing.length) {
      try {
        const authRes = await getAuth().getUsers(stillMissing.slice(0, 100).map(uid => ({ uid })));
        for (const u of authRes.users) {
          const resolved = u.displayName || (u.email ? u.email.split('@')[0] : '') || '';
          if (resolved) actorNameMap.set(u.uid, resolved);
        }
      } catch { /* Fallback cleanly if Auth batch lookup unavailable. */ }
    }
  }
  return rows.map(r => {
    const uid = String(r.uid || '');
    const actorId = String(r.actor || '');
    const client = profileMap.get(uid);
    const actorName = actorNameMap.get(actorId) || profileMap.get(actorId)?.email || '';
    return {
      ...r,
      clientName: client?.name || '',
      clientEmail: client?.email || '',
      actorName,
    };
  });
}

export const workspace = onCall({ region, enforceAppCheck: local ? false : requireAppCheck, maxInstances: 20 }, async request => {
  const data = record(request.data);
  const op = text(data.op, 64);
  const isAdminOp = op.startsWith('admin.');
  const user = await actor(request, isAdminOp);
  enforceMemoryRate((isAdminOp ? 'staff:' : 'client:') + user.uid, isAdminOp ? 300 : 120);
  const sessionExpiresAt = isAdminOp ? requireStaffSession(request.auth?.token.auth_time) : 0;

  // For client ops, verify the caller is NOT a staff member (belt + suspenders check in addition to upsertProfile guard).
  // This prevents a staff account from using the client API even if they already have a stale profile document.
  if (!isAdminOp) {
    const staff = db.collection('staff').doc(user.uid);
    const [staffDoc, client] = op === 'access' || op === 'home' ? [await staff.get()] : await db.getAll(staff, profile(user.uid));
    if (staffDoc.exists && staffDoc.get('active') === true) {
      fail('permission-denied', 'Staff accounts cannot access the client workspace. Use the admin panel.');
    }
    if (client && !client.exists) requireInvitation();
  }

  switch (op) {
    case 'access': {
      const nameParam = typeof data.name === 'string' ? data.name : undefined;
      const inviteCodeParam = typeof data.inviteCode === 'string' ? data.inviteCode : undefined;
      await upsertProfile(user.uid, request.auth?.token.email || '', nameParam, inviteCodeParam);
      return home(user);
    }
    case 'home': return home(user);
    case 'client.activity': return recordClientActivity(user.uid, data.ageMs);
    case 'trade.place': return placeTrade(user, data);
    case 'funding.request': return askFunding(user, data);
    case 'profile.update': return updateProfile(user, data);
    case 'androidPush.register': return updateAndroidPushDevice(user, data, true);
    case 'androidPush.unregister': return updateAndroidPushDevice(user, data, false);
    case 'notifications.read': {
      const notifId = typeof data.id === 'string' && data.id.trim() ? identifier(data.id) : null;
      return mutate(user, data, op, notifId ? [notifId] : null, async tx => {
        const readAt = Date.now();
        if (notifId) {
          const ref = db.collection('notifications').doc(notifId);
          const doc = await tx.get(ref);
          if (!doc.exists || String(doc.get('uid') || '') !== user.uid) {
            fail('not-found', 'Notification not found.');
          }
          tx.update(ref, { read: true, readAt });
          return { id: notifId, readAt };
        }
        tx.update(profile(user.uid), { notificationReadAt: readAt });
        return { readAt };
      });
    }
    case 'notifications.clear':
      return mutate(user, data, op, null, async tx => {
        const now = Date.now();
        tx.update(profile(user.uid), { notificationClearAt: now, notificationReadAt: now });
        return { clearedAt: now };
      });
    case 'message.send': return message(user, data, false);
    case 'list': {
      const list = text(data.list, 20);
      if (!['trades', 'funding', 'ledger', 'messages', 'notifications'].includes(list)) fail('invalid-argument', 'Invalid list.');
      if (list === 'trades' || list === 'ledger') await settleDue(user.uid);
      if (list === 'notifications') {
        const [snap, userSnap] = await Promise.all([
          db.collection('notifications').where('uid', '==', user.uid).limit(60).get(),
          profile(user.uid).get(),
        ]);
        const clearAt = Number(userSnap.get('notificationClearAt') || 0);
        const rows = snap.docs
          .map(doc => ({ ...doc.data(), id: doc.id }) as Data)
          .filter(row => Number(row.createdAt || 0) > clearAt)
          .sort((a: Data, b: Data) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
        return { rows, cursor: null };
      }
      return page(own(list, user.uid), data, [list, user.uid]);
    }
    case 'admin.access': return { roles: user.staff, serverTime: Date.now(), sessionExpiresAt };
    case 'admin.dashboard': return adminOverview(user);
    case 'admin.badges': return adminBadges(user);
    case 'admin.invite.refresh': return adminInviteRefresh(user, data);
    case 'admin.clients.activity': return adminClientActivity(user, data.uids);
    case 'admin.clients': {
      const search = adminSearchTerm(data.search);
      const query = await staffQuery(user, 'profiles');

      // Load all active staff UIDs so we can exclude them from the client list.
      const staffSnap = await db.collection('staff').where('active', '==', true).get();
      const staffUids = new Set(staffSnap.docs.map(d => d.id));

      let result: { rows: Data[]; cursor: string | null };
      if (search) {
        const number = parseClientNumber(search);
        const [snap, exact] = await Promise.all([
          query.orderBy('createdAt', 'desc').limit(500).get(),
          number === undefined ? null : query.where('clientNumber', '==', number).limit(1).get(),
        ]);
        const first = exact?.docs[0];
        const candidates = first ? [first, ...snap.docs.filter(doc => doc.id !== first.id)] : snap.docs;
        const matched = candidates
          .map(doc => ({ ...doc.data(), id: doc.id }))
          .filter((row: Data) => {
            if (staffUids.has(String(row.id || ''))) return false; // exclude staff
            const uid = String(row.id || '').toLowerCase();
            const name = String(row.name || '').toLowerCase();
            const email = String(row.email || '').toLowerCase();
            return (number !== undefined && row.clientNumber === number) || uid.includes(search) || name.includes(search) || email.includes(search);
          })
          .slice(0, 25);
        result = { rows: matched, cursor: null };
      } else {
        const rawResult = await page(query, data, [op, user.uid, ''], 'createdAt', false);
        rawResult.rows = rawResult.rows.filter((row: Data) => !staffUids.has(String(row.id || '')));
        result = rawResult;
      }
      // Enrich with wallet balances and the signed-in staff member's unread chats.
      const uids = result.rows.map(r => String(r.id));
      const chatEnabled = user.staff.some(role => role === 'admin' || role === 'support');
      const unreadCandidates = chatEnabled
        ? result.rows.filter(row => supportMessageMarker(row)).map(row => supportReadRef(user.uid, String(row.id)))
        : [];
      const [walletDocs, readDocs, numbers] = await Promise.all([
        getAllDocs(uids.map(wallet)),
        unreadCandidates.length ? getAllDocs(unreadCandidates) : Promise.resolve([]),
        assignClientNumbers(user, result.rows.filter(row => !isClientNumber(row.clientNumber)).map(row => String(row.id))),
      ]);
      const walletMap = new Map(walletDocs.map(doc => [doc.id, doc.data()]));
      const readMarkers = new Map(readDocs.map(doc => [doc.id, doc.get('marker')]));
      result.rows = result.rows.map(row => {
        const uid = String(row.id);
        const marker = chatEnabled ? supportMessageMarker(row) : null;
        const { withdrawalPinHash, ...safeRow } = row;
        return {
          ...safeRow,
          hasWithdrawalPin: Boolean(withdrawalPinHash),
          clientNumber: numbers.get(uid) ?? row.clientNumber,
          balance: walletMap.get(uid)?.available ?? 0,
          supportUnreadMarker: marker && marker !== readMarkers.get(uid) ? marker : null,
        };
      });
      return result;
    }
    case 'admin.depositSettings': return readClientDepositSettings(user, identifier(data.uid));
    case 'admin.depositSettings.update': return updateClientDepositSettings(user, data);
    case 'admin.funding': {
      requireRole(user, 'finance');
      const kind = data.kind, status = data.status;
      if ((kind !== 'deposit' && kind !== 'withdrawal') || !['pending', 'approved', 'rejected', 'cancelled', 'all'].includes(String(status))) fail('invalid-argument', 'Invalid filter.');
      let query = (await staffQuery(user, 'funding')).where('kind', '==', kind);
      if (status !== 'all') query = query.where('status', '==', status);
      return adminListPage(query, data, [op, user.uid, kind, status], enrichWithProfiles, ['referenceNumber', 'method', 'status']);
    }
    case 'admin.trades': {
      requireRole(user, 'admin');
      return adminListPage(await staffQuery(user, 'trades'), data, [op, user.uid], enrichWithProfiles, ['symbol', 'direction', 'status', 'outcome']);
    }
    case 'admin.audit': {
      requireRole(user, 'admin');
      return adminListPage(await staffQuery(user, 'audit'), data, [op, user.uid], enrichAuditRows, ['actor', 'actorName', 'event', 'reason']);
    }
    case 'admin.client.resolve': return resolveClientRoute(user, data);
    case 'admin.client': return clientView(user, data);
    case 'admin.client.report': return clientReport(user, data);
    case 'admin.messages': return supportThread(user, data);
    case 'admin.messages.read': return readSupportMessage(user, data);
    case 'admin.client.create': return adminClientCreate(user, data);
    case 'admin.client.update': return adminClientUpdate(user, data);
    case 'admin.notifications.list': return adminNotificationsList(user, data);
    case 'admin.notifications.push': return adminNotificationPush(user, data);
    case 'admin.notifications.delete': return adminNotificationDelete(user, data);
    case 'admin.funding.decide': return decideFunding(user, data);
    case 'admin.client.restrict': return adminUpdate(user, data, false);
    case 'admin.client.adjust': return adminUpdate(user, data, true);
    case 'admin.message.send': return message(user, data, true);
    case 'admin.message.delete': return adminMessageDelete(user, data);
    default: fail('not-found', 'This operation is unavailable.');
  }
});

export const reconcileTrades = onSchedule({ schedule: '* * * * *', region, maxInstances: 1 }, async () => {
  await settleDue();
});

const APP_UPDATE_REMIND_MS = 2 * 24 * 60 * 60 * 1000;
const RELEASE_MANIFEST_URL = 'https://qoption-6c226.web.app/qoption-release.json';

export const remindOutdatedAndroidApps = onSchedule({ schedule: '0 */6 * * *', region, maxInstances: 1 }, async () => {
  if (local) return;
  let latestCode = 0;
  let latestName = '';
  try {
    const response = await fetch(RELEASE_MANIFEST_URL, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!response.ok) return;
    const manifest = await response.json() as { android?: { versionCode?: unknown; versionName?: unknown } };
    latestCode = Number(manifest.android?.versionCode || 0);
    latestName = String(manifest.android?.versionName || '').trim();
  } catch {
    return;
  }
  if (!Number.isSafeInteger(latestCode) || latestCode <= 0) return;

  const snap = await db.collection('androidPushDevices').limit(400).get();
  const maxVersionByUid = new Map<string, number>();
  for (const doc of snap.docs) {
    const uid = String(doc.get('uid') || '');
    const version = Number(doc.get('appVersionCode') || 0);
    if (!uid || !Number.isFinite(version) || version <= 0) continue;
    const prev = maxVersionByUid.get(uid) ?? 0;
    if (version > prev) maxVersionByUid.set(uid, version);
  }

  const outdatedUids = Array.from(maxVersionByUid.entries())
    .filter(([, version]) => version < latestCode)
    .map(([uid]) => uid);
  if (!outdatedUids.length) return;

  const now = Date.now();
  const label = latestName ? `v${latestName}` : `build ${latestCode}`;
  const remindedUids: string[] = [];

  for (const uid of outdatedUids) {
    try {
      const sent = await db.runTransaction(async tx => {
        const userDoc = await tx.get(profile(uid));
        if (!userDoc.exists) return false;
        const lastReminded = Number(userDoc.get('lastAppUpdateNotifAt') || 0);
        if (lastReminded > 0 && now - lastReminded < APP_UPDATE_REMIND_MS) return false;
        const notifRef = db.collection('notifications').doc(`update_${uid}_${now}`);
        tx.create(notifRef, {
          uid,
          title: 'App Update Available',
          message: `Qoption ${label} is available. Open Settings and tap Check for Update to download the latest version.`,
          type: 'APP_UPDATE',
          read: false,
          createdAt: now,
        });
        tx.create(db.collection('androidPushJobs').doc(notifRef.id), { uid, createdAt: now });
        tx.update(userDoc.ref, { lastAppUpdateNotifAt: now });
        return true;
      });
      if (sent) remindedUids.push(uid);
    } catch (error) {
      logger.warn('Could not send app update reminder', { uid, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (remindedUids.length) await bumpSync({ auditAt: now }, remindedUids);
});
