import crypto from "node:crypto";

declare const Netlify:
  | {
      env: {
        get(key: string): string | undefined;
      };
    }
  | undefined;

interface ServiceItem {
  id: string;
  name: string;
  duration: number;
  price: number;
}

interface BookingRequestBody {
  service_id?: string;
  date?: string;
  time?: string;
  name?: string;
  phone?: string;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface ServiceAccountJson {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface OAuthTokenJson {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  token_uri?: string;
}

const SERVICES: ServiceItem[] = [
  { id: "taglio", name: "Taglio", duration: 30, price: 18 },
  { id: "barba", name: "Barba / Trattamento", duration: 20, price: 12 },
  { id: "taglio_barba", name: "Taglio + Barba", duration: 50, price: 25 },
];

const SERVICES_MAP = new Map<string, ServiceItem>(SERVICES.map((s) => [s.id, s]));

// JS Date.getUTCDay(): 0=Dom, 1=Lun, 2=Mar, 3=Mer, 4=Gio, 5=Ven, 6=Sab
const GIORNI_APERTURA = new Set<number>([2, 3, 4, 5, 6]);

// Fasce orarie in minuti dalla mezzanotte: 09:00-13:00 e 15:00-19:30
const FASCE_ORARIE: ReadonlyArray<readonly [number, number]> = [
  [9 * 60, 13 * 60],
  [15 * 60, 19 * 60 + 30],
];

const SLOT_STEP_MINUTI = 15;
const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar";
const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";

let cachedAccessToken: { token: string; expiresAtMs: number } | null = null;

function getEnv(key: string): string | undefined {
  if (typeof Netlify !== "undefined" && Netlify?.env) {
    return Netlify.env.get(key);
  }
  return process.env[key];
}

function getTimeZone(): string {
  const raw = (getEnv("SALON_TZ") || getEnv("TZ") || "").trim();
  if (!raw || raw.startsWith(":") || raw === "UTC" || raw === "Etc/UTC") {
    return "Europe/Rome";
  }
  return raw;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function getZonedParts(epochMs: number, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(epochMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = Number.parseInt(part.value, 10);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function getOffsetMinutes(epochMs: number, timeZone: string): number {
  const p = getZonedParts(epochMs, timeZone);
  const asUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtcMs - epochMs) / 60000);
}

function zonedDateTimeToEpochAndIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): { epochMs: number; iso: string } {
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  let epochMs = wallUtcMs - getOffsetMinutes(wallUtcMs, timeZone) * 60000;
  const offsetMin = getOffsetMinutes(epochMs, timeZone);
  epochMs = wallUtcMs - offsetMin * 60000;
  const finalOffset = getOffsetMinutes(epochMs, timeZone);

  const sign = finalOffset >= 0 ? "+" : "-";
  const absOff = Math.abs(finalOffset);
  const offH = Math.floor(absOff / 60);
  const offM = absOff % 60;

  const iso = `${pad4(year)}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00${sign}${pad2(offH)}:${pad2(offM)}`;
  return { epochMs, iso };
}

function parseDateStr(dateStr: string): { year: number; month: number; day: number; weekday: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, weekday: check.getUTCDay() };
}

function parseTimeStr(timeStr: string): { hour: number; minute: number; totalMinutes: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(timeStr);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

function addDays(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function parseJsonOrBase64<T>(raw: string): T {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as T;
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  return JSON.parse(decoded) as T;
}

export function createServiceAccountJwt(clientEmail: string, privateKey: string, tokenUri = GOOGLE_TOKEN_URI): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: clientEmail,
      scope: GOOGLE_CALENDAR_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const normalizedKey = privateKey.replace(/\\n/g, "\n");
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(normalizedKey));
  return `${signingInput}.${signature}`;
}

function hasGoogleCredentials(): boolean {
  const clientEmail = getEnv("GOOGLE_CLIENT_EMAIL")?.trim();
  const privateKey = getEnv("GOOGLE_PRIVATE_KEY")?.trim();
  const credsJsonRaw = getEnv("GOOGLE_CREDENTIALS_JSON")?.trim();
  const tokenJsonRaw = getEnv("GOOGLE_TOKEN_JSON")?.trim();
  return Boolean((clientEmail && privateKey) || credsJsonRaw || tokenJsonRaw);
}

async function getGoogleAccessToken(): Promise<string> {
  if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAtMs - 60_000) {
    return cachedAccessToken.token;
  }

  const clientEmail = getEnv("GOOGLE_CLIENT_EMAIL")?.trim();
  const privateKey = getEnv("GOOGLE_PRIVATE_KEY")?.trim();
  const credsJsonRaw = getEnv("GOOGLE_CREDENTIALS_JSON")?.trim();
  const tokenJsonRaw = getEnv("GOOGLE_TOKEN_JSON")?.trim();

  let tokenUri = GOOGLE_TOKEN_URI;
  let bodyParams: URLSearchParams;

  if (clientEmail && privateKey) {
    const assertion = createServiceAccountJwt(clientEmail, privateKey, tokenUri);
    bodyParams = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
  } else if (credsJsonRaw) {
    const info = parseJsonOrBase64<ServiceAccountJson>(credsJsonRaw);
    tokenUri = info.token_uri || GOOGLE_TOKEN_URI;
    const assertion = createServiceAccountJwt(info.client_email, info.private_key, tokenUri);
    bodyParams = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
  } else if (tokenJsonRaw) {
    const info = parseJsonOrBase64<OAuthTokenJson>(tokenJsonRaw);
    tokenUri = info.token_uri || GOOGLE_TOKEN_URI;
    bodyParams = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: info.client_id,
      client_secret: info.client_secret,
      refresh_token: info.refresh_token,
    });
  } else {
    throw new Error(
      "Credenziali Google Calendar non configurate. Imposta GOOGLE_CLIENT_EMAIL e GOOGLE_PRIVATE_KEY (oppure GOOGLE_CREDENTIALS_JSON) nelle variabili d'ambiente su Netlify.",
    );
  }

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: bodyParams.toString(),
  });

  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error_description?: string;
    error?: string;
  };

  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Errore OAuth Google (${res.status})`);
  }

  const expiresInSec = typeof data.expires_in === "number" ? data.expires_in : 3600;
  cachedAccessToken = {
    token: data.access_token,
    expiresAtMs: Date.now() + expiresInSec * 1000,
  };
  return data.access_token;
}

async function fetchBusyPeriods(
  year: number,
  month: number,
  day: number,
  calendarId: string,
  timeZone: string,
): Promise<Array<{ startMs: number; endMs: number }>> {
  const token = await getGoogleAccessToken();
  const next = addDays(year, month, day, 1);
  const startDay = zonedDateTimeToEpochAndIso(year, month, day, 0, 0, timeZone);
  const endDay = zonedDateTimeToEpochAndIso(next.year, next.month, next.day, 0, 0, timeZone);

  const res = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      timeMin: startDay.iso,
      timeMax: endDay.iso,
      timeZone,
      items: [{ id: calendarId }],
    }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    calendars?: Record<
      string,
      {
        busy?: Array<{ start: string; end: string }>;
        errors?: Array<{ domain?: string; reason?: string }>;
      }
    >;
    error?: { message?: string };
  };

  if (!res.ok) {
    throw new Error(data.error?.message || `Errore Google Calendar FreeBusy (${res.status})`);
  }

  const calEntry = data.calendars?.[calendarId];
  if (calEntry?.errors && calEntry.errors.length > 0) {
    const reasons = calEntry.errors.map((e) => e.reason || "unknown").join(", ");
    throw new Error(`Calendario non accessibile (${reasons}). Verifica CALENDAR_ID e condivisione.`);
  }

  const busy = calEntry?.busy || [];
  return busy.map((p) => ({
    startMs: Date.parse(p.start),
    endMs: Date.parse(p.end),
  }));
}

function computeAvailableSlots(
  year: number,
  month: number,
  day: number,
  weekday: number,
  durationMin: number,
  busyPeriods: Array<{ startMs: number; endMs: number }>,
  timeZone: string,
  nowMs: number,
): string[] {
  if (!GIORNI_APERTURA.has(weekday)) {
    return [];
  }

  const nowParts = getZonedParts(nowMs, timeZone);
  const todayStr = `${pad4(nowParts.year)}-${pad2(nowParts.month)}-${pad2(nowParts.day)}`;
  const reqStr = `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
  if (reqStr < todayStr) {
    return [];
  }

  const available: string[] = [];
  const durationMs = durationMin * 60_000;

  for (const [openMin, closeMin] of FASCE_ORARIE) {
    for (let currentMin = openMin; currentMin + durationMin <= closeMin; currentMin += SLOT_STEP_MINUTI) {
      const hour = Math.floor(currentMin / 60);
      const minute = currentMin % 60;
      const { epochMs: slotStartMs } = zonedDateTimeToEpochAndIso(year, month, day, hour, minute, timeZone);
      const slotEndMs = slotStartMs + durationMs;

      if (reqStr === todayStr && slotStartMs <= nowMs) {
        continue;
      }

      const overlaps = busyPeriods.some((b) => slotStartMs < b.endMs && slotEndMs > b.startMs);
      if (!overlaps) {
        available.push(`${pad2(hour)}:${pad2(minute)}`);
      }
    }
  }

  return available;
}

function jsonError(detail: string, status: number): Response {
  return Response.json({ detail }, { status });
}

async function handleGetSlots(url: URL): Promise<Response> {
  const dateStr = url.searchParams.get("date") || "";
  const serviceId = url.searchParams.get("service_id") || "";

  const servizio = SERVICES_MAP.get(serviceId);
  if (!servizio) {
    return jsonError(`Servizio '${serviceId}' non valido.`, 400);
  }

  const parsedDate = parseDateStr(dateStr);
  if (!parsedDate) {
    return jsonError("Formato data errato. Usa YYYY-MM-DD.", 400);
  }

  const timeZone = getTimeZone();
  const calendarId = (getEnv("CALENDAR_ID") || "primary").trim();

  if (!GIORNI_APERTURA.has(parsedDate.weekday)) {
    return Response.json({ date: dateStr, service_id: serviceId, available_slots: [] });
  }

  const nowMs = Date.now();
  const nowParts = getZonedParts(nowMs, timeZone);
  const todayStr = `${pad4(nowParts.year)}-${pad2(nowParts.month)}-${pad2(nowParts.day)}`;
  if (dateStr < todayStr) {
    return Response.json({ date: dateStr, service_id: serviceId, available_slots: [] });
  }

  try {
    const busyPeriods = hasGoogleCredentials()
      ? await fetchBusyPeriods(
          parsedDate.year,
          parsedDate.month,
          parsedDate.day,
          calendarId,
          timeZone,
        )
      : [];
    const availableSlots = computeAvailableSlots(
      parsedDate.year,
      parsedDate.month,
      parsedDate.day,
      parsedDate.weekday,
      servizio.duration,
      busyPeriods,
      timeZone,
      nowMs,
    );
    return Response.json({
      date: dateStr,
      service_id: serviceId,
      available_slots: availableSlots,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(`Errore nella lettura del calendario Google: ${message}`, 500);
  }
}

async function handleBook(req: Request): Promise<Response> {
  let body: BookingRequestBody;
  try {
    body = (await req.json()) as BookingRequestBody;
  } catch {
    return jsonError("Payload JSON non valido.", 400);
  }

  const serviceId = body.service_id || "";
  const servizio = SERVICES_MAP.get(serviceId);
  if (!servizio) {
    return jsonError(`Servizio '${serviceId}' non valido.`, 400);
  }

  const nomePulito = (body.name || "").trim();
  if (nomePulito.length < 2) {
    return jsonError("Inserisci nome e cognome validi.", 400);
  }

  const telefonoPulito = (body.phone || "").trim().replace(/[\s-]+/g, "");

  const dateStr = body.date || "";
  const parsedDate = parseDateStr(dateStr);
  if (!parsedDate) {
    return jsonError("Formato data errato. Usa YYYY-MM-DD.", 400);
  }

  const timeStr = body.time || "";
  const parsedTime = parseTimeStr(timeStr);
  if (!parsedTime) {
    return jsonError("Formato orario errato. Usa HH:MM.", 400);
  }

  if (!GIORNI_APERTURA.has(parsedDate.weekday)) {
    return jsonError("Il salone è chiuso in questo giorno.", 400);
  }

  const timeZone = getTimeZone();
  const nowMs = Date.now();
  const nowParts = getZonedParts(nowMs, timeZone);
  const todayStr = `${pad4(nowParts.year)}-${pad2(nowParts.month)}-${pad2(nowParts.day)}`;
  if (dateStr < todayStr) {
    return jsonError("Impossibile prenotare per una data passata.", 400);
  }

  const inizio = zonedDateTimeToEpochAndIso(
    parsedDate.year,
    parsedDate.month,
    parsedDate.day,
    parsedTime.hour,
    parsedTime.minute,
    timeZone,
  );

  if (inizio.epochMs <= nowMs) {
    return jsonError("L'orario selezionato è già trascorso.", 400);
  }

  const endTotalMin = parsedTime.totalMinutes + servizio.duration;
  const slotValido = FASCE_ORARIE.some(
    ([openMin, closeMin]) => openMin <= parsedTime.totalMinutes && endTotalMin <= closeMin,
  );
  if (!slotValido) {
    return jsonError("L'orario selezionato è fuori dall'orario di apertura.", 400);
  }

  const fineHour = Math.floor(endTotalMin / 60);
  const fineMinute = endTotalMin % 60;
  const fine = zonedDateTimeToEpochAndIso(
    parsedDate.year,
    parsedDate.month,
    parsedDate.day,
    fineHour,
    fineMinute,
    timeZone,
  );

  const descLines = [
    "✅ STATO: PRENOTAZIONE CONFERMATA",
    "📱 Notifica inviata al barbiere tramite WhatsApp",
    "",
    `👤 Cliente: ${nomePulito}`,
    `✂️ Servizio: ${servizio.name}`,
    `💶 Prezzo: €${servizio.price}`,
    `⏱️ Durata: ${servizio.duration} minuti`,
    telefonoPulito
      ? `📞 Telefono: ${telefonoPulito}`
      : "📱 Contatto: Ricevuto direttamente via WhatsApp",
  ];

  const eventoBody = {
    summary: `${servizio.name}: ${nomePulito}`,
    description: descLines.join("\n"),
    start: { dateTime: inizio.iso, timeZone },
    end: { dateTime: fine.iso, timeZone },
  };

  const calendarId = (getEnv("CALENDAR_ID") || "primary").trim();
  const whatsappNumber = (getEnv("WHATSAPP_NUMBER") || "393274033194").trim();

  let eventId = "";
  if (hasGoogleCredentials()) {
    try {
      const token = await getGoogleAccessToken();
      const res = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(eventoBody),
        },
      );

      const created = (await res.json().catch(() => ({}))) as {
        id?: string;
        error?: { message?: string };
      };

      if (!res.ok) {
        throw new Error(created.error?.message || `Errore inserimento evento (${res.status})`);
      }
      eventId = created.id || "";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonError(`Errore nella scrittura su Google Calendar: ${message}`, 500);
    }
  }

  const dataItaliana = `${pad2(parsedDate.day)}/${pad2(parsedDate.month)}/${pad4(parsedDate.year)}`;
  const messaggioWhatsapp =
    `Ciao Gabriele! Ho appena confermato la mia prenotazione:\n\n` +
    `✂️ Servizio: ${servizio.name}\n` +
    `📅 Data: ${dataItaliana}\n` +
    `🕐 Orario: ${timeStr}\n` +
    `👤 Nome: ${nomePulito}\n\n` +
    `Ci vediamo all'appuntamento, a presto!`;

  const whatsappLink = `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(messaggioWhatsapp)}`;

  return Response.json({
    success: true,
    message: "Prenotazione confermata con successo! Apertura di WhatsApp...",
    whatsapp_link: whatsappLink,
    event_id: eventId,
  });
}

export default async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, "");

  if (pathname === "/api/services" && req.method === "GET") {
    return Response.json(SERVICES);
  }

  if (pathname === "/api/slots" && req.method === "GET") {
    return handleGetSlots(url);
  }

  if (pathname === "/api/book" && req.method === "POST") {
    return handleBook(req);
  }

  return jsonError("Endpoint non trovato o metodo non consentito.", 404);
}

export const config = {
  path: ["/api/services", "/api/slots", "/api/book"],
};
