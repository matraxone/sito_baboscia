"""
Backend FastAPI per l'app di prenotazione S.G. Parrucchieri Verrelli Sandra (Baboscia).

FLUSSO CON CONFERMA WHATSAPP OBBLIGATORIA:
- Il cliente sceglie servizio, data e orario sul sito
- Lo slot viene registrato su Google Calendar (colore giallo, in attesa di conferma)
- Il cliente deve OBBLIGATORIAMENTE inviare il messaggio WhatsApp precompilato al salone per confermare definitivamente l'appuntamento
"""

import json
import os
import re
import urllib.parse
from datetime import datetime, date, time, timedelta
from pathlib import Path
from typing import List, Optional
from zoneinfo import ZoneInfo

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from google.oauth2 import service_account
from google.oauth2.credentials import Credentials as UserCredentials
from google.auth.transport.requests import Request as GoogleAuthRequest
from googleapiclient.discovery import build

# Carica le variabili d'ambiente dal file .env (se presente)
load_dotenv()

# ---------------------------------------------------------------------------
# Configurazione tramite variabili d'ambiente
# ---------------------------------------------------------------------------

CALENDAR_ID: str = os.getenv("CALENDAR_ID", "primary")
WHATSAPP_NUMBER: str = os.getenv("WHATSAPP_NUMBER", "393274033194")
TZ_NAME: str = os.getenv("TZ", "Europe/Rome")
TZ = ZoneInfo(TZ_NAME)

# ---------------------------------------------------------------------------
# Orari di apertura del salone
# ---------------------------------------------------------------------------
# Giorni di apertura: Martedì (1) → Sabato (5)   [0=Lun, 6=Dom]
GIORNI_APERTURA: set[int] = {1, 2, 3, 4, 5}

# Fasce orarie: 09:00 - 13:00 e 15:00 - 19:30
FASCE_ORARIE: list[tuple[time, time]] = [
    (time(9, 0), time(13, 0)),
    (time(15, 0), time(19, 30)),
]

SLOT_STEP_MINUTI: int = 15

# ---------------------------------------------------------------------------
# Servizi offerti
# ---------------------------------------------------------------------------
SERVICES: list[dict] = [
    {"id": "taglio", "name": "Taglio", "duration": 30, "price": 18},
    {"id": "barba", "name": "Barba / Trattamento", "duration": 20, "price": 12},
    {"id": "taglio_barba", "name": "Taglio + Barba", "duration": 50, "price": 25},
]

SERVICES_MAP: dict[str, dict] = {s["id"]: s for s in SERVICES}

# ---------------------------------------------------------------------------
# Modelli Pydantic
# ---------------------------------------------------------------------------

class ServiceOut(BaseModel):
    id: str
    name: str
    duration: int
    price: int


class SlotOut(BaseModel):
    date: str
    service_id: str
    available_slots: List[str]


class BookingRequest(BaseModel):
    service_id: str = Field(description="ID del servizio")
    date: str = Field(description="Data YYYY-MM-DD")
    time: str = Field(description="Orario HH:MM")
    name: str = Field(description="Nome e cognome del cliente")
    phone: Optional[str] = Field(default="", description="Numero di cellulare (opzionale, rilevato da WhatsApp)")


class BookingResponse(BaseModel):
    success: bool
    message: str
    whatsapp_link: str
    event_id: str


# ---------------------------------------------------------------------------
# Inizializzazione Client Google Calendar
# ---------------------------------------------------------------------------

def _get_calendar_service():
    scopes = ["https://www.googleapis.com/auth/calendar"]

    credentials_json = os.getenv("GOOGLE_CREDENTIALS_JSON")
    credentials_path = Path(__file__).parent / "credentials.json"

    if credentials_json:
        info = json.loads(credentials_json)
        credentials = service_account.Credentials.from_service_account_info(info, scopes=scopes)
        return build("calendar", "v3", credentials=credentials)
    elif credentials_path.exists():
        credentials = service_account.Credentials.from_service_account_file(
            str(credentials_path), scopes=scopes
        )
        return build("calendar", "v3", credentials=credentials)

    token_json_env = os.getenv("GOOGLE_TOKEN_JSON")
    token_file_path = Path(__file__).parent / "token.json"

    if token_json_env or token_file_path.exists():
        if token_json_env:
            token_info = json.loads(token_json_env)
            credentials = UserCredentials.from_authorized_user_info(token_info, scopes=scopes)
        else:
            credentials = UserCredentials.from_authorized_user_file(str(token_file_path), scopes=scopes)

        if credentials and credentials.expired and credentials.refresh_token:
            credentials.refresh(GoogleAuthRequest())
            if token_file_path.exists() and not token_json_env:
                with open(token_file_path, "w") as f:
                    f.write(credentials.to_json())

        return build("calendar", "v3", credentials=credentials)

    raise RuntimeError(
        "Credenziali Google Calendar non trovate! Inserisci credentials.json nella cartella."
    )


_calendar_service = None

def get_calendar_service():
    global _calendar_service
    if _calendar_service is None:
        _calendar_service = _get_calendar_service()
    return _calendar_service


# ---------------------------------------------------------------------------
# Calcolo degli slot disponibili
# ---------------------------------------------------------------------------

def _genera_slot_possibili(data: date, durata_minuti: int) -> list[datetime]:
    slots: list[datetime] = []
    durata = timedelta(minutes=durata_minuti)
    step = timedelta(minutes=SLOT_STEP_MINUTI)

    for apertura, chiusura in FASCE_ORARIE:
        inizio = datetime.combine(data, apertura, tzinfo=TZ)
        fine = datetime.combine(data, chiusura, tzinfo=TZ)

        corrente = inizio
        while corrente + durata <= fine:
            slots.append(corrente)
            corrente += step

    return slots


def _ottieni_periodi_occupati(data: date) -> list[tuple[datetime, datetime]]:
    service = get_calendar_service()

    inizio_giornata = datetime.combine(data, time(0, 0), tzinfo=TZ)
    fine_giornata = datetime.combine(data + timedelta(days=1), time(0, 0), tzinfo=TZ)

    body = {
        "timeMin": inizio_giornata.isoformat(),
        "timeMax": fine_giornata.isoformat(),
        "timeZone": TZ_NAME,
        "items": [{"id": CALENDAR_ID}],
    }

    result = service.freebusy().query(body=body).execute()

    periodi: list[tuple[datetime, datetime]] = []
    busy_list = result.get("calendars", {}).get(CALENDAR_ID, {}).get("busy", [])

    for periodo in busy_list:
        inizio = datetime.fromisoformat(periodo["start"]).astimezone(TZ)
        fine = datetime.fromisoformat(periodo["end"]).astimezone(TZ)
        periodi.append((inizio, fine))

    return periodi


def _slot_disponibili(data: date, service_id: str) -> list[str]:
    if data.weekday() not in GIORNI_APERTURA:
        return []

    adesso = datetime.now(TZ)
    if data < adesso.date():
        return []

    servizio = SERVICES_MAP.get(service_id)
    if not servizio:
        return []

    durata = servizio["duration"]
    tutti_gli_slot = _genera_slot_possibili(data, durata)
    periodi_occupati = _ottieni_periodi_occupati(data)

    disponibili: list[str] = []
    for slot_inizio in tutti_gli_slot:
        slot_fine = slot_inizio + timedelta(minutes=durata)

        if data == adesso.date() and slot_inizio <= adesso:
            continue

        sovrapposto = any(
            slot_inizio < fine_occ and slot_fine > inizio_occ
            for inizio_occ, fine_occ in periodi_occupati
        )

        if not sovrapposto:
            disponibili.append(slot_inizio.strftime("%H:%M"))

    return disponibili


# ---------------------------------------------------------------------------
# Applicazione FastAPI
# ---------------------------------------------------------------------------

app = FastAPI(
    title="S&G Parrucchieri – Booking API",
    description="Sistema di prenotazione online automatico per S&G Parrucchieri con sincronizzazione Google Calendar.",
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

STATIC_DIR = Path(__file__).parent
ASSETS_DIR = STATIC_DIR / "assets"
if not ASSETS_DIR.exists():
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/assets", StaticFiles(directory=str(ASSETS_DIR)), name="assets")


@app.get("/", summary="Homepage Prenotazioni")
async def homepage():
    index_path = STATIC_DIR / "templates" / "index.html"
    if not index_path.exists():
        raise HTTPException(status_code=404, detail="File index.html non trovato.")
    return FileResponse(str(index_path))


@app.get("/favicon.ico", include_in_schema=False)
async def favicon():
    svg_icon = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
        <text y=".9em" font-size="90">✂️</text>
    </svg>"""
    return HTMLResponse(content=svg_icon, media_type="image/svg+xml")


@app.get("/api/services", response_model=List[ServiceOut], summary="Lista Servizi")
async def get_services():
    return [ServiceOut(**s) for s in SERVICES]


@app.get("/api/slots", response_model=SlotOut, summary="Slot Liberi")
async def get_slots(
    date: str = Query(..., description="Data nel formato YYYY-MM-DD", examples=["2026-10-25"]),
    service_id: str = Query(..., description="ID del servizio", examples=["taglio"]),
):
    if service_id not in SERVICES_MAP:
        raise HTTPException(status_code=400, detail=f"Servizio '{service_id}' non valido.")

    try:
        data_richiesta = datetime.strptime(date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400, detail="Formato data errato. Usa YYYY-MM-DD.")

    try:
        slots = _slot_disponibili(data_richiesta, service_id)
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Errore nella lettura del calendario Google: {str(e)}",
        )

    return SlotOut(date=date, service_id=service_id, available_slots=slots)


@app.post("/api/book", response_model=BookingResponse, summary="Crea Prenotazione Automatica")
async def book_appointment(req: BookingRequest):
    """
    Inserisce l'appuntamento su Google Calendar SUBITO come CONFERMATO al 100%.
    Il barbiere non deve fare assolutamente nulla.
    """
    servizio = SERVICES_MAP.get(req.service_id)
    if not servizio:
        raise HTTPException(status_code=400, detail=f"Servizio '{req.service_id}' non valido.")

    nome_pulito = req.name.strip()
    if len(nome_pulito) < 2:
        raise HTTPException(status_code=400, detail="Inserisci nome e cognome validi.")

    telefono_pulito = (req.phone or "").strip().replace(" ", "").replace("-", "")

    try:
        data_prenotazione = datetime.strptime(req.date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400, detail="Formato data errato. Usa YYYY-MM-DD.")

    try:
        orario_prenotazione = datetime.strptime(req.time, "%H:%M").time()
    except ValueError:
        raise HTTPException(status_code=400, detail="Formato orario errato. Usa HH:MM.")

    if data_prenotazione.weekday() not in GIORNI_APERTURA:
        raise HTTPException(status_code=400, detail="Il salone è chiuso in questo giorno.")

    adesso = datetime.now(TZ)
    if data_prenotazione < adesso.date():
        raise HTTPException(status_code=400, detail="Impossibile prenotare per una data passata.")

    inizio = datetime.combine(data_prenotazione, orario_prenotazione, tzinfo=TZ)
    fine = inizio + timedelta(minutes=servizio["duration"])

    if inizio <= adesso:
        raise HTTPException(status_code=400, detail="L'orario selezionato è già trascorso.")

    slot_valido = any(
        datetime.combine(data_prenotazione, ap, tzinfo=TZ) <= inizio
        and fine <= datetime.combine(data_prenotazione, ch, tzinfo=TZ)
        for ap, ch in FASCE_ORARIE
    )
    if not slot_valido:
        raise HTTPException(status_code=400, detail="L'orario selezionato è fuori dall'orario di apertura.")

    nome_servizio = servizio["name"]

    # Evento inserito direttamente come CONFERMATO su Google Calendar
    # Il cliente viene reindirizzato su WhatsApp per notificare Sandra
    desc_lines = [
        "✅ STATO: PRENOTAZIONE CONFERMATA",
        "📱 Notifica inviata al barbiere tramite WhatsApp",
        "",
        f"👤 Cliente: {nome_pulito}",
        f"✂️ Servizio: {nome_servizio}",
        f"💶 Prezzo: €{servizio['price']}",
        f"⏱️ Durata: {servizio['duration']} minuti",
    ]
    if telefono_pulito:
        desc_lines.append(f"📞 Telefono: {telefono_pulito}")
    else:
        desc_lines.append("📱 Contatto: Ricevuto direttamente via WhatsApp")

    evento_body = {
        "summary": f"{nome_servizio}: {nome_pulito}",
        "description": "\n".join(desc_lines),
        "start": {"dateTime": inizio.isoformat(), "timeZone": TZ_NAME},
        "end": {"dateTime": fine.isoformat(), "timeZone": TZ_NAME},
    }

    try:
        service = get_calendar_service()
        evento_creato = service.events().insert(calendarId=CALENDAR_ID, body=evento_body).execute()
        event_id = evento_creato.get("id", "")
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Errore nella scrittura su Google Calendar: {str(e)}",
        )

    # Messaggio WhatsApp inviato dal cliente a Gabriele con il riepilogo della prenotazione confermata
    messaggio_whatsapp = (
        f"Ciao Gabriele! Ho appena confermato la mia prenotazione:\n\n"
        f"✂️ Servizio: {nome_servizio}\n"
        f"📅 Data: {data_prenotazione.strftime('%d/%m/%Y')}\n"
        f"🕐 Orario: {req.time}\n"
        f"👤 Nome: {nome_pulito}\n\n"
        f"Ci vediamo all'appuntamento, a presto!"
    )
    messaggio_codificato = urllib.parse.quote(messaggio_whatsapp)
    whatsapp_link = f"https://wa.me/{WHATSAPP_NUMBER}?text={messaggio_codificato}"

    return BookingResponse(
        success=True,
        message="Prenotazione confermata con successo! Apertura di WhatsApp...",
        whatsapp_link=whatsapp_link,
        event_id=event_id,
    )


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
