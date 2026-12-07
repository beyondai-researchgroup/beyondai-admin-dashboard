# EEG uživo: kolege prate signal sa drugog laptopa

Stranica **EEG uživo** u admin portalu prikazuje kvalitet signala po elektrodi i snagu signala u realnom vremenu. Radi samo
kad se portal pokrene na laptopu na kome radi recorder (`EmotivEEG_DataCollecting`), a kolege ga otvaraju iz browsera preko
adrese tog laptopa u istoj lokalnoj mreži. Na internet verziji portala (Vercel) stranica ne postoji i to poručuje.

```
Emotiv slušalice -> Emotiv Launcher/Cortex -> recorder (isti laptop) --ws--> admin API :4312 --ws--> browser kolege
                                                                    (preko :4302 i dev proxy-ja)
```

Recorder i dalje piše CSV i prima komande na portu 5900 potpuno isto kao pre. Prosleđivanje uživo je dodatak: ako admin portal
nije pokrenut, recorder to samo jednom upiše u konzolu i nastavlja da snima.

## 1. Jednokratno podešavanje (laptop sa recorderom)

1. **Zajednička tajna.** U `admin-dashboard-andrejkatin/.env.local` postoji `EEG_LIVE_SECRET=...`. Istu vrednost postavite kao
   promenljivu okruženja pre pokretanja recordera:
   ```
   set EEG_LIVE_SECRET=<ista vrednost>
   dotnet run --project EmotivEEG_DataCollecting
   ```
   Bez `EEG_LIVE_SECRET` prosleđivanje uživo je isključeno. Recorder se na admin API povezuje na `ws://localhost:4312`
   (druga adresa se može zadati sa `EEG_LIVE_URL`), a API prihvata samo vezu sa istog laptopa uz tu tajnu.
2. **Stalna IP adresa.** U `ipconfig` pogledajte IPv4 adresu laptopa (npr. `192.168.1.20`). Ako se menja posle restarta rutera,
   rezervišite je u ruteru (DHCP rezervacija). Kolege otvaraju portal preko te adrese, a pregledač pamti prijavu po adresi,
   pa nova adresa traži novo prijavljivanje.
3. **Windows Firewall** (jednom, u PowerShell-u kao administrator): dozvolite dolazni port 4302 samo na privatnoj mreži.
   ```
   New-NetFirewallRule -DisplayName "Admin portal 4302" -Direction Inbound -Protocol TCP -LocalPort 4302 -Action Allow -Profile Private
   ```
   Mreža mora biti označena kao **Private** (Podešavanja, Mreža i internet, Svojstva). Port 4312 ne treba otvarati, jer kolege
   pristupaju samo portu 4302, a on prosleđuje `/api` (uključujući websocket) na 4312 na ovom laptopu.

## 2. Svaki put kad se koristi

Na laptopu sa recorderom, u `admin-dashboard-andrejkatin`:

```
npm run serve:api        # admin API, port 4312
npm run start:lan        # frontend sluša na svim interfejsima, port 4302 (obična "npm start" sluša samo na localhost)
```

Zatim pokrenite recorder (sa `EEG_LIVE_SECRET`). Kolega na svom laptopu otvara `http://<IP laptopa>:4302`, prijavljuje se svojim
nalogom i bira **EEG uživo** u meniju (Sprovođenje).

Ko vidi stranicu: svaki prijavljeni istraživač koji pripada bar jednom istraživanju sa uključenim EEG-om i uređajem
Emotiv Insight 5 (Konfiguracija, EEG), i superadmin. Uloga samo za čitanje je dovoljna. Meni se pojavljuje samo za takvo istraživanje.

## Šta se vidi

- Traka stanja: veza sa portalom, da li recorder radi, da li podaci stižu (i koliko je staro poslednje merenje), da li se snima
  (i koji učesnik), faza, oznaka slušalica, oznaka „Simulacija“.
- Kvalitet signala: raspored 5 elektroda na glavi (AF3, AF4, T7, T8, Pz), svaka obojena i opisana rečju (dobar, srednji, loš, nema
  kontakta), ukupan kvalitet u procentima i baterija. Prikaz radi i pre početka snimanja, da se kontakt proveri dok se slušalice nameštaju.
- Grafikon snage po elektrodi (jedna linija za svaku), izbor opsega (ukupno, theta, alfa, beta niža, beta viša, gama) i prozora
  (30 s, 1 min, 2 min). Prekid podataka prekida liniju.
- Engagement, cognitive load i frontalna asimetrija (prosek poslednje 2 sekunde), po istim formulama kao u Participant Detail.

Podaci se ne čuvaju u bazi. Server pamti samo poslednjih ~2 minuta da bi novi gledalac odmah video istoriju.

## Ograničenja i zamke

- Isti Wi-Fi, bez „client isolation“. Gostinjske mreže i hotspotovi to često uključuju i blokiraju komunikaciju laptop-laptop.
- Veza je običan `http`/`ws` unutar lokalne mreže, pa i prijavni token putuje nešifrovano; koristite poverljivu mrežu.
- Google Calendar i Google Forms povezivanje, kao i linkovi za učesnike koje portal prikazuje, rade samo preko `localhost` na laptopu domaćina
  (adrese su u `.env.local`: `ADMIN_DASHBOARD_APP_URL`, `*_APP_URL`, `GOOGLE_*_REDIRECT_URI`). To ne utiče na stranicu EEG uživo.
- Redosled i značenje polja iz `dev` poruke (kontakt po elektrodi i ukupan procenat) pročitani su iz izvornog koda recordera, ne sa
  prave slušalice. Pri prvom pokretanju sa pravim slušalicama admin API u konzolu ispiše `[eeg-live] first dev message: [...]`;
  ako se kvalitet elektroda ne poklapa sa očekivanim, taj red pokazuje šta Cortex zaista šalje.
- Testiranje bez slušalica: pokrenite recorder sa `EEG_SIMULATE=1` (sintetički signal, bez Cortex-a).
