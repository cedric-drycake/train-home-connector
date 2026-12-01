// Train home connector: a small MCP server (Streamable HTTP, JSON responses) on one Cloudflare Worker.
// Live Belgian trains from iRail (SNCB open data) and door-to-door public transport directions from Transitous.
//
// Tools
//   trip        next train connections between two stations (iRail)
//   departures  live departure board of one station (iRail)
//   directions  door-to-door public transport directions between two places (Transitous), with train legs
//               completed from iRail (full train name, platform, live delay)
//
// Settings (Cloudflare: Worker > Settings > Variables and Secrets)
//   TOKEN             secret. The connector URL is https://<worker>/mcp/<TOKEN>
//   TOKEN_SHA256      instead of TOKEN: the SHA-256 (hex) of the token, so the token itself is stored nowhere.
//                     One of TOKEN or TOKEN_SHA256 is required; without either, every request gets 404.
//   HOME_STATION      optional. A station name; each train says whether and where it calls there
//   COVERED_AGENCIES  optional, comma separated agency names your pass covers (default "NMBS/SNCB"),
//                     e.g. "NMBS/SNCB,STIB". Other agencies are flagged as needing their own ticket
//   CONTACT           optional. Contact sent in the User-Agent (default: this project's repository URL)
//
// Data: iRail (https://irail.be), Transitous (https://transitous.org/sources/), OpenStreetMap contributors.
// License: MIT (see LICENSE).

const REPO = "https://github.com/cedric-drycake/train-home-connector";
const VERSION = "1.1.0";
const IRAIL = "https://api.irail.be/v1/";
const TRANSITOUS = "https://api.transitous.org/api/";
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DASH = String.fromCharCode(8211);
const ACCENTS = new RegExp("[" + String.fromCharCode(0x300) + "-" + String.fromCharCode(0x36f) + "]", "g");

let CFG = { home: "", covered: ["nmbssncb"], ua: "TrainHomeConnector/" + VERSION + " (+" + REPO + ")" };
function configure(env) {
  env = env || {};
  const covered = String(env.COVERED_AGENCIES || "NMBS/SNCB").split(",").map(s => norm(s)).filter(Boolean);
  CFG = { home: String(env.HOME_STATION || "").trim(), covered, ua: "TrainHomeConnector/" + VERSION + " (+" + (env.CONTACT || REPO) + ")" };
}

const ALIASES = { brussels: "Bruxelles-Central", bruxelles: "Bruxelles-Central", brussel: "Bruxelles-Central" };
// The 35 SNCB stations of the Brussels zone (names starting with Bruxelles/Brussel are matched separately)
const BRUSSELS_ZONE = ["anderlecht", "arcades", "berchemsainteagathe", "berchemsteagathe", "bockstael", "boitsfort", "boondael", "bordet",
  "delta", "etterbeek", "evere", "forestest", "forestmidi", "germoir", "haren", "harensud", "jette", "meiser", "merode", "moensberg",
  "schaerbeek", "simonis", "saintjob", "stjob", "tourettaxis", "thurnentaxis", "ucclecalevoet", "ucclestalle", "vivierdoie", "watermael"];

const SCAN_NOTE = "Each train leg says whether the train calls at the home station set in the connector's settings or at a Brussels-zone station, and where that is compared with the ride (board, alight, ride, ahead, behind, calls); scan is green if it calls at either, red if neither.";
const TOOLS = [
  {
    name: "trip",
    title: "Next trains between two stations",
    description: "Live next connections between two Belgian stations from iRail (SNCB), with departure and arrival times, delays, platforms and changes. Each train leg carries its full name (origin " + DASH + " destination) and the destination shown on the board. " + SCAN_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Departure station name, e.g. Mons, Bruxelles-Central" },
        to: { type: "string", description: "Arrival station name" },
        results: { type: "integer", minimum: 1, maximum: 6, description: "Number of connections (default 4)" },
        time: { type: "string", description: "Optional time HH:MM (Belgian time); default now" },
        timesel: { type: "string", enum: ["departure", "arrival"], description: "Whether 'time' is the departure time (default) or the time to arrive by" },
        date: { type: "string", description: "Optional date YYYY-MM-DD; default today" }
      },
      required: ["from", "to"]
    },
    annotations: { readOnlyHint: true, openWorldHint: true, title: "Next trains between two stations" }
  },
  {
    name: "departures",
    title: "Live departure board",
    description: "Live departure board of one Belgian station from iRail (SNCB): time, delay, platform, train, destination and the train's full name (origin " + DASH + " destination). " + SCAN_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        station: { type: "string", description: "Station name, e.g. Mons" },
        results: { type: "integer", minimum: 1, maximum: 10, description: "Number of departures (default 8)" }
      },
      required: ["station"]
    },
    annotations: { readOnlyHint: true, openWorldHint: true, title: "Live departure board" }
  },
  {
    name: "directions",
    title: "Door-to-door public transport directions",
    description: "Door-to-door public transport directions in Belgium from Transitous (walking, metro, tram, bus and train), between two places given as 'lat,lon' or as an address. Each step has its times, line, direction and stops; walking steps have their distance. Train steps are completed from iRail with the train's full name, platform and live delay. " + SCAN_NOTE + " Steps run by an agency that is not in the connector's covered list are flagged as needing their own ticket.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start: 'lat,lon' or an address, e.g. 'Grand-Place 1, Bruxelles'" },
        to: { type: "string", description: "Destination: 'lat,lon' or an address" },
        fromName: { type: "string", description: "Optional label for the start, e.g. Home" },
        toName: { type: "string", description: "Optional label for the destination, e.g. Office" },
        results: { type: "integer", minimum: 1, maximum: 5, description: "Number of itineraries (default 4)" },
        time: { type: "string", description: "Optional time HH:MM (Belgian time); default now" },
        timesel: { type: "string", enum: ["departure", "arrival"], description: "Whether 'time' is the departure time (default) or the time to arrive by" },
        date: { type: "string", description: "Optional date YYYY-MM-DD; default today" }
      },
      required: ["from", "to"]
    },
    annotations: { readOnlyHint: true, openWorldHint: true, title: "Door-to-door public transport directions" }
  }
];

const mem = new Map();
function norm(s) { return String(s || "").normalize("NFD").replace(ACCENTS, "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
const isHome = s => !!CFG.home && norm(s) === norm(CFG.home);
const isBX = s => {
  const n = norm(s);
  if (/airport|aeroport|luchthaven|national|zaventem/.test(n)) return false;
  return n.startsWith("bruxelles") || n.startsWith("brussel") || BRUSSELS_ZONE.includes(n);
};
const station = s => ALIASES[norm(s)] || String(s || "").trim();
const num = v => (v === undefined || v === null || v === "" ? 0 : Number(v));
const mins = v => Math.round(num(v) / 60);
const flag = v => String(v) === "1";
const clamp = (v, lo, hi, dflt) => Math.min(hi, Math.max(lo, parseInt(v || dflt, 10) || dflt));
const TIME_FMT = new Intl.DateTimeFormat("fr-BE", { timeZone: "Europe/Brussels", hour: "2-digit", minute: "2-digit", hour12: false });
const fmtMs = ms => TIME_FMT.format(new Date(ms));
const fmtTime = t => fmtMs(num(t) * 1000);
function brusselsParts(ms) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return p;
}
const ddmmyyMs = ms => { const p = brusselsParts(ms); return p.day + p.month + p.year.slice(2); };
const ddmmyy = t => ddmmyyMs(num(t) * 1000);
function brusselsToIso(date, time) {
  let d = date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || "")) { const p = brusselsParts(Date.now()); d = p.year + "-" + p.month + "-" + p.day; }
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, da, h, mi);
  let t = wall;
  for (let k = 0; k < 3; k++) {
    const p = brusselsParts(t);
    const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    t += wall - shown;
  }
  return new Date(t).toISOString();
}
const platform = o => (o && (o.platforminfo && o.platforminfo.name || o.platform)) || "";

async function getJson(url, ttl, label) {
  const hit = mem.get(url);
  if (hit && hit.exp > Date.now()) return hit.data;
  const r = await fetch(url, { headers: { "User-Agent": CFG.ua, Accept: "application/json" } });
  if (r.status === 429) throw new Error(label + " is busy (too many requests). Try again in a minute.");
  if (!r.ok) {
    let msg = label + " answered " + r.status;
    try { const j = await r.json(); if (j && (j.message || j.error)) msg = label + ": " + (j.message || j.error); } catch (e) { }
    throw new Error(msg);
  }
  const data = await r.json();
  if (ttl) {
    mem.set(url, { data, exp: Date.now() + ttl * 1000 });
    if (mem.size > 300) mem.delete(mem.keys().next().value);
  }
  return data;
}
function irail(path, params, ttl) {
  const u = new URL(IRAIL + path);
  for (const [k, v] of Object.entries({ ...params, format: "json", lang: "fr" })) if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
  return getJson(u.toString(), ttl, "iRail");
}
function transitous(path, params, ttl) {
  const u = new URL(TRANSITOUS + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
  return getJson(u.toString(), ttl, "Transitous");
}

function trainLabel(vehicle, vinfo) {
  const id = String(vehicle || (vinfo && vinfo["@id"]) || "");
  const m = id.split(".").pop().match(/^([A-Z]+)(\d+)$/) || [];
  const type = (vinfo && vinfo.type) || m[1] || "";
  const number = (vinfo && vinfo.number) || m[2] || "";
  return { id, type, number, train: (vinfo && vinfo.shortname) || (type + " " + number).trim() };
}

async function lookupVehicles(list) {
  const out = new Map();
  const todo = [...new Map(list.filter(x => x.id).map(x => [x.id + "|" + x.date, x])).values()];
  let i = 0;
  const run = async () => {
    while (i < todo.length) {
      const x = todo[i++];
      try {
        const v = await irail("vehicle", { id: x.id, date: x.date }, 120);
        const stops = (v.stops && v.stops.stop) || [];
        const names = stops.map(s => s.station);
        out.set(x.id + "|" + x.date, {
          names,
          stops: stops.map(s => ({
            n: s.station,
            dep: mins(s.departureDelay !== undefined ? s.departureDelay : s.delay),
            arr: mins(s.arrivalDelay !== undefined ? s.arrivalDelay : s.delay),
            p: platform(s),
            x: flag(s.canceled) || flag(s.departureCanceled) || flag(s.arrivalCanceled)
          })),
          origin: names[0] || "",
          destination: names[names.length - 1] || "",
          callsHome: names.some(isHome),
          callsBrussels: names.some(isBX)
        });
      } catch (e) { out.set(x.id + "|" + x.date, null); }
    }
  };
  await Promise.all([run(), run(), run()]);
  return out;
}

// Where a station group lies on this train compared with the traveller's ride:
// "board" / "alight" (the ride starts or ends there), "ride" (passed during the ride),
// "ahead" (the train goes on there afterwards), "behind" (the train came from there), "calls", or null.
function where(names, test, fromSt, toSt) {
  const n = names.map(norm);
  const idx = names.map((s, i) => (test(s) ? i : -1)).filter(i => i >= 0);
  if (!idx.length) return null;
  const iF = fromSt ? n.indexOf(norm(fromSt)) : -1;
  if (iF < 0) return "calls";
  const iT = toSt ? n.indexOf(norm(toSt), iF + 1) : -1;
  const end = iT >= 0 ? iT : iF;
  if (idx.includes(iF)) return "board";
  if (iT >= 0 && idx.includes(iT)) return "alight";
  if (idx.some(i => i > iF && i < end)) return "ride";
  if (idx.some(i => i > end)) return "ahead";
  if (idx.some(i => i < iF)) return "behind";
  return "calls";
}

function enrich(base, info, board, fromSt, toSt) {
  if (!info) return { ...base, name: base.name || (board ? "towards " + board : base.train), origin: base.origin || "", destination: base.destination || board || "", callsHome: null, callsBrussels: null, home: null, brussels: null, scan: "unknown" };
  const home = CFG.home ? where(info.names, isHome, fromSt, toSt) : null;
  return {
    ...base,
    home,
    brussels: where(info.names, isBX, fromSt, toSt),
    name: info.origin && info.destination ? info.origin + " " + DASH + " " + info.destination : (base.name || (board ? "towards " + board : base.train)),
    origin: info.origin,
    destination: info.destination || board || "",
    callsHome: CFG.home ? info.callsHome : null,
    callsBrussels: info.callsBrussels,
    scan: info.callsHome || info.callsBrussels ? "green" : "red"
  };
}

async function toolTrip(args) {
  if (!args || !args.from || !args.to) throw new Error("Give both 'from' and 'to' stations.");
  const results = clamp(args.results, 1, 6, 4);
  const arriveBy = args.timesel === "arrival";
  const params = { from: station(args.from), to: station(args.to), results: arriveBy ? undefined : results, timesel: arriveBy ? "arrival" : "departure", typeOfTransport: "automatic" };
  if (args.time && /^\d{1,2}:\d{2}$/.test(args.time)) params.time = args.time.replace(":", "").padStart(4, "0");
  if (args.date && /^\d{4}-\d{2}-\d{2}$/.test(args.date)) params.date = args.date.slice(8, 10) + args.date.slice(5, 7) + args.date.slice(2, 4);
  const data = await irail("connections", params, 30);
  const all = data.connection || [];
  const conns = arriveBy ? all.slice(-results) : all.slice(0, results);
  const raw = conns.map(c => {
    const vias = (c.vias && c.vias.via) || [];
    const legs = [];
    let cur = { dep: c.departure, from: c.departure.station, vehicle: c.departure.vehicle, vinfo: c.departure.vehicleinfo, board: c.departure.direction && c.departure.direction.name };
    for (const v of vias) {
      legs.push({ ...cur, arr: v.arrival || {}, to: v.station });
      const d = v.departure || {};
      cur = { dep: d, from: v.station, vehicle: d.vehicle || v.vehicle, vinfo: d.vehicleinfo || v.vehicleinfo, board: (d.direction && d.direction.name) || (v.direction && v.direction.name) };
    }
    legs.push({ ...cur, arr: c.arrival, to: c.arrival.station });
    return { c, legs };
  });
  const wanted = [];
  for (const r of raw) for (const l of r.legs) if (l.vehicle && !flag(l.dep.walking)) wanted.push({ id: l.vehicle, date: ddmmyy(l.dep.time) });
  const info = await lookupVehicles(wanted);
  const connections = raw.map(({ c, legs }) => ({
    departs: fmtTime(c.departure.time),
    departsDelayMin: mins(c.departure.delay),
    departsPlatform: platform(c.departure),
    arrives: fmtTime(c.arrival.time),
    arrivesDelayMin: mins(c.arrival.delay),
    durationMin: mins(c.duration),
    changes: legs.length - 1,
    canceled: legs.some(l => flag(l.dep.canceled) || flag(l.arr.canceled)),
    legs: legs.map(l => {
      if (!l.vehicle || flag(l.dep.walking)) return { walk: true, from: l.from, to: l.to, departs: fmtTime(l.dep.time), arrives: fmtTime(l.arr.time) };
      const base = {
        ...trainLabel(l.vehicle, l.vinfo),
        board: l.board || "",
        from: l.from,
        to: l.to,
        departs: fmtTime(l.dep.time),
        departsDelayMin: mins(l.dep.delay),
        departsPlatform: platform(l.dep),
        arrives: fmtTime(l.arr.time),
        arrivesDelayMin: mins(l.arr.delay),
        arrivesPlatform: platform(l.arr),
        canceled: flag(l.dep.canceled) || flag(l.arr.canceled)
      };
      return enrich(base, info.get(l.vehicle + "|" + ddmmyy(l.dep.time)), l.board, l.from, l.to);
    })
  }));
  return { from: params.from, to: params.to, homeStation: CFG.home || null, updated: new Date().toISOString(), source: "iRail (SNCB open data)", connections };
}

async function toolDepartures(args) {
  if (!args || !args.station) throw new Error("Give a 'station'.");
  const results = clamp(args.results, 1, 10, 8);
  const st = station(args.station);
  const data = await irail("liveboard", { station: st, arrdep: "departure" }, 30);
  const deps = ((data.departures && data.departures.departure) || []).slice(0, results);
  const info = await lookupVehicles(deps.map(d => ({ id: d.vehicle, date: ddmmyy(d.time) })));
  const departures = deps.map(d => enrich({
    ...trainLabel(d.vehicle, d.vehicleinfo),
    board: d.station || "",
    time: fmtTime(d.time),
    delayMin: mins(d.delay),
    platform: platform(d),
    canceled: flag(d.canceled)
  }, info.get(d.vehicle + "|" + ddmmyy(d.time)), d.station, data.station || st, null));
  return { station: data.station || st, homeStation: CFG.home || null, updated: new Date().toISOString(), source: "iRail (SNCB open data)", departures };
}

// ---------- door-to-door directions (Transitous) ----------

const LATLON = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
const MODES = { WALK: "walk", BIKE: "bike", SUBWAY: "metro", METRO: "metro", TRAM: "tram", BUS: "bus", COACH: "bus", FERRY: "ferry", ODM: "taxi",
  RAIL: "train", REGIONAL_RAIL: "train", REGIONAL_FAST_RAIL: "train", HIGHSPEED_RAIL: "train", LONG_DISTANCE: "train", NIGHT_RAIL: "train", SUBURBAN: "train" };
const isSncb = l => /nmbs|sncb/i.test(String(l.agencyName || l.agencyId || ""));
const covered = agency => CFG.covered.includes(norm(agency));

function areaOf(h) {
  const areas = h.areas || [];
  const a = areas.find(x => x.default) || areas.filter(x => x.adminLevel >= 7 && x.adminLevel <= 9).pop() || areas[areas.length - 1];
  return a ? a.name : "";
}

async function resolvePlace(text, label) {
  const m = LATLON.exec(text || "");
  if (m) return { lat: +m[1], lon: +m[2], name: label || "", found: "" };
  const hits = await transitous("v1/geocode", { text: String(text).slice(0, 200), language: "fr" }, 86400);
  const h = (hits || [])[0];
  if (!h) throw new Error("Could not find this place: " + text);
  const area = areaOf(h);
  const found = h.name + (area && norm(h.name).indexOf(norm(area)) < 0 ? ", " + area : "");
  return { lat: h.lat, lon: h.lon, name: label || found, found };
}

function legOut(l, A, B, trains) {
  const mode = MODES[l.mode] || "other";
  const start = Date.parse(l.startTime), end = Date.parse(l.endTime);
  const delay = l.realTime && l.scheduledStartTime ? Math.round((start - Date.parse(l.scheduledStartTime)) / 60000) : 0;
  const fromName = l.from && l.from.name === "START" ? (A.name || "Start") : (l.from && l.from.name) || "";
  const toName = l.to && l.to.name === "END" ? (B.name || "Destination") : (l.to && l.to.name) || "";
  const common = { mode, from: fromName, to: toName, departs: fmtMs(start), arrives: fmtMs(end), minutes: Math.round((end - start) / 60000) };
  if (mode === "walk" || mode === "bike") {
    return { ...common, walk: mode === "walk", meters: Math.round(l.distance || 0), fromLL: [l.from.lat, l.from.lon], toLL: [l.to.lat, l.to.lon] };
  }
  const out = {
    ...common,
    agency: l.agencyName || "",
    covered: covered(l.agencyName || l.agencyId || ""),
    line: l.routeShortName || l.displayName || "",
    displayName: l.displayName || l.routeShortName || "",
    headsign: l.headsign || "",
    tripFrom: (l.tripFrom && l.tripFrom.name) || "",
    tripTo: (l.tripTo && l.tripTo.name) || "",
    color: l.routeColor || "",
    textColor: l.routeTextColor || "",
    delayMin: delay,
    realtime: !!l.realTime,
    canceled: !!l.cancelled,
    stops: (l.intermediateStops || []).length,
    fromTrack: (l.from && l.from.track) || "",
    toTrack: (l.to && l.to.track) || ""
  };
  if (mode === "train" && isSncb(l) && l.tripShortName) {
    const type = String(l.routeShortName || "").replace(/[^A-Z]/g, "") || "IC";
    const ref = { id: "BE.NMBS." + type + l.tripShortName, date: ddmmyyMs(start) };
    trains.push(ref);
    out.train = { type, number: String(l.tripShortName), ref };
  }
  return out;
}

function finishTrain(leg, info) {
  if (!leg.train) return leg;
  const { type, number, ref } = leg.train;
  const vi = info.get(ref.id + "|" + ref.date);
  const base = {
    ...leg, train: type + " " + number, type, number, id: ref.id,
    board: leg.headsign || leg.tripTo || "",
    name: leg.tripFrom && leg.tripTo ? leg.tripFrom + " " + DASH + " " + leg.tripTo : "",
    origin: leg.tripFrom, destination: leg.tripTo,
    departsDelayMin: leg.delayMin, arrivesDelayMin: leg.delayMin,
    departsPlatform: leg.fromTrack, arrivesPlatform: leg.toTrack
  };
  if (vi) {
    const sF = vi.stops.find(s => norm(s.n) === norm(leg.from));
    const sT = vi.stops.find(s => norm(s.n) === norm(leg.to));
    if (sF) { base.departsDelayMin = sF.dep; base.departsPlatform = sF.p || base.departsPlatform; if (sF.x) base.canceled = true; }
    if (sT) { base.arrivesDelayMin = sT.arr; base.arrivesPlatform = sT.p || base.arrivesPlatform; }
  }
  delete base.fromTrack; delete base.toTrack; delete base.delayMin;
  return enrich(base, vi, base.board, leg.from, leg.to);
}

async function toolDirections(args) {
  if (!args || !args.from || !args.to) throw new Error("Give both 'from' and 'to' (an address or 'lat,lon').");
  const results = clamp(args.results, 1, 5, 4);
  const arriveBy = args.timesel === "arrival";
  const [A, B] = await Promise.all([resolvePlace(args.from, args.fromName), resolvePlace(args.to, args.toName)]);
  const timed = args.time && /^\d{1,2}:\d{2}$/.test(args.time);
  const when = timed ? brusselsToIso(args.date, args.time) : new Date().toISOString();
  const data = await transitous("v5/plan", {
    fromPlace: A.lat + "," + A.lon, toPlace: B.lat + "," + B.lon,
    time: when, arriveBy: arriveBy ? "true" : "false", numItineraries: results + 2
  }, 30);
  let its = data.itineraries || [];
  const seen = new Set();
  its = its.filter(it => {
    const sig = it.legs.filter(l => l.mode !== "WALK").map(l => (l.displayName || l.routeShortName) + "@" + l.startTime).join(">") || "walk";
    if (seen.has(sig)) return false;
    seen.add(sig);
    return true;
  });
  if (arriveBy) its = its.sort((a, b) => Date.parse(b.endTime) - Date.parse(a.endTime)).slice(0, results).reverse();
  else its = its.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime)).slice(0, results);
  const trains = [];
  const shaped = its.map(it => ({ it, legs: it.legs.map(l => legOut(l, A, B, trains)) }));
  const info = await lookupVehicles(trains);
  const itineraries = shaped.map(({ it, legs }) => {
    const done = legs.map(l => finishTrain(l, info));
    const tr = done.filter(l => l.mode === "train" && l.train);
    const firstRide = done.find(l => !l.walk && l.mode !== "bike");
    return {
      departs: fmtMs(Date.parse(it.startTime)),
      arrives: fmtMs(Date.parse(it.endTime)),
      departsDelayMin: firstRide ? (firstRide.departsDelayMin !== undefined ? firstRide.departsDelayMin : firstRide.delayMin || 0) : 0,
      durationMin: Math.round((it.duration || 0) / 60),
      transfers: it.transfers || 0,
      scan: !tr.length ? "none" : tr.some(l => l.scan === "red") ? "red" : tr.every(l => l.scan === "green") ? "green" : "unknown",
      otherTicket: done.filter(l => l.covered === false).map(l => l.agency).filter((v, i, a) => v && a.indexOf(v) === i),
      canceled: done.some(l => l.canceled),
      legs: done
    };
  });
  const walk = (data.direct || []).find(d => (d.legs || []).every(l => l.mode === "WALK"));
  const direct = walk && walk.duration <= 40 * 60 ? { minutes: Math.round(walk.duration / 60), meters: Math.round((walk.legs || []).reduce((s, l) => s + (l.distance || 0), 0)) } : null;
  return {
    from: { name: A.name, found: A.found, lat: A.lat, lon: A.lon },
    to: { name: B.name, found: B.found, lat: B.lat, lon: B.lon },
    homeStation: CFG.home || null,
    updated: new Date().toISOString(),
    source: "Routes: Transitous (https://transitous.org/sources/), map data OpenStreetMap contributors; train details: iRail",
    direct,
    itineraries
  };
}

// ---------- MCP plumbing ----------

async function handle(m) {
  if (!m || typeof m !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  const isNote = m.id === undefined || m.id === null;
  const reply = result => (isNote ? null : { jsonrpc: "2.0", id: m.id, result });
  const fail = (code, message) => (isNote ? null : { jsonrpc: "2.0", id: m.id, error: { code, message } });
  switch (m.method) {
    case "initialize": {
      const asked = m.params && m.params.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "train-home-connector", title: "Belgian trains and directions", version: VERSION },
        instructions: "Live Belgian trains from iRail (SNCB open data) and door-to-door public transport directions from Transitous. Use 'trip' for train connections between two stations, 'departures' for a station's live board and 'directions' for door-to-door routes with walking, metro, tram, bus and train. Each train carries its full name (origin " + DASH + " destination) and whether it calls at the configured home station or in Brussels."
      });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: TOOLS });
    case "tools/call": {
      const name = m.params && m.params.name;
      const args = (m.params && m.params.arguments) || {};
      try {
        let out;
        if (name === "trip") out = await toolTrip(args);
        else if (name === "departures") out = await toolDepartures(args);
        else if (name === "directions") out = await toolDirections(args);
        else return fail(-32602, "Unknown tool: " + name);
        return reply({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, isError: false });
      } catch (e) {
        return reply({ content: [{ type: "text", text: String(e && e.message || e) }], isError: true });
      }
    }
    default:
      if (isNote) return null;
      return fail(-32601, "Method not found: " + m.method);
  }
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, GET, OPTIONS, DELETE", "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version", "Access-Control-Expose-Headers": "Mcp-Session-Id" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });

async function authorized(env, seg) {
  if (!env || !seg) return false;
  if (env.TOKEN) return seg === String(env.TOKEN);
  if (env.TOKEN_SHA256) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seg));
    const hex = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
    const want = String(env.TOKEN_SHA256).trim().toLowerCase();
    let diff = hex.length ^ want.length;
    for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ (want.charCodeAt(i) || 0);
    return diff === 0;
  }
  return false;
}

export default {
  async fetch(request, env) {
    configure(env);
    const url = new URL(request.url);
    const m = /^\/mcp\/([^/]+)\/?$/.exec(url.pathname);
    if (!m || !(await authorized(env, decodeURIComponent(m[1])))) return new Response("Not found", { status: 404 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST", ...CORS } });
    let body;
    try { body = await request.json(); } catch (e) { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    const batch = Array.isArray(body);
    const out = [];
    for (const m of batch ? body : [body]) { const r = await handle(m); if (r) out.push(r); }
    if (!out.length) return new Response(null, { status: 202, headers: CORS });
    return json(batch ? out : out[0]);
  }
};
