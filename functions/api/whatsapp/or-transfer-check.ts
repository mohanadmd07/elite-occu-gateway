/**
 * Cloudflare Pages Function — https://elite-occu-gateway.pages.dev/api/whatsapp/or-transfer-check
 *
 * - Runs directly on the already-deployed elite-occu-gateway Cloudflare Pages project (ZERO Vercel invocations).
 * - Fast-path: checks only state/occupancy.updated_at (~40 B) and exits immediately if unchanged.
 * - Detects patients moving from OR / "Operation Room" / Recovery / PACU to ANY non-OR, non-companion room
 *   (Ordinary Rooms, SICU, ICU, CCU, PICU, NICU, Day Case, Room 323, ER, Well-Baby, etc.).
 * - Shares dual-key rolling 24h deduplication (mrn: + name:) in Supabase state/metadata.orTransferNotifiedAt
 *   so Cloudflare Gateway, BI Bridge, and Vercel never send duplicate messages.
 * - Respects state/metadata.orTransferAutomationPaused toggled from the "OR to Room" UI tab.
 * - Appends processed transfers to state/metadata.orToRoomTransfers so the UI tab & refined Excel stay live.
 */

export interface OrTransferCheckEnv {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  PRIMARY_URL?: string;
  MIRROR_URL?: string;
  PRIMARY_APP_URL?: string;
  MIRROR_APP_URL?: string;
  OR_TRANSFER_EVENTS_URL?: string;
  GREEN_API_INSTANCE_ID?: string;
  GREEN_API_TOKEN?: string;
  GREEN_API_GROUP_IDS?: string;
  GREEN_API_OR_TRANSFER_GROUP_IDS?: string;
  OR_TRANSFER_WHATSAPP_ENABLED?: string;
  OR_TRANSFER_WHATSAPP_DRY_RUN?: string;
  OR_TRANSFER_CRON_SECRET?: string;
  CRON_SECRET?: string;
}

interface PagesEventContext<E = unknown> {
  request: Request;
  env: E;
  waitUntil: (promise: Promise<unknown>) => void;
}

type PagesFunction<E = unknown> = (
  context: PagesEventContext<E>,
) => Response | Promise<Response>;

export type OrTransferRoomType = 'ICU' | 'Ordinary Room';
export type OrTransferDirection = 'or_to_room' | 'room_to_or';

export interface OrSightingEntry {
  name: string;
  mrn: string;
  orRoom: string;
  seenAt: number;
  firstSeenAt?: number;
  confirmCount?: number;
  fromInpatientRoom?: string;
  missingPolls?: number;
  simultaneousInpatient?: boolean;
  physician?: string;
  contractor?: string;
}

export interface OrTransferCandidate {
  name: string;
  mrn: string;
  fromRoom: string;
  toRoom: string;
  roomType?: OrTransferRoomType;
  direction?: OrTransferDirection;
  physician: string;
  contractor: string;
}

export interface OrTransferLogEntry extends OrTransferCandidate {
  id: string;
  transferTime: string;
  source: 'cloudflare';
  status: 'sent' | 'paused' | 'dry_run';
}

export type OrTransferDispatchPath =
  | 'vercel_primary'
  | 'vercel_mirror'
  | 'direct_green_api'
  | 'paused'
  | 'dry_run'
  | 'none';

export interface OrTransferRunSummary {
  skipped: boolean;
  reason?: string;
  sentTransfers: number;
  suppressedTransfers: number;
  failedTransfers: number;
  dispatchPath: OrTransferDispatchPath;
  lastError: string | null;
  sightingsCount: number;
  occupancyUpdatedAt: string | null;
}

export const OR_TRANSFER_MONITOR_PATH = 'state/or_transfer_monitor';
export const OR_SIGHTING_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (OR sightings)
export const ROLLING_DEDUP_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours (dedups retries/midnight, allows next-day OR trips)
export const SAME_ROOM_OR_MIN_DWELL_MS = 10 * 60 * 1000; // 10 minutes (suppresses brief same-room OR bounce-backs)

let lastProcessedOccUpdatedAtInIsolate = '';

export function resetIsolateCacheForTests(): void {
  lastProcessedOccUpdatedAtInIsolate = '';
}

export function cleanRoomStr(room?: unknown): string {
  return String(room ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

export function isOperatingRoomBed(bed?: string | null): boolean {
  const b = String(bed || '').trim().toLowerCase();
  if (!b) return false;
  return (
    /\bor\b/i.test(b) ||
    /\bor\d+/i.test(b) ||
    /\bor\s*-\s*\d+/i.test(b) ||
    b.startsWith('or-') ||
    b.startsWith('or ') ||
    b.startsWith('or -') ||
    b.includes('operating room') ||
    b.includes('operation room') ||
    b.includes('operating theatre') ||
    b.includes('عمليات')
  );
}

export function isOrOrRecoveryBed(bed?: string | null): boolean {
  const raw = String(bed || '').trim();
  if (!raw) return false;
  if (isOperatingRoomBed(raw)) return true;
  const low = raw.toLowerCase();
  return (
    low.includes('operation room') ||
    low.includes('recovery') ||
    low.includes('pacu') ||
    low.includes('إفاقة') ||
    low.includes('افاقة') ||
    low.includes('افاقه') ||
    low.includes('إفاقه')
  );
}

export function isCompanionBed(bed?: string | null): boolean {
  const low = String(bed || '').trim().toLowerCase();
  if (!low) return false;
  return (
    low.includes('companion') ||
    low.includes('مرافق') ||
    low.includes('comp ') ||
    low.endsWith(' comp') ||
    low.includes('(comp)')
  );
}

export function classifyOrDestinationRoom(room?: string | null): OrTransferRoomType {
  const r = String(room || '').trim().toUpperCase();
  if (!r) return 'Ordinary Room';
  if (
    r.includes('ICU') ||
    r.includes('CCU') ||
    r.includes('NICU') ||
    r.includes('PICU') ||
    r.includes('SICU') ||
    r.includes('عناية') ||
    r.includes('عنايه') ||
    r.includes('حضانة') ||
    r.includes('حضانه')
  ) {
    return 'ICU';
  }
  return 'Ordinary Room';
}

export function normalizeRoomForKey(room?: string | null): string {
  return String(room || '')
    .trim()
    .toLowerCase()
    .replace(/[-/_#]+/g, ' ')
    .replace(/([a-z\u0600-\u06FF])(\d)/gi, '$1 $2')
    .replace(/(\d)([a-z\u0600-\u06FF])/gi, '$1 $2')
    .replace(/(^|\s)(?:room|bed|no\.?|غرفة|غرفه|سرير)(?=\s|$)/gi, '$1')
    .replace(/\b0+(\d+)\b/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeNameForKey(name?: string | null): string {
  return String(name || '')
    .trim()
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function cleanMrnDigits(mrn?: string | null): string {
  const raw = String(mrn || '').trim();
  if (!raw || /^unknown-/i.test(raw)) return '';
  const digits = raw.replace(/\D+/g, '').replace(/^0+/, '');
  if (!digits || digits === '65765') return '';
  return digits;
}

export function buildOrTransferDedupKeys(candidate: {
  mrn?: string | null;
  name?: string | null;
  toRoom?: string | null;
  direction?: OrTransferDirection | null;
}): string[] {
  const normRoom = normalizeRoomForKey(candidate.toRoom);
  if (!normRoom) return [];
  const isRoomToOr = candidate.direction === 'room_to_or';
  const prefix = isRoomToOr ? 'to_or:' : '';
  const targetLabel = isRoomToOr ? 'or' : 'room';
  const keys: string[] = [];
  const dirTag: OrTransferDirection = isRoomToOr ? 'room_to_or' : 'or_to_room';
  const mrnDigits = cleanMrnDigits(candidate.mrn);
  if (mrnDigits) {
    keys.push(`${prefix}mrn:${mrnDigits}->${targetLabel}:${normRoom}`);
    keys.push(`burst:mrn:${mrnDigits}->${dirTag}`);
  }
  const normName = normalizeNameForKey(candidate.name);
  if (normName) {
    keys.push(`${prefix}name:${normName}->${targetLabel}:${normRoom}`);
    keys.push(`burst:name:${normName}->${dirTag}`);
  }
  return Array.from(new Set(keys));
}

const BURST_KEY_MAX_TTL_MS = 10 * 60 * 1000;

export function pruneRollingDedupMap(
  rawMap: unknown,
  nowMs: number = Date.now(),
  ttlMs: number = ROLLING_DEDUP_TTL_MS,
): Record<string, number> {
  const safeTtlMs = Math.max(0, ttlMs);
  const cutoff = nowMs - safeTtlMs;
  const burstCutoff = nowMs - Math.min(safeTtlMs, BURST_KEY_MAX_TTL_MS);
  const result: Record<string, number> = {};
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
      const key = String(k || '').trim();
      const ts = typeof v === 'number' ? v : Number(v);
      const effectiveCutoff = key.startsWith('burst:') ? burstCutoff : cutoff;
      if (key && Number.isFinite(ts) && ts >= effectiveCutoff) {
        result[key] = ts;
      }
    }
  }
  return result;
}

export function pruneOrSightings(
  rawSightings: unknown,
  nowMs: number = Date.now(),
  ttlMs: number = OR_SIGHTING_TTL_MS,
): Record<string, OrSightingEntry> {
  const cutoff = nowMs - Math.max(0, ttlMs);
  const pruned: Record<string, OrSightingEntry> = {};
  if (rawSightings && typeof rawSightings === 'object' && !Array.isArray(rawSightings)) {
    for (const [k, v] of Object.entries(rawSightings as Record<string, any>)) {
      if (!v || typeof v !== 'object') continue;
      const seenAt = Number(v.seenAt || 0);
      const name = String(v.name || '').trim();
      if (Number.isFinite(seenAt) && seenAt >= cutoff && name) {
        pruned[k] = {
          name,
          mrn: String(v.mrn || '').trim(),
          orRoom: String(v.orRoom || 'OR').trim(),
          seenAt,
          firstSeenAt: Number.isFinite(Number(v.firstSeenAt)) && Number(v.firstSeenAt) > 0 ? Number(v.firstSeenAt) : seenAt,
          confirmCount: Number.isFinite(Number(v.confirmCount)) && Number(v.confirmCount) > 0 ? Number(v.confirmCount) : 1,
          fromInpatientRoom: String(v.fromInpatientRoom || '').trim() || undefined,
          missingPolls: Number.isFinite(Number(v.missingPolls)) && Number(v.missingPolls) >= 0 ? Number(v.missingPolls) : 0,
          simultaneousInpatient: Boolean(v.simultaneousInpatient),
          physician: String(v.physician || '').trim(),
          contractor: String(v.contractor || '').trim(),
        };
      }
    }
  }
  return pruned;
}

interface ParsedRawRow {
  name: string;
  mrn: string;
  cleanMrn: string;
  bed: string;
  physician: string;
  contractor: string;
}

function parseRawRow(row: any): ParsedRawRow | null {
  if (!row) return null;
  let bed = '';
  let name = '';
  let mrn = '';
  let physician = '';
  let contractor = '';

  if (Array.isArray(row)) {
    if (row.length < 3) return null;
    bed = cleanRoomStr(row[1]);
    const cell2 = String(row[2] ?? '').trim();
    const cell3 = String(row[3] ?? '').trim();
    const hasArabicIn2 = /[\u0600-\u06FF]/.test(cell2);
    if (row.length < 35 || hasArabicIn2 || (/^\d+$/.test(cell3) && !/^\d+$/.test(cell2))) {
      name = cell2;
      mrn = /^\d+$/.test(cell3) ? cell3 : '';
      physician = String(row[14] ?? '').trim();
      contractor = String(row[6] ?? '').trim();
    } else {
      mrn = cell2;
      name = cell3;
      physician = String(row[22] ?? '').trim();
      contractor = String(row[12] ?? '').trim();
    }
  } else if (typeof row === 'object') {
    bed = cleanRoomStr(row.bed ?? row.room ?? row['Bed#'] ?? row['Unnamed: 1'] ?? '');
    if (row.name || row.Patient || row['Patient Name']) {
      name = String(row.name ?? row.Patient ?? row['Patient Name'] ?? '').trim();
      mrn = String(row.mrn ?? row.MRN ?? row['Unnamed: 2'] ?? '').trim();
      physician = String(
        row.physician ?? row.TreatingPhysicianName ?? row['Unnamed: 22'] ?? row['Unnamed: 14'] ?? '',
      ).trim();
      contractor = String(
        row.contractor ?? row.ContractorName ?? row['Unnamed: 12'] ?? row['Unnamed: 6'] ?? '',
      ).trim();
    } else {
      const cell2 = String(row['Unnamed: 2'] ?? '').trim();
      const cell3 = String(row['Unnamed: 3'] ?? '').trim();
      const hasArabicIn2 = /[\u0600-\u06FF]/.test(cell2);
      if (hasArabicIn2 || (/^\d+$/.test(cell3) && !/^\d+$/.test(cell2))) {
        name = cell2;
        mrn = /^\d+$/.test(cell3) ? cell3 : '';
      } else {
        mrn = cell2;
        name = cell3;
      }
      physician = String(row['Unnamed: 22'] ?? row['Unnamed: 14'] ?? '').trim();
      contractor = String(row['Unnamed: 12'] ?? row['Unnamed: 6'] ?? '').trim();
    }
  }

  if (!bed || !name || /^\d+$/.test(name)) return null;
  const bedLow = bed.toLowerCase();
  const nameLow = name.toLowerCase();
  if (
    ['bed', 'bed#', 'room', 'الغرفة', 'غرفة', 'unnamed: 1'].includes(bedLow) ||
    ['patient', 'patient name', 'المريض', 'name'].includes(nameLow)
  ) {
    return null;
  }

  const cleanMrn = cleanMrnDigits(mrn);
  return { name, mrn: cleanMrn || mrn, cleanMrn, bed, physician, contractor };
}

export function getCairoActiveOperationalDate(nowMs: number = Date.now()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
    const y = Number(get('year'));
    const m = Number(get('month'));
    const d = Number(get('day'));
    const hh = Number(get('hour')) % 24;
    const mm = Number(get('minute'));
    const baseUtc = Date.UTC(y, m - 1, d);
    const targetUtc = hh === 23 && mm >= 59 ? baseUtc + 86_400_000 : baseUtc;
    return new Date(targetUtc).toISOString().slice(0, 10);
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

export function detectOrToRoomTransfersFromRows(
  rows: any[],
  prevSightings: unknown,
  nowMs: number = Date.now(),
  ttlMs: number = OR_SIGHTING_TTL_MS,
  prevRows?: any[],
  minSameRoomDwellMs: number = SAME_ROOM_OR_MIN_DWELL_MS,
): {
  transfers: OrTransferCandidate[];
  updatedSightings: Record<string, OrSightingEntry>;
} {
  const sightings = pruneOrSightings(prevSightings, nowMs, ttlMs);

  // Track previous inpatient rooms so we know each patient's pre-OR room for bounce-back protection
  const prevInpatientRoomByKey = new Map<string, string>();
  for (const rawPrev of prevRows || []) {
    const rec = parseRawRow(rawPrev);
    if (!rec || isOrOrRecoveryBed(rec.bed) || isCompanionBed(rec.bed)) continue;
    const normName = normalizeNameForKey(rec.name);
    const pKey = rec.cleanMrn ? `mrn:${rec.cleanMrn}` : `name:${normName}`;
    if (pKey && pKey !== 'name:') prevInpatientRoomByKey.set(pKey, rec.bed);
  }

  // Seed OR/Recovery sightings from state/occupancy.previous first so any patient who moved
  // OR -> Room between two bridge syncs before the 3-minute cron tick is still caught!
  for (const rawPrev of prevRows || []) {
    const rec = parseRawRow(rawPrev);
    if (!rec || !isOrOrRecoveryBed(rec.bed)) continue;
    const normName = normalizeNameForKey(rec.name);
    const pKey = rec.cleanMrn ? `mrn:${rec.cleanMrn}` : `name:${normName}`;
    if (!pKey || pKey === 'name:') continue;
    if (!sightings[pKey]) {
      sightings[pKey] = {
        name: rec.name,
        mrn: rec.cleanMrn || rec.mrn,
        orRoom: rec.bed,
        seenAt: nowMs,
        firstSeenAt: nowMs,
        confirmCount: 1,
        fromInpatientRoom: prevInpatientRoomByKey.get(pKey),
        missingPolls: 0,
        simultaneousInpatient: prevInpatientRoomByKey.has(pKey),
        physician: rec.physician,
        contractor: rec.contractor,
      };
    }
  }
  const currentOrKeys = new Set<string>();
  const currentOrNormNames = new Set<string>();
  const currentDestByKey = new Map<string, ParsedRawRow>();

  // First pass: collect current destination beds so we know when an OR sighting is simultaneous
  for (const rawRow of rows || []) {
    const rec = parseRawRow(rawRow);
    if (!rec || isOrOrRecoveryBed(rec.bed) || isCompanionBed(rec.bed)) continue;
    const normName = normalizeNameForKey(rec.name);
    const pKey = rec.cleanMrn ? `mrn:${rec.cleanMrn}` : `name:${normName}`;
    if (pKey && pKey !== 'name:') currentDestByKey.set(pKey, rec);
  }

  for (const rawRow of rows || []) {
    const rec = parseRawRow(rawRow);
    if (!rec) continue;
    const normName = normalizeNameForKey(rec.name);
    const pKey = rec.cleanMrn ? `mrn:${rec.cleanMrn}` : `name:${normName}`;
    if (!pKey || pKey === 'name:') continue;

    if (isOrOrRecoveryBed(rec.bed)) {
      currentOrKeys.add(pKey);
      if (normName) currentOrNormNames.add(normName);
      const existing = sightings[pKey];
      const preservedOrRoom =
        existing && isOperatingRoomBed(existing.orRoom) ? existing.orRoom : rec.bed;
      const fromRoom =
        existing?.fromInpatientRoom ||
        prevInpatientRoomByKey.get(pKey) ||
        currentDestByKey.get(pKey)?.bed;
      sightings[pKey] = {
        name: rec.name,
        mrn: rec.cleanMrn || rec.mrn,
        orRoom: preservedOrRoom || rec.bed,
        seenAt: nowMs,
        firstSeenAt: existing?.firstSeenAt ?? nowMs,
        confirmCount: (existing?.confirmCount ?? 0) + 1,
        fromInpatientRoom: fromRoom,
        missingPolls: 0,
        simultaneousInpatient: existing
          ? Boolean(existing.simultaneousInpatient && currentDestByKey.has(pKey))
          : currentDestByKey.has(pKey),
        physician: rec.physician,
        contractor: rec.contractor,
      };
      continue;
    }
  }

  const transfers: OrTransferCandidate[] = [];
  const keysToRemove: string[] = [];

  for (const [sKey, sInfo] of Object.entries(sightings)) {
    const sNormName = normalizeNameForKey(sInfo.name);
    const sCleanMrn = cleanMrnDigits(sInfo.mrn);
    const stillInOr = currentOrKeys.has(sKey) || (sNormName && currentOrNormNames.has(sNormName));
    if (stillInOr) continue;

    let matched = currentDestByKey.get(sKey);
    if (!matched && sNormName) {
      for (const rec of currentDestByKey.values()) {
        if (sCleanMrn && rec.cleanMrn && sCleanMrn !== rec.cleanMrn) continue;
        if (normalizeNameForKey(rec.name) === sNormName) {
          matched = rec;
          break;
        }
      }
    }

    if (matched) {
      // Same-room bounce-back guard: suppress noisy return to exact original room
      // if the OR sighting was brief (< minSameRoomDwellMs) and only seen once.
      const prevOrigRoom = normalizeRoomForKey(sInfo.fromInpatientRoom);
      const destNormRoom = normalizeRoomForKey(matched.bed);
      const dwellMs = Math.max(0, nowMs - (sInfo.firstSeenAt ?? sInfo.seenAt));
      const isBriefSameRoomBounce =
        Boolean(prevOrigRoom && destNormRoom && prevOrigRoom === destNormRoom) &&
        minSameRoomDwellMs > 0 &&
        dwellMs < minSameRoomDwellMs &&
        (sInfo.confirmCount ?? 1) < 2;

      if (isBriefSameRoomBounce) {
        keysToRemove.push(sKey);
        continue;
      }

      transfers.push({
        name: matched.name || sInfo.name,
        mrn: matched.cleanMrn || matched.mrn || sCleanMrn,
        fromRoom: sInfo.orRoom || 'OR',
        toRoom: matched.bed,
        roomType: classifyOrDestinationRoom(matched.bed),
        physician: matched.physician || sInfo.physician || '',
        contractor: matched.contractor || sInfo.contractor || '',
      });
      keysToRemove.push(sKey);
    }
  }

  for (const k of keysToRemove) {
    delete sightings[k];
  }

  return { transfers, updatedSightings: sightings };
}

export function formatCairoTime(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : (map.hour || '00');
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

export function formatOrTransferMessage(t: OrTransferCandidate, cairoTime?: string): string {
  const name = String(t.name || '').trim() || 'Unknown';
  const rawMrn = String(t.mrn || '').trim();
  const mrn = !rawMrn || /^unknown-/i.test(rawMrn) ? '—' : rawMrn;
  const fromRoom = String(t.fromRoom || '').trim() || 'OR';
  const toRoom = String(t.toRoom || '').trim() || '—';
  const typeBadge = t.roomType === 'ICU' ? 'ICU 🚨' : 'Ordinary Room 🛏️';
  const rawPhys = String(t.physician || '').trim();
  const physician =
    !rawPhys || rawPhys === '-' ? '—' : /^dr\.?\s/i.test(rawPhys) ? rawPhys : `Dr. ${rawPhys}`;
  const rawCont = String(t.contractor || '').trim().replace(/^\d+\s*[-–—]\s*/, '').trim();
  const contractor = rawCont || 'Cash / Self-Pay';
  const timeStr = cairoTime || formatCairoTime();

  return [
    '🏥 *OR to Room Transfer Notification*',
    '━━━━━━━━━━━━━━━━━━━━',
    `• *Patient:* ${name}`,
    `• *MRN:* ${mrn}`,
    `• *From:* ${fromRoom}`,
    `• *To:* ${toRoom} (${typeBadge})`,
    `• *Physician:* ${physician}`,
    `• *Contractor:* ${contractor}`,
    `• *Time:* ${timeStr}`,
    '━━━━━━━━━━━━━━━━━━━━',
    '_Elite Hospital Occupancy Manager_',
  ].join('\n');
}

function getTargetGroups(env: OrTransferCheckEnv): string[] {
  const raw = (env.GREEN_API_OR_TRANSFER_GROUP_IDS || env.GREEN_API_GROUP_IDS || '').trim();
  if (!raw) return [];
  return raw.split(',').map((g) => g.trim()).filter(Boolean);
}

function isEnabled(env: OrTransferCheckEnv): boolean {
  const raw = String(env.OR_TRANSFER_WHATSAPP_ENABLED ?? '1').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(raw);
}

function isDryRun(env: OrTransferCheckEnv): boolean {
  const raw = String(env.OR_TRANSFER_WHATSAPP_DRY_RUN ?? '0').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

const DEFAULT_PRIMARY_APP_URL = 'https://elite-occu.vercel.app';
const DEFAULT_MIRROR_APP_URL = 'https://elite-occu-mirror.vercel.app';

export function getVercelOrTransferEventUrls(env: OrTransferCheckEnv): Array<{ url: string; label: 'vercel_primary' | 'vercel_mirror' }> {
  const explicit = String(env.OR_TRANSFER_EVENTS_URL || '').trim();
  if (explicit) {
    const urls = explicit.split(',').map((u) => u.trim()).filter(Boolean);
    if (urls.length > 0) {
      return urls.map((url, idx) => ({
        url,
        label: idx === 0 ? 'vercel_primary' : 'vercel_mirror',
      }));
    }
  }
  const primaryBase = String(env.PRIMARY_APP_URL || env.PRIMARY_URL || DEFAULT_PRIMARY_APP_URL).trim().replace(/\/+$/, '');
  const mirrorBase = String(env.MIRROR_APP_URL || env.MIRROR_URL || DEFAULT_MIRROR_APP_URL).trim().replace(/\/+$/, '');
  const targets: Array<{ url: string; label: 'vercel_primary' | 'vercel_mirror' }> = [];
  if (primaryBase) targets.push({ url: `${primaryBase}/api/whatsapp/or-transfer-events`, label: 'vercel_primary' });
  if (mirrorBase && mirrorBase !== primaryBase) {
    targets.push({ url: `${mirrorBase}/api/whatsapp/or-transfer-events`, label: 'vercel_mirror' });
  }
  return targets;
}

export async function signOrTransferPayload(
  rawBody: string,
  timestampSec: number,
  secret: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    enc.encode(`${Math.trunc(timestampSec)}.${rawBody}`),
  );
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function probeVercelTargets(
  env: OrTransferCheckEnv,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<Array<{ label: string; url: string; status: number; ok: boolean; body: string }>> {
  const secret = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const targets = getVercelOrTransferEventUrls(env);
  if (!secret || targets.length === 0) {
    return [{ label: 'config', url: '', status: 0, ok: false, body: 'missing_secret_or_targets' }];
  }
  const rawBody = JSON.stringify({ transfers: [], source: 'cloudflare' });
  const tsSec = Math.floor(Date.now() / 1000);
  const signature = await signOrTransferPayload(rawBody, tsSec, secret);
  const results: Array<{ label: string; url: string; status: number; ok: boolean; body: string }> = [];
  for (const t of targets) {
    try {
      const res = await fetchFn(t.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VIP-Alert-Timestamp': String(tsSec),
          'X-VIP-Alert-Signature': signature,
        },
        body: rawBody,
      });
      const text = (await res.text().catch(() => '')).slice(0, 200);
      results.push({ label: t.label, url: t.url, status: res.status, ok: res.ok, body: text });
    } catch (err: any) {
      results.push({ label: t.label, url: t.url, status: 0, ok: false, body: String(err?.message || err) });
    }
  }
  return results;
}

async function dispatchTransfersToVercel(
  env: OrTransferCheckEnv,
  transfers: OrTransferCandidate[],
  nowMs: number,
  fetchFn: typeof fetch,
): Promise<{
  ok: boolean;
  dispatchPath?: 'vercel_primary' | 'vercel_mirror';
  sentTransfers: number;
  suppressedTransfers: number;
  error?: string;
}> {
  const secret = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!secret || transfers.length === 0) {
    return { ok: false, sentTransfers: 0, suppressedTransfers: 0, error: 'missing_signing_secret' };
  }

  const targets = getVercelOrTransferEventUrls(env);
  if (targets.length === 0) {
    return { ok: false, sentTransfers: 0, suppressedTransfers: 0, error: 'no_vercel_targets' };
  }

  const rawBody = JSON.stringify({ transfers, source: 'cloudflare' });
  const tsSec = Math.floor(nowMs / 1000);
  const signature = await signOrTransferPayload(rawBody, tsSec, secret);
  const errors: string[] = [];

  for (const target of targets) {
    try {
      const res = await fetchFn(target.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VIP-Alert-Timestamp': String(tsSec),
          'X-VIP-Alert-Signature': signature,
        },
        body: rawBody,
      });
      if (!res.ok) {
        errors.push(`${target.label}:HTTP_${res.status}`);
        continue;
      }
      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (body && body.success === false) {
        errors.push(`${target.label}:${String(body.error || 'failed')}`);
        continue;
      }
      return {
        ok: true,
        dispatchPath: target.label,
        sentTransfers: Number(body?.sentTransfers || 0),
        suppressedTransfers: Number(body?.suppressedTransfers || 0),
      };
    } catch (err: any) {
      errors.push(`${target.label}:${err?.message || 'network_error'}`);
    }
  }

  return {
    ok: false,
    sentTransfers: 0,
    suppressedTransfers: 0,
    error: errors.join('; ') || 'vercel_dispatch_failed',
  };
}

const DEFAULT_OR_WORKER_FETCH_TIMEOUT_MS = 8_000;

function wrapFetchWithTimeout(
  baseFetch: typeof fetch,
  timeoutMs: number = DEFAULT_OR_WORKER_FETCH_TIMEOUT_MS,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (init?.signal || typeof AbortController === 'undefined') {
      return baseFetch(input, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await baseFetch(input, { ...(init || {}), signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
}

/**
 * Detects patients moving FROM an inpatient room/ICU INTO an Operating Room / Recovery bed.
 * Mirrors server/orTransferNotifier.ts detectRoomToOrTransfersFromRows; Vercel filters for VIPs.
 */
export function detectRoomToOrTransfersFromRows(
  rows: any[],
  prevSightings: unknown,
  nowMs: number = Date.now(),
  ttlMs: number = OR_SIGHTING_TTL_MS,
  prevRows?: any[],
): OrTransferCandidate[] {
  const existingSightings = pruneOrSightings(prevSightings, nowMs, ttlMs);
  const prevOrKeys = new Set<string>(Object.keys(existingSightings));
  const prevOrNormNames = new Set<string>(
    Object.values(existingSightings).map((s) => normalizeNameForKey(s.name)).filter(Boolean),
  );
  const prevInpatientByKey = new Map<string, ReturnType<typeof parseRawRow>>();

  for (const rawPrev of prevRows || []) {
    const rec = parseRawRow(rawPrev);
    if (!rec) continue;
    const normName = normalizeNameForKey(rec.name);
    const pKey = rec.cleanMrn ? `mrn:${rec.cleanMrn}` : `name:${normName}`;
    if (!pKey || pKey === 'name:') continue;
    if (isOrOrRecoveryBed(rec.bed)) {
      prevOrKeys.add(pKey);
      if (normName) prevOrNormNames.add(normName);
      continue;
    }
    if (isCompanionBed(rec.bed)) continue;
    prevInpatientByKey.set(pKey, rec);
  }

  const currentInpatientKeys = new Set<string>();
  const currentInpatientNormNames = new Set<string>();
  for (const rawRow of rows || []) {
    const rec = parseRawRow(rawRow);
    if (!rec || isOrOrRecoveryBed(rec.bed) || isCompanionBed(rec.bed)) continue;
    const normName = normalizeNameForKey(rec.name);
    const pKey = rec.cleanMrn ? `mrn:${rec.cleanMrn}` : `name:${normName}`;
    if (pKey && pKey !== 'name:') currentInpatientKeys.add(pKey);
    if (normName) currentInpatientNormNames.add(normName);
  }

  const transfers: OrTransferCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const rawRow of rows || []) {
    const rec = parseRawRow(rawRow);
    if (!rec || !isOrOrRecoveryBed(rec.bed)) continue;
    const normName = normalizeNameForKey(rec.name);
    const pKey = rec.cleanMrn ? `mrn:${rec.cleanMrn}` : `name:${normName}`;
    if (!pKey || pKey === 'name:' || seenKeys.has(pKey)) continue;

    const existingSighting = existingSightings[pKey];
    const hasSimultaneousInpatient =
      currentInpatientKeys.has(pKey) || Boolean(normName && currentInpatientNormNames.has(normName));
    const wasDeferredSimultaneous = Boolean(
      existingSighting &&
      existingSighting.simultaneousInpatient &&
      (existingSighting.confirmCount ?? 1) === 1,
    );

    if (!wasDeferredSimultaneous && (prevOrKeys.has(pKey) || (normName && prevOrNormNames.has(normName)))) {
      continue;
    }
    if (hasSimultaneousInpatient && !wasDeferredSimultaneous) {
      continue;
    }

    let prevRec = prevInpatientByKey.get(pKey) || null;
    if (!prevRec && normName) {
      for (const candidatePrev of prevInpatientByKey.values()) {
        if (!candidatePrev) continue;
        if (rec.cleanMrn && candidatePrev.cleanMrn && rec.cleanMrn !== candidatePrev.cleanMrn) continue;
        if (normalizeNameForKey(candidatePrev.name) === normName) {
          prevRec = candidatePrev;
          break;
        }
      }
    }

    const fromRoom = prevRec?.bed || existingSighting?.fromInpatientRoom || '';
    if (fromRoom && !isOrOrRecoveryBed(fromRoom) && !isCompanionBed(fromRoom)) {
      seenKeys.add(pKey);
      transfers.push({
        name: rec.name || prevRec?.name || existingSighting?.name || '',
        mrn: rec.cleanMrn || rec.mrn || prevRec?.cleanMrn || prevRec?.mrn || existingSighting?.mrn || '',
        fromRoom,
        toRoom: rec.bed,
        direction: 'room_to_or',
        physician: rec.physician || prevRec?.physician || existingSighting?.physician || '',
        contractor: rec.contractor || prevRec?.contractor || existingSighting?.contractor || '',
      });
    }
  }

  return transfers;
}

function isGreenApiConfigured(env: OrTransferCheckEnv): boolean {
  return Boolean(
    String(env.GREEN_API_INSTANCE_ID || '').trim() &&
      String(env.GREEN_API_TOKEN || '').trim() &&
      getTargetGroups(env).length > 0,
  );
}

async function sendViaGreenApi(
  env: OrTransferCheckEnv,
  message: string,
  groups: string[],
  fetchFn: typeof fetch,
): Promise<boolean> {
  const instanceId = String(env.GREEN_API_INSTANCE_ID || '').trim();
  const token = String(env.GREEN_API_TOKEN || '').trim();
  if (!instanceId || !token || groups.length === 0) return false;

  const url = `https://api.green-api.com/waInstance${instanceId}/sendMessage/${token}`;
  let anyOk = false;
  for (const chatId of groups) {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, message }),
      });
      if (res.ok) anyOk = true;
    } catch {
      // Non-fatal; continue to other groups
    }
  }
  return anyOk;
}

async function claimAtomicOrLock(
  supabaseUrl: string,
  sbHeaders: Record<string, string>,
  lockPath: string,
  nowMs: number,
  ttlMs: number,
  fetchFn: typeof fetch,
): Promise<boolean> {
  const nowIso = new Date(nowMs).toISOString();
  const payload = {
    path: lockPath,
    data: { claimedAt: nowMs, expiresAt: nowMs + Math.max(60_000, ttlMs) },
    updated_at: nowIso,
  };
  const insertLock = () =>
    fetchFn(`${supabaseUrl}/rest/v1/rtdb_nodes`, {
      method: 'POST',
      headers: { ...sbHeaders, Prefer: 'return=minimal' },
      body: JSON.stringify(payload),
    });

  const res = await insertLock();
  if (res.ok) return true;
  if (res.status !== 409) return false;

  // Lock row already exists — check if expired
  try {
    const chk = await fetchFn(
      `${supabaseUrl}/rest/v1/rtdb_nodes?path=eq.${encodeURIComponent(lockPath)}&select=data,updated_at`,
      { method: 'GET', headers: sbHeaders },
    );
    if (!chk.ok) return false;
    const rows = (await chk.json()) as Array<{ data?: any; updated_at?: string }>;
    const existing = rows?.[0];
    const exp = Number(existing?.data?.expiresAt || 0);
    if (Number.isFinite(exp) && exp > nowMs) {
      return false;
    }
    const delQuery = existing?.updated_at
      ? `path=eq.${encodeURIComponent(lockPath)}&updated_at=eq.${encodeURIComponent(existing.updated_at)}`
      : `path=eq.${encodeURIComponent(lockPath)}`;
    await fetchFn(`${supabaseUrl}/rest/v1/rtdb_nodes?${delQuery}`, {
      method: 'DELETE',
      headers: sbHeaders,
    });
    const retry = await insertLock();
    return retry.ok;
  } catch {
    return false;
  }
}

async function releaseAtomicOrLock(
  supabaseUrl: string,
  sbHeaders: Record<string, string>,
  lockPath: string,
  fetchFn: typeof fetch,
): Promise<void> {
  try {
    await fetchFn(
      `${supabaseUrl}/rest/v1/rtdb_nodes?path=eq.${encodeURIComponent(lockPath)}`,
      { method: 'DELETE', headers: sbHeaders },
    );
  } catch {
    // Non-fatal
  }
}

export async function runOrTransferCheck(
  env: OrTransferCheckEnv,
  options?: { fetchFn?: typeof fetch; nowMs?: number; force?: boolean },
): Promise<OrTransferRunSummary> {
  const fetchFn = wrapFetchWithTimeout(
    options?.fetchFn || globalThis.fetch,
    DEFAULT_OR_WORKER_FETCH_TIMEOUT_MS,
  );
  const nowMs = options?.nowMs ?? Date.now();
  const supabaseUrl = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!supabaseUrl || !supabaseKey) {
    return {
      skipped: true,
      reason: 'missing_supabase_credentials',
      sentTransfers: 0,
      suppressedTransfers: 0,
      failedTransfers: 0,
      dispatchPath: 'none',
      lastError: null,
      sightingsCount: 0,
      occupancyUpdatedAt: null,
    };
  }

  const sbHeaders = {
    apikey: supabaseKey,
    Authorization: `Bearer ${supabaseKey}`,
    'Content-Type': 'application/json',
  };

  // Step 1: Ultra-lightweight ~150 B cursor check (state/occupancy.updated_at + state/or_transfer_monitor cursor)
  // Prevents cold Cloudflare isolates across edge PoPs from downloading the full ~250 KB state/occupancy payload
  // on unchanged 3-minute cron ticks.
  const tsRes = await fetchFn(
    `${supabaseUrl}/rest/v1/rtdb_nodes?path=in.(state/occupancy,${OR_TRANSFER_MONITOR_PATH})&select=path,updated_at,cursor:data->>orWorkerLastOccUpdatedAt`,
    { method: 'GET', headers: sbHeaders },
  );
  if (!tsRes.ok) {
    return {
      skipped: true,
      reason: `supabase_ts_http_${tsRes.status}`,
      sentTransfers: 0,
      suppressedTransfers: 0,
      failedTransfers: 0,
      dispatchPath: 'none',
      lastError: `supabase_ts_http_${tsRes.status}`,
      sightingsCount: 0,
      occupancyUpdatedAt: null,
    };
  }
  const tsRows = (await tsRes.json()) as Array<{ path?: string; updated_at?: string; cursor?: string | null }>;
  const occMetaRow = (tsRows || []).find((r) => r?.path === 'state/occupancy') || tsRows?.[0];
  const monitorMetaRow = (tsRows || []).find((r) => r?.path === OR_TRANSFER_MONITOR_PATH);
  const occUpdatedAt = String(occMetaRow?.updated_at || '');
  const monitorCursor = typeof monitorMetaRow?.cursor === 'string' ? monitorMetaRow.cursor : '';
  if (!options?.force && occUpdatedAt && occUpdatedAt === lastProcessedOccUpdatedAtInIsolate) {
    return {
      skipped: true,
      reason: 'unchanged_in_isolate',
      sentTransfers: 0,
      suppressedTransfers: 0,
      failedTransfers: 0,
      dispatchPath: 'none',
      lastError: null,
      sightingsCount: 0,
      occupancyUpdatedAt: occUpdatedAt,
    };
  }
  if (!options?.force && occUpdatedAt && monitorCursor && monitorCursor === occUpdatedAt) {
    lastProcessedOccUpdatedAtInIsolate = occUpdatedAt;
    return {
      skipped: true,
      reason: 'unchanged_in_metadata',
      sentTransfers: 0,
      suppressedTransfers: 0,
      failedTransfers: 0,
      dispatchPath: 'none',
      lastError: null,
      sightingsCount: 0,
      occupancyUpdatedAt: occUpdatedAt,
    };
  }

  // Step 2: Fetch state/occupancy & dedicated state/or_transfer_monitor (plus legacy metadata fallback only if needed)
  const batchRes = await fetchFn(
    `${supabaseUrl}/rest/v1/rtdb_nodes?path=in.(state/occupancy,${OR_TRANSFER_MONITOR_PATH})&select=path,data,updated_at`,
    { method: 'GET', headers: sbHeaders },
  );
  if (!batchRes.ok) {
    return {
      skipped: true,
      reason: `supabase_batch_http_${batchRes.status}`,
      sentTransfers: 0,
      suppressedTransfers: 0,
      failedTransfers: 0,
      dispatchPath: 'none',
      lastError: `supabase_batch_http_${batchRes.status}`,
      sightingsCount: 0,
      occupancyUpdatedAt: occUpdatedAt || null,
    };
  }
  const batchRows = (await batchRes.json()) as Array<{ path: string; data: any; updated_at?: string }>;
  let occNode: any = null;
  let monitorFound = false;
  let monitorData: Record<string, any> = {};
  for (const row of batchRows || []) {
    if (row.path === 'state/occupancy') occNode = row.data;
    if (row.path === OR_TRANSFER_MONITOR_PATH && row.data && typeof row.data === 'object') {
      monitorData = { ...row.data };
      monitorFound = true;
    }
  }

  // Graceful one-time migration from legacy state/metadata if state/or_transfer_monitor does not exist yet
  if (!monitorFound) {
    try {
      const legacyRes = await fetchFn(
        `${supabaseUrl}/rest/v1/rtdb_nodes?path=eq.state/metadata&select=data`,
        { method: 'GET', headers: sbHeaders },
      );
      if (legacyRes.ok) {
        const legacyRows = (await legacyRes.json()) as Array<{ data?: any }>;
        const legacyMeta = legacyRows?.[0]?.data;
        if (legacyMeta && typeof legacyMeta === 'object') {
          if (legacyMeta.orRecentSightings) monitorData.orRecentSightings = legacyMeta.orRecentSightings;
          if (legacyMeta.orTransferNotifiedAt) monitorData.orTransferNotifiedAt = legacyMeta.orTransferNotifiedAt;
          if (Array.isArray(legacyMeta.orToRoomTransfers)) monitorData.orToRoomTransfers = legacyMeta.orToRoomTransfers;
          if (typeof legacyMeta.orTransferAutomationPaused === 'boolean') {
            monitorData.orTransferAutomationPaused = legacyMeta.orTransferAutomationPaused;
          }
          if (legacyMeta.orWorkerLastOccUpdatedAt) {
            monitorData.orWorkerLastOccUpdatedAt = legacyMeta.orWorkerLastOccUpdatedAt;
          }
        }
      }
    } catch {
      // Non-fatal fallback
    }
  }

  if (!options?.force && occUpdatedAt && monitorData.orWorkerLastOccUpdatedAt === occUpdatedAt) {
    lastProcessedOccUpdatedAtInIsolate = occUpdatedAt;
    return {
      skipped: true,
      reason: 'unchanged_in_metadata',
      sentTransfers: 0,
      suppressedTransfers: 0,
      failedTransfers: 0,
      dispatchPath: 'none',
      lastError: null,
      sightingsCount: Object.keys(pruneOrSightings(monitorData.orRecentSightings, nowMs)).length,
      occupancyUpdatedAt: occUpdatedAt,
    };
  }

  const rows = Array.isArray(occNode?.current) ? occNode.current : [];
  const prevRows = Array.isArray(occNode?.previous) ? occNode.previous : [];
  if (rows.length === 0) {
    lastProcessedOccUpdatedAtInIsolate = occUpdatedAt;
    return {
      skipped: true,
      reason: 'empty_occupancy',
      sentTransfers: 0,
      suppressedTransfers: 0,
      failedTransfers: 0,
      dispatchPath: 'none',
      lastError: null,
      sightingsCount: 0,
      occupancyUpdatedAt: occUpdatedAt || null,
    };
  }

  const activeDayKey = getCairoActiveOperationalDate(nowMs);
  const storedDayKey = String(monitorData.dayKey || '').trim();
  const isRolledDay = Boolean(storedDayKey && storedDayKey < activeDayKey);

  const prevSightings = pruneOrSightings(monitorData.orRecentSightings, nowMs, OR_SIGHTING_TTL_MS);
  const { transfers: orToRoomTransfers, updatedSightings } = detectOrToRoomTransfersFromRows(
    rows,
    prevSightings,
    nowMs,
    OR_SIGHTING_TTL_MS,
    prevRows,
  );
  const roomToOrTransfers = detectRoomToOrTransfersFromRows(
    rows,
    prevSightings,
    nowMs,
    OR_SIGHTING_TTL_MS,
    prevRows,
  );
  const transfers: OrTransferCandidate[] = [...orToRoomTransfers, ...roomToOrTransfers];
  const sightingsChanged = JSON.stringify(prevSightings) !== JSON.stringify(updatedSightings);

  const enabled = isEnabled(env);
  const paused = Boolean(monitorData.orTransferAutomationPaused);
  const dryRun = isDryRun(env);
  const groups = getTargetGroups(env);

  let notifiedMap = pruneRollingDedupMap(monitorData.orTransferNotifiedAt, nowMs);
  const existingLogs: any[] =
    !isRolledDay && Array.isArray(monitorData.orToRoomTransfers) ? [...monitorData.orToRoomTransfers] : [];

  let sentTransfers = 0;
  let suppressedTransfers = 0;
  let failedTransfers = 0;
  let dispatchPath: OrTransferDispatchPath = 'none';
  let lastError: string | null = null;
  let lastTransferAt: string | null =
    typeof monitorData.lastTransferAt === 'string' ? monitorData.lastTransferAt : null;
  let lastTransferRoute: string | null =
    typeof monitorData.lastTransferRoute === 'string' ? monitorData.lastTransferRoute : null;
  let lastTransferRoomType: OrTransferRoomType | null =
    monitorData.lastTransferRoomType === 'ICU' || monitorData.lastTransferRoomType === 'Ordinary Room'
      ? monitorData.lastTransferRoomType
      : null;

  let monitorDirty =
    sightingsChanged ||
    isRolledDay ||
    storedDayKey !== activeDayKey ||
    Boolean(occUpdatedAt && monitorData.orWorkerLastOccUpdatedAt !== occUpdatedAt);

  const pendingTransfers = transfers.filter((t) => {
    if (t.direction === 'room_to_or') {
      if (isCompanionBed(t.fromRoom) || !isOrOrRecoveryBed(t.toRoom)) return false;
    } else if (isCompanionBed(t.toRoom) || isOrOrRecoveryBed(t.toRoom)) {
      return false;
    }
    const keys = buildOrTransferDedupKeys(t);
    return keys.length > 0 && !keys.some((k) => k in notifiedMap);
  });

  // Primary unattended dispatch path: forward detected transfers (HMAC-signed) to Vercel
  // (Primary -> Mirror failover), so Green API keys live in one place and Vercel updates orToRoomTransfers.
  let handledByVercel = false;
  if (pendingTransfers.length > 0 && enabled && !paused && !dryRun) {
    const vercelRes = await dispatchTransfersToVercel(env, pendingTransfers, nowMs, fetchFn);
    if (vercelRes.ok) {
      handledByVercel = true;
      dispatchPath = vercelRes.dispatchPath || 'vercel_primary';
      sentTransfers = vercelRes.sentTransfers;
      suppressedTransfers = vercelRes.suppressedTransfers;
      monitorDirty = true;

      // Re-read state/or_transfer_monitor so we NEVER clobber Vercel's newly persisted orToRoomTransfers / lastTransfer*
      try {
        const freshRes = await fetchFn(
          `${supabaseUrl}/rest/v1/rtdb_nodes?path=eq.${OR_TRANSFER_MONITOR_PATH}&select=data`,
          { method: 'GET', headers: sbHeaders },
        );
        if (freshRes.ok) {
          const freshRows = (await freshRes.json()) as Array<{ data?: any }>;
          if (freshRows?.[0]?.data && typeof freshRows[0].data === 'object') {
            monitorData = { ...freshRows[0].data };
            notifiedMap = pruneRollingDedupMap(monitorData.orTransferNotifiedAt, nowMs);
            if (Array.isArray(monitorData.orToRoomTransfers)) {
              existingLogs.splice(0, existingLogs.length, ...monitorData.orToRoomTransfers);
            }
            lastTransferAt = typeof monitorData.lastTransferAt === 'string' ? monitorData.lastTransferAt : lastTransferAt;
            lastTransferRoute = typeof monitorData.lastTransferRoute === 'string' ? monitorData.lastTransferRoute : lastTransferRoute;
            lastTransferRoomType =
              monitorData.lastTransferRoomType === 'ICU' || monitorData.lastTransferRoomType === 'Ordinary Room'
                ? monitorData.lastTransferRoomType
                : lastTransferRoomType;
          }
        }
      } catch {
        // Non-fatal; proceed with best available state
      }
    } else {
      lastError = vercelRes.error || 'vercel_dispatch_failed';
    }
  }

  // Fallback path: local handling for paused/dry-run, or direct Green API backup if both Vercel nodes failed
  // (Only or_to_room transfers are sent via direct Green API fallback; room_to_or VIP filtering is owned by Vercel.)
  const fallbackTransfers = pendingTransfers.filter((t) => t.direction !== 'room_to_or');
  if (!handledByVercel && fallbackTransfers.length > 0) {
    const canFallbackGreenApi = !enabled || paused || dryRun || isGreenApiConfigured(env);
    if (!canFallbackGreenApi) {
      failedTransfers = fallbackTransfers.length;
      lastError = `${lastError ? `${lastError}; ` : ''}green_api_not_configured_on_gateway`;
    } else {
      for (const t of fallbackTransfers) {
        const keys = buildOrTransferDedupKeys(t);
        if (keys.length === 0 || keys.some((k) => k in notifiedMap)) continue;

        // Re-read dedicated state/or_transfer_monitor right before claiming to prevent race with Bridge or Vercel
        const claimCheckRes = await fetchFn(
          `${supabaseUrl}/rest/v1/rtdb_nodes?path=eq.${OR_TRANSFER_MONITOR_PATH}&select=data`,
          { method: 'GET', headers: sbHeaders },
        );
        if (claimCheckRes.ok) {
          const claimRows = (await claimCheckRes.json()) as Array<{ data?: any }>;
          if (claimRows?.[0]?.data && typeof claimRows[0].data === 'object') {
            monitorData = { ...claimRows[0].data };
            notifiedMap = pruneRollingDedupMap(monitorData.orTransferNotifiedAt, nowMs);
          }
        }
        if (keys.some((k) => k in notifiedMap)) continue;

        const currentPaused = Boolean(monitorData.orTransferAutomationPaused) || paused;
        const cairoTime = formatCairoTime(new Date(nowMs));

        // Atomically claim insert-only lock rows in rtdb_nodes before sending via direct Green API
        const acquiredLocks: string[] = [];
        let lockConflict = false;
        if (enabled && !currentPaused && !dryRun) {
          for (const k of keys) {
            const lp = `locks/or_transfer/${k}`;
            const won = await claimAtomicOrLock(supabaseUrl, sbHeaders, lp, nowMs, ROLLING_DEDUP_TTL_MS, fetchFn);
            if (!won) {
              lockConflict = true;
              break;
            }
            acquiredLocks.push(lp);
          }
          if (lockConflict) {
            for (const lp of acquiredLocks) {
              await releaseAtomicOrLock(supabaseUrl, sbHeaders, lp, fetchFn);
            }
            continue;
          }
        }

        // Claim dual keys in dedicated state/or_transfer_monitor before sending
        const claimedMap: Record<string, number> = { ...notifiedMap };
        for (const k of keys) claimedMap[k] = nowMs;
        const nowIso = new Date(nowMs).toISOString();
        const claimUpsert = await fetchFn(`${supabaseUrl}/rest/v1/rtdb_nodes`, {
          method: 'POST',
          headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({
            path: OR_TRANSFER_MONITOR_PATH,
            data: { ...monitorData, dayKey: activeDayKey, orTransferNotifiedAt: claimedMap },
            updated_at: nowIso,
          }),
        });
        if (!claimUpsert.ok) {
          for (const lp of acquiredLocks) {
            await releaseAtomicOrLock(supabaseUrl, sbHeaders, lp, fetchFn);
          }
          failedTransfers++;
          lastError = `claim_upsert_http_${claimUpsert.status}`;
          continue;
        }
        notifiedMap = claimedMap;
        monitorData.orTransferNotifiedAt = claimedMap;
        monitorDirty = true;

        let status: 'sent' | 'paused' | 'dry_run' = 'sent';
        if (!enabled || currentPaused) {
          status = 'paused';
          dispatchPath = 'paused';
          suppressedTransfers++;
        } else if (dryRun) {
          status = 'dry_run';
          dispatchPath = 'dry_run';
          sentTransfers++;
        } else {
          const message = formatOrTransferMessage(t, cairoTime);
          const ok = await sendViaGreenApi(env, message, groups, fetchFn);
          if (!ok) {
            for (const lp of acquiredLocks) {
              await releaseAtomicOrLock(supabaseUrl, sbHeaders, lp, fetchFn);
            }
            failedTransfers++;
            lastError = `${lastError ? `${lastError}; ` : ''}direct_green_api_failed`;
            for (const k of keys) delete notifiedMap[k];
            monitorData.orTransferNotifiedAt = notifiedMap;
            await fetchFn(`${supabaseUrl}/rest/v1/rtdb_nodes`, {
              method: 'POST',
              headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({
                path: OR_TRANSFER_MONITOR_PATH,
                data: { ...monitorData, dayKey: activeDayKey, orTransferNotifiedAt: notifiedMap },
                updated_at: new Date().toISOString(),
              }),
            });
            continue;
          }
          dispatchPath = 'direct_green_api';
          sentTransfers++;
        }

        lastTransferAt = nowIso;
        lastTransferRoute = `${t.fromRoom || 'OR'} → ${t.toRoom}`;
        lastTransferRoomType = t.roomType;

        const alreadyLogged = existingLogs.some((ex) =>
          buildOrTransferDedupKeys({ name: ex?.name, mrn: ex?.mrn, toRoom: ex?.toRoom }).some((ek) =>
            keys.includes(ek),
          ),
        );
        if (!alreadyLogged) {
          const logEntry: OrTransferLogEntry = {
            id: `or-cf-${nowMs}-${Math.random().toString(36).slice(2, 7)}`,
            ...t,
            transferTime: cairoTime,
            source: 'cloudflare',
            status,
          };
          existingLogs.unshift(logEntry);
        }
      }
    }
  }

  // Never advance orWorkerLastOccUpdatedAt or drop sightings if any detected transfer failed to dispatch,
  // so the next 3-minute cron tick automatically retries!
  const shouldAdvanceCursor = failedTransfers === 0;
  const nextWorkerCursor = shouldAdvanceCursor
    ? (occUpdatedAt || monitorData.orWorkerLastOccUpdatedAt || '')
    : (monitorData.orWorkerLastOccUpdatedAt || '');
  const sightingsToPersist = shouldAdvanceCursor ? updatedSightings : prevSightings;

  if (monitorDirty && shouldAdvanceCursor) {
    const nowIso = new Date(nowMs).toISOString();
    const updatedMonitor = {
      ...monitorData,
      dayKey: activeDayKey,
      orRecentSightings: sightingsToPersist,
      orTransferNotifiedAt: notifiedMap,
      orToRoomTransfers: existingLogs.slice(0, 200),
      orTransferAutomationPaused: Boolean(monitorData.orTransferAutomationPaused),
      orWorkerLastOccUpdatedAt: nextWorkerCursor,
      lastTransferAt,
      lastTransferRoute,
      lastTransferRoomType,
    };
    await fetchFn(`${supabaseUrl}/rest/v1/rtdb_nodes`, {
      method: 'POST',
      headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        path: OR_TRANSFER_MONITOR_PATH,
        data: updatedMonitor,
        updated_at: nowIso,
      }),
    });
  }

  if (shouldAdvanceCursor) {
    lastProcessedOccUpdatedAtInIsolate = occUpdatedAt;
  }
  return {
    skipped: false,
    sentTransfers,
    suppressedTransfers,
    failedTransfers,
    dispatchPath,
    lastError,
    sightingsCount: Object.keys(updatedSightings).length,
    occupancyUpdatedAt: occUpdatedAt || null,
  };
}

function isAuthorized(request: Request, env: OrTransferCheckEnv): boolean {
  const expected = String(env.OR_TRANSFER_CRON_SECRET || env.CRON_SECRET || '').trim();
  if (!expected) return true;
  const url = new URL(request.url);
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const headerSecret = (request.headers.get('x-cron-secret') || '').trim();
  const querySecret = (url.searchParams.get('secret') || '').trim();
  return bearer === expected || headerSecret === expected || querySecret === expected;
}

async function handleRequest(context: PagesEventContext<OrTransferCheckEnv>): Promise<Response> {
  const url = new URL(context.request.url);
  if (url.searchParams.get('health') === '1') {
    const env = context.env || {};
    return Response.json({
      ok: true,
      endpoint: 'elite-occu-gateway/api/whatsapp/or-transfer-check',
      configured: Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY),
      vercelTargetsCount: getVercelOrTransferEventUrls(env).length,
      greenApiFallbackConfigured: isGreenApiConfigured(env),
    });
  }

  if (url.searchParams.get('probe') === '1') {
    if (!isAuthorized(context.request, context.env || {})) {
      return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }
    const probes = await probeVercelTargets(context.env || {});
    return Response.json({ ok: true, probes });
  }

  if (!isAuthorized(context.request, context.env || {})) {
    return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const force = url.searchParams.get('force') === '1';
  const summary = await runOrTransferCheck(context.env || {}, { force });
  return Response.json({ ok: true, ...summary });
}

export const onRequestGet: PagesFunction<OrTransferCheckEnv> = handleRequest;
export const onRequestPost: PagesFunction<OrTransferCheckEnv> = handleRequest;
