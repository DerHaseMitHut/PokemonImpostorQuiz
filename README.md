# Pokémon Team Quiz (Multiplayer)

Multiplayer-Quiz-Website mit **persistentem Hub/Lobby** (alle bleiben verbunden, kein Re-Join zwischen Runden) und 4 Kategorien:

1) **Aufzählen** – Grid (z.B. 5x5), Enter fügt Antwort ein, Löschen per Klick, Host kann locken und grün/rot markieren. Optionales **Duplikat-!**.
2) **Trifft zu / Trifft nicht zu** – Team ordnet 10 Pokémon-Bilder einer These zu (Drag&Drop oder Klick). **Reservierung/Lock** pro Pokémon während Drag/Select. Event-Feed.
3) **Fehler finden** – Team setzt **einen** gemeinsamen Marker auf einem Fehlerbild (letzter Klick zählt). Lock/Reveal, Lösungskreis-Overlap entscheidet Win/Loss.
4) **Sortieren** – Team platziert Pokémon in Slots nach Achse (z.B. klein→groß). Lock/Reveal, Slotvergleich färbt grün/rot.

Optional: **Bild-Upload vom Rechner (Option A)** für Editor-Felder (z.B. Fehler finden) via `POST /api/upload` → Supabase Storage.

---

## Lokal starten

### Server

```bash
cd server
npm install
npm run dev
```

Server läuft standardmäßig auf `http://localhost:3001`.

### Client

In einem zweiten Terminal:

```bash
cd client
npm install
npm run dev
```

Client läuft standardmäßig auf `http://localhost:5173`.

---

## Deployment (kurz)

- Server: Node 18+ (oder 20+) auf einem Host, Port 3001 offen.
- Client: Build via `npm run build` und als statische Seite hosten (oder via Vercel/Netlify).
- In `client/src/config.js` die Server-URL anpassen.

---

## Optional: Bild-Upload (Supabase Storage)

Im Runden-Editor (z.B. **Fehler finden**) kannst du Bilder direkt vom Rechner hochladen.
Dafür muss der Server Supabase Storage kennen (Service Role Key liegt **nur** auf dem Server).

Server-Umgebungsvariablen:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_BUCKET` (optional, default: `quiz-images`)

---

## Runden speichern

Runden werden serverseitig in `server/data/rounds.json` gespeichert. Im Host-Panel kannst du:
- neue Runden anlegen
- vorhandene Runden bearbeiten
- löschen

