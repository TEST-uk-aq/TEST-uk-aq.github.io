import "../shared/domain/canonical-current-rows.js";

const helper = globalThis.UkAqCanonicalCurrentRows;

export const groupCanonicalRows = helper.groupCanonicalRows;
export const resolveCanonicalSiteKey = helper.resolveCanonicalSiteKey;
export const resolveCanonicalStationName = helper.resolveCanonicalStationName;

export function collectCanonicalNetworkEntries(row, catalog) {
  return helper.collectCanonicalNetworkEntries(row, catalog, { requireLiveMap: true });
}

export function formatCanonicalNetworkLabel(row, catalog) {
  return helper.formatCanonicalNetworkLabel(row, catalog, { requireLiveMap: true });
}

function sourceNetworkCode(row) {
  return String(row?.network_code ?? "").trim().toLowerCase();
}

function matchedSiteKey(row) {
  const key = resolveCanonicalSiteKey(row);
  return key?.startsWith("match:") ? key : null;
}

export function createNetworkReadingIndex({ resolveValue, resolveTimestamp, resolvePollutant }) {
  let indexedPollutant;
  let indexedWindowRows;
  let indexedAllWindowRows;
  let networksBySite;

  return (pollutant, windowRows, allWindowRows) => {
    if (pollutant === indexedPollutant
        && windowRows === indexedWindowRows && allWindowRows === indexedAllWindowRows) {
      return networksBySite;
    }

    indexedPollutant = pollutant;
    indexedWindowRows = windowRows;
    indexedAllWindowRows = allWindowRows;
    networksBySite = new Map();
    const addReadings = (rows) => {
      for (const row of rows ?? []) {
        const rowPollutant = resolvePollutant(row);
        if (rowPollutant && rowPollutant !== pollutant) continue;
        const site = matchedSiteKey(row);
        const code = sourceNetworkCode(row);
        if (!site || !code || !Number.isFinite(resolveValue(row)) || !resolveTimestamp(row)) continue;
        if (!networksBySite.has(site)) networksBySite.set(site, new Set());
        networksBySite.get(site).add(code);
      }
    };
    addReadings(windowRows);
    if (allWindowRows !== windowRows) addReadings(allWindowRows);
    return networksBySite;
  };
}

export function formatVisibleNetworkLabel(
  row, catalog, selectedCodes, networksBySite, { ownReading = true, additionalReadingCodes } = {},
) {
  if (!catalog.length) return "";
  const site = matchedSiteKey(row);
  const ownCode = sourceNetworkCode(row);
  const unmatchedCode = ownCode || String(row?.station?.network_code ?? "").trim().toLowerCase();
  const readingCodes = networksBySite.get(site);
  const membershipRow = site ? row : { network_code: unmatchedCode };
  return helper.formatCanonicalNetworkLabel(membershipRow, catalog, {
    requireLiveMap: true,
    includeNetwork: (code) => (selectedCodes === null || selectedCodes.has(code))
      && ((site ? (ownReading && code === ownCode) : code === unmatchedCode)
        || readingCodes?.has(code) || additionalReadingCodes?.has(code)),
  });
}

export function buildSourceNetworkCoverage(rows, resolveAreaCode, resolveTimestamp) {
  const coverageByCode = new Map();
  for (const row of rows) {
    const code = sourceNetworkCode(row);
    const area = resolveAreaCode(row);
    if (!code || !area || !resolveTimestamp(row)) continue;
    if (!coverageByCode.has(code)) coverageByCode.set(code, new Set());
    coverageByCode.get(code).add(area);
  }
  return coverageByCode;
}
