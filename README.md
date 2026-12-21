# ✂️ Baboscia Barber Shop — Web App Prenotazioni

Web App mobile-first per la prenotazione autonoma di appuntamenti dal barbiere con:
- **Sincronizzazione bidirezionale in tempo reale con Google Calendar** (evita sovrapposizioni anche con impegni personali).
- **Conferma anti-spam tramite WhatsApp** con deep link `wa.me` precompilato.
- **Zero costi di database o hosting** (backend leggero FastAPI pronto per Render, Vercel, Railway, ecc.).

---

## 📁 Struttura del Progetto

```
sito_prenotazioni_baboscia/
├── main.py                 # Backend FastAPI (API + serve frontend)
├── templates/
│   └── index.html          # Frontend responsive Dark & Gold (Tailwind + Vanilla JS)
├── credentials.json        # Chiave Service Account scaricata da Google Cloud
├── requirements.txt        # Dipendenze Python
├── .env.example            # Template variabili d'ambiente
├── .gitignore              # Esclusioni git (chiavi, venv, cache)
└── README.md
```

---

## ⚡ Setup Rapido

### 1. Condividi il Google Calendar con il Service Account (Passo Fondamentale!)

Dato che hai già scaricato `credentials.json`, la tua email di Service Account è:
```text
baboscia-booking-bot@sound-velocity-512316-g2.iam.gserviceaccount.com
```

1. Apri [Google Calendar](https://calendar.google.com/) con l'account Google del barbiere.
2. Nella colonna a sinistra, passa sopra il calendario da usare e clicca sui **tre puntini ⋮** → **Impostazioni e condivisione**.
3. Scorri fino alla sezione **"Condividi con persone o gruppi specifici"** e clicca **"Aggiungi persone e gruppi"**.
4. Incolla l'indirizzo del Service Account:
   `baboscia-booking-bot@sound-velocity-512316-g2.iam.gserviceaccount.com`
5. Nei permessi, seleziona: **"Apportare modifiche agli eventi"** (Make changes to events).
6. Clicca su **Invia**.
7. Nella stessa pagina di impostazioni, scorri più in basso fino alla sezione **"Integra calendario"** e copia l'**ID calendario** (se è il calendario principale coincide con la tua email Gmail, altrimenti finisce per `@group.calendar.google.com`).

---

### 2. Configura le Variabili d'Ambiente

Crea un file `.env` copiandolo da `.env.example`:

```bash
cp .env.example .env
```

Modifica `.env`:
```env
CALENDAR_ID=tuo_indirizzo_gmail@gmail.com
WHATSAPP_NUMBER=393274033194
TZ=Europe/Rome
```

*(Se `CALENDAR_ID` non viene specificato o è impostato su `primary`, l'app utilizzerà il calendario primario).*

---

### 3. Avvio in Locale

```bash
# 1. Crea l'ambiente virtuale
python3 -m venv venv
source venv/bin/activate

# 2. Installa le dipendenze
pip install -r requirements.txt

# 3. Avvia il server
uvicorn main:app --reload --port 8000
```

Apri il browser su: **http://localhost:8000**

---

## 🚀 Deploy Gratuito su Render.com

1. Inizializza Git e carica il progetto su una repository GitHub (privata):
   ```bash
   git init
   git add .
   git commit -m "Primo commit Baboscia Barber Shop"
   git remote add origin https://github.com/TUO_USERNAME/TUO_REPO.git
   git push -u origin main
   ```
   *(Nota: `credentials.json` e `.env` sono esclusi automaticamente da `.gitignore` per sicurezza).*

2. Vai su [Render.com](https://render.com) → **New +** → **Web Service**.
3. Collega la tua repo GitHub.
4. Impostazioni:
   - **Runtime**: `Python 3`
   - **Build Command**: `pip install -r requirements.txt`
   - **Start Command**: `uvicorn main:app --host 0.0.0.0 --port $PORT`
5. Nella sezione **Environment Variables**, aggiungi:
   - `CALENDAR_ID`: la tua email Google o l'ID calendario
   - `WHATSAPP_NUMBER`: `393274033194`
   - `TZ`: `Europe/Rome`
   - `GOOGLE_CREDENTIALS_JSON`: apri il file `credentials.json`, copia l'intero contenuto e incollalo qui come valore
6. Clicca su **Create Web Service**.

---

## 🛠️ Personalizzazione Orari e Servizi

Nel file [main.py](file:///Users/mattiaiafrati/Documents/progetti/sito_prenotazioni_baboscia/main.py):
- **Giorni lavorativi**: `GIORNI_APERTURA` (default: Martedì – Sabato, Domenica e Lunedì chiusi).
- **Fasce orarie**: `FASCE_ORARIE` (default: 09:00–13:00 e 15:00–19:30).
- **Step orari**: `SLOT_STEP_MINUTI` (default: ogni 15 minuti).
- **Servizi**: `SERVICES` (Taglio, Barba, Taglio + Barba con rispettive durate e prezzi).
