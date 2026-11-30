// The raw scan data ScanPro keeps on this PC, as far as the local server's
// GET /scanpro/v1/scan-sessions/{scanSessionId} can see it (ScanPro_Rescan_API.md §4.1).
//
// The real ScanPro writes raw scan data for every case it scans, keyed by the launch payload's
// `case.ID`, and every time it is launched it first purges what is older than that launch's
// `rawDataRetentionDays` (default 7). A later launch with the same `case.ID` imports what is left
// ("continue last scan"). The web app asks the local server, before it launches, whether that data
// is still here.
//
// This simulator has no raw scan data, so it keeps the one fact the route reports: which scan
// sessions were launched on this machine and when they were last written. A successful /start
// with a `case.ID` purges like ScanPro does, then records (or touches) that session:
//
//   <stateDir>/scan-sessions/sessions.json   { schema, sessions: { <id lower case>: { scanSessionId, createdAt, updatedAt } } }
//
// The file survives restarts of the app and of the service, like the real data on disk.
// Writes are atomic (temp file + rename), as in ota/store.js.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isoWithOffset } from '../telemetry.js';

export const DEFAULT_RAW_DATA_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEMA = 1;

// `case.ID` is a GUID; the contract compares it case-insensitively.
export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A positive integer, or null for anything else. */
export function parseRetentionDays(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The retention a launch payload asks for: its `rawDataRetentionDays`, else ScanPro's default. */
export function launchRetentionDays(decoded) {
  return parseRetentionDays(decoded?.rawDataRetentionDays) ?? DEFAULT_RAW_DATA_RETENTION_DAYS;
}

/** The scan session a launch payload opens: its `case.ID`, or null. */
export function launchScanSessionId(decoded) {
  const id = decoded?.case?.ID ?? decoded?.case?.Id ?? decoded?.case?.id ?? null;
  return typeof id === 'string' && GUID_RE.test(id) ? id : null;
}

/**
 * Open (and create if needed) the scan-session record under `stateDir`.
 * @param {string} stateDir
 * @param {{ now?: () => Date }} [opts]
 */
export function openScanSessionStore(stateDir, { now = () => new Date() } = {}) {
  const dir = join(stateDir, 'scan-sessions');
  const file = join(dir, 'sessions.json');

  function load() {
    if (!existsSync(file)) return { schema: SCHEMA, sessions: {} };
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data && typeof data.sessions === 'object' && data.sessions !== null) return { schema: SCHEMA, sessions: data.sessions };
    } catch {
      // A corrupt file is a machine with no raw data, not a service that cannot start.
    }
    return { schema: SCHEMA, sessions: {} };
  }

  function save(data) {
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file);
  }

  const expiresAtMs = (entry, days) => Date.parse(entry.updatedAt) + days * DAY_MS;

  return {
    file,

    /**
     * What ScanPro does with its raw data when it is launched: purge everything past this launch's
     * retention, then (it is about to scan) write the launched session.
     * @returns {{ scanSessionId: string|null, retentionDays: number, purged: string[] }}
     */
    recordLaunch(decoded) {
      const data = load();
      const retentionDays = launchRetentionDays(decoded);
      const at = now();
      const purged = [];
      for (const [key, entry] of Object.entries(data.sessions)) {
        if (!(expiresAtMs(entry, retentionDays) > at.getTime())) {
          purged.push(entry.scanSessionId);
          delete data.sessions[key];
        }
      }
      const scanSessionId = launchScanSessionId(decoded);
      if (scanSessionId) {
        const key = scanSessionId.toLowerCase();
        const stamp = isoWithOffset(at);
        data.sessions[key] = { scanSessionId, createdAt: data.sessions[key]?.createdAt ?? stamp, updatedAt: stamp };
      }
      save(data);
      return { scanSessionId, retentionDays, purged };
    },

    /**
     * The body of GET /scan-sessions/{scanSessionId} for a valid id (§4.1).
     * @param {string} scanSessionId  echoed as given
     * @param {number} [retentionDays]
     * @param {'auto'|'exists'|'missing'} [answer]  simulator override, see sim.js
     */
    lookup(scanSessionId, retentionDays = DEFAULT_RAW_DATA_RETENTION_DAYS, answer = 'auto') {
      const missing = { scanSessionId, exists: false, updatedAt: null, expiresAt: null };
      if (answer === 'missing') return missing;

      const at = now();
      const entry = load().sessions[scanSessionId.toLowerCase()];
      if (entry && expiresAtMs(entry, retentionDays) > at.getTime()) {
        return {
          scanSessionId,
          exists: true,
          updatedAt: entry.updatedAt,
          expiresAt: isoWithOffset(new Date(expiresAtMs(entry, retentionDays))),
        };
      }
      if (answer === 'exists') {
        // Forced: pretend ScanPro wrote this session just now.
        return { scanSessionId, exists: true, updatedAt: isoWithOffset(at), expiresAt: isoWithOffset(new Date(at.getTime() + retentionDays * DAY_MS)) };
      }
      return missing;
    },

    /** Every recorded session, newest first — for the control route and logs. */
    list() {
      return Object.values(load().sessions).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    },

    /** Record a session as last written at `updatedAt` (default now) — e.g. an 8-day-old one. */
    seed(scanSessionId, updatedAt) {
      if (typeof scanSessionId !== 'string' || !GUID_RE.test(scanSessionId)) throw new Error('scanSessionId must be a GUID');
      const when = updatedAt === undefined || updatedAt === null ? now() : new Date(updatedAt);
      if (Number.isNaN(when.getTime())) throw new Error('updatedAt must be an ISO-8601 time');
      const data = load();
      const key = scanSessionId.toLowerCase();
      const stamp = isoWithOffset(when);
      data.sessions[key] = { scanSessionId, createdAt: data.sessions[key]?.createdAt ?? stamp, updatedAt: stamp };
      save(data);
      return data.sessions[key];
    },

    /** Drop one session (the doctor deleted it in ScanPro), or every one when no id is given. */
    forget(scanSessionId) {
      const data = load();
      if (scanSessionId === undefined) {
        const n = Object.keys(data.sessions).length;
        save({ schema: SCHEMA, sessions: {} });
        return n;
      }
      const key = String(scanSessionId).toLowerCase();
      const had = key in data.sessions;
      delete data.sessions[key];
      save(data);
      return had ? 1 : 0;
    },
  };
}
