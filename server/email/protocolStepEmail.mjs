// Builds the bilingual, branded HTML for a research-protocol step: either "here is your next step"
// (with a button to the step's link) or, for a message step, just the researcher's message.
// Same visual template as regenerateLinksEmail.mjs / consent-andrejkatin's consentEmail.mjs.
//
// Deliberately generic: it never names the instrument behind a step (REI-40 / Big Five / NASA-TLX /
// a questionnaire's topic) — a participant who knows which test is coming could look it up and prepare
// or skew their answers. The only research-specific text is the optional message the researcher wrote
// for that step (escaped, since it is free text rendered into HTML).

const COPY = {
  sr: {
    subjectStep: 'Sledeći korak u istraživanju',
    subjectMessage: 'Poruka u vezi sa istraživanjem',
    preheaderStep: 'Vaš lični link za sledeći korak istraživanja.',
    headingStep: 'Sledeći korak',
    headingMessage: 'Poruka istraživača',
    introStep: 'Molimo Vas da završite sledeći korak istraživanja pomoću dugmeta ispod.',
    buttonText: 'Otvori',
    expiry:
      'Napomena: link važi 7 dana od trenutka slanja ovog mejla. Ako istekne pre nego što završite, javite se istraživaču kako bi Vam poslao novi.',
    footer: 'Za sva pitanja, kontaktirajte nas na',
    windowBoth: 'Napomena: zadatak se otvara {opens}, a dostupan je do {closes}. Link možete otvoriti i ranije, ali zadatak počinje da radi tek kada nastupi to vreme.',
    windowOpens: 'Napomena: zadatak se otvara {opens}. Link možete otvoriti i ranije, ali zadatak počinje da radi tek kada nastupi to vreme.',
    windowCloses: 'Napomena: zadatak je dostupan do {closes}.',
    introMany: 'Molimo Vas da završite korake istraživanja pomoću dugmadi ispod.',
    watchVideo: 'Pogledaj video',
    downloadPdf: 'Preuzmi PDF',
  },
  en: {
    subjectStep: 'Next step in the research',
    subjectMessage: 'A message about the research',
    preheaderStep: 'Your personal link to the next step of the research.',
    headingStep: 'Next step',
    headingMessage: 'A message from the researcher',
    introStep: 'Please complete the next step of the research using the button below.',
    buttonText: 'Open',
    expiry:
      'Note: the link is valid for 7 days from when this email was sent. If it expires before you finish, contact the researcher for a new one.',
    footer: 'For any questions, contact us at',
    windowBoth: 'Note: the task opens {opens} and is available until {closes}. You can open the link earlier, but the task only starts working once that time comes.',
    windowOpens: 'Note: the task opens {opens}. You can open the link earlier, but the task only starts working once that time comes.',
    windowCloses: 'Note: the task is available until {closes}.',
    introMany: 'Please complete the steps of the research using the buttons below.',
    watchVideo: 'Watch the video',
    downloadPdf: 'Download the PDF',
  },
};

/**
 * What the mail says for a step the participant can recognise by name. The consent, the task and the researcher's own questionnaires are
 * named plainly; every other step (REI-40, Big Five, NASA-TLX, an external link) stays on the generic wording above, because naming
 * a psychological test in advance would let the participant look it up.
 */
const KIND_COPY = {
  sr: {
    CONSENT: { subject: 'Informisani pristanak za učešće u istraživanju', preheader: 'Vaš lični link do informisanog pristanka.', heading: 'Informisani pristanak', intro: 'Molimo Vas da pročitate informacije o istraživanju i date svoj informisani pristanak pomoću dugmeta ispod.', button: 'Otvori informisani pristanak' },
    TASK: { subject: 'Link do Vašeg zadatka', preheader: 'Vaš lični link do zadatka.', heading: 'Vaš zadatak', intro: 'Zadatak možete započeti pomoću dugmeta ispod.', button: 'Otvori zadatak' },
    QUESTIONNAIRE: { subject: 'Upitnik u okviru istraživanja', preheader: 'Vaš lični link do upitnika.', heading: 'Upitnik', intro: 'Molimo Vas da popunite upitnik pomoću dugmeta ispod.', button: 'Otvori upitnik' },
    DEMOGRAPHIC: { subject: 'Demografski upitnik', preheader: 'Vaš lični link do demografskog upitnika.', heading: 'Demografski upitnik', intro: 'Molimo Vas da popunite demografski upitnik pomoću dugmeta ispod.', button: 'Otvori upitnik' },
    BOOKING: { subject: 'Zakazivanje termina', preheader: 'Vaš lični link za izbor termina.', heading: 'Izbor termina', intro: 'Molimo Vas da izaberete termin koji Vam odgovara pomoću dugmeta ispod. Potvrdu rezervacije dobićete mejlom.', button: 'Izaberi termin' },
    // The participant's own page of steps (opt-in per research): the one mail after consent, every later step is opened from that page.
    PORTAL: { subject: 'Hvala na saglasnosti: Vaši sledeći koraci', preheader: 'Vaša lična stranica sa koracima istraživanja.', heading: 'Hvala Vam!', intro: 'Hvala što ste pristali da učestvujete. O sledećim koracima se informišete klikom na dugme ispod: tamo ćete videti pregled svih koraka istraživanja i na kom ste mestu.', button: 'Pogledaj sledeće korake', note: 'Sačuvajte ovaj mejl: dugme iznad uvek otvara Vašu stranicu sa koracima, pa se kroz istraživanje možete vraćati na nju. Dalje poruke Vam, po pravilu, nećemo slati.' },
  },
  en: {
    CONSENT: { subject: 'Informed consent to take part in the research', preheader: 'Your personal link to the informed consent.', heading: 'Informed consent', intro: 'Please read the information about the research and give your informed consent using the button below.', button: 'Open the informed consent' },
    TASK: { subject: 'The link to your task', preheader: 'Your personal link to the task.', heading: 'Your task', intro: 'You can start the task using the button below.', button: 'Open the task' },
    QUESTIONNAIRE: { subject: 'A questionnaire for the research', preheader: 'Your personal link to the questionnaire.', heading: 'Questionnaire', intro: 'Please fill in the questionnaire using the button below.', button: 'Open the questionnaire' },
    DEMOGRAPHIC: { subject: 'Demographic questionnaire', preheader: 'Your personal link to the demographic questionnaire.', heading: 'Demographic questionnaire', intro: 'Please fill in the demographic questionnaire using the button below.', button: 'Open the questionnaire' },
    BOOKING: { subject: 'Book your time slot', preheader: 'Your personal link to choose a time slot.', heading: 'Choose a time slot', intro: 'Please choose a time slot that suits you using the button below. You will receive a confirmation by email.', button: 'Choose a time slot' },
    PORTAL: { subject: 'Thank you for your consent: your next steps', preheader: 'Your personal page with the steps of the research.', heading: 'Thank you!', intro: 'Thank you for agreeing to take part. You will find out about the next steps by clicking the button below: there you will see all the steps of the research and where you are.', button: 'See the next steps', note: 'Keep this email: the button above always opens your page of steps, so you can come back to it throughout the research. As a rule, we will not send you further messages.' },
  },
};

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const DEFAULT_SENDER_NAME = 'BeyondAI Research Group';

/** A moment as people read it here: day, month, year and time in Belgrade. */
function formatMoment(date, lang) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'sr-Latn-RS', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Belgrade' }).format(date);
}

/** The note under the button: the availability window when there is one, else the usual 7-day validity. */
function noteFor(t, lang, window) {
  const opens = window?.opensAt ? formatMoment(window.opensAt, lang) : null;
  const closes = window?.closesAt ? formatMoment(window.closesAt, lang) : null;
  if (opens && closes) return t.windowBoth.replace('{opens}', opens).replace('{closes}', closes);
  if (opens) return t.windowOpens.replace('{opens}', opens);
  if (closes) return t.windowCloses.replace('{closes}', closes);
  return t.expiry;
}

/**
 * @param {'sr'|'en'} lang
 * @param {{ url?: string|null, message?: string|null, senderName?: string|null, window?: {opensAt: Date|null, closesAt: Date|null}|null }} args
 *   `url` present = a "next step" email with a button; absent = a plain message email.
 * @returns {{ subject: string, html: string }}
 */
export function buildProtocolStepEmail(lang, { url, message, senderName, hideContact = false, window = null, kind = null, links = null, extraLinks = null, sections = null }) {
  const base = COPY[lang] ?? COPY.sr;
  // Several steps in one mail: `links` = [{label, url}] primary buttons (one per step), `extraLinks` = secondary buttons (video, PDF).
  const hasSections = Array.isArray(sections) && sections.length > 0;
  const buttons = hasSections ? sections.flatMap((x) => x.buttons) : Array.isArray(links) && links.length ? links : url ? [{ label: null, url }] : [];
  const named = url && !links && !hasSections ? (KIND_COPY[lang] ?? KIND_COPY.sr)[kind] : null;
  // The named wording replaces the generic one for this step only (subject, preheader, heading, intro and the button).
  const t = named
    ? { ...base, subjectStep: named.subject, preheaderStep: named.preheader, headingStep: named.heading, introStep: named.intro, buttonText: named.button }
    : base;
  const kindNote = named?.note ?? null;
  const brand = escapeHtml(senderName?.trim() || DEFAULT_SENDER_NAME);
  const hasButton = buttons.length > 0;
  const messageHtml = message && message.trim()
    ? `<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#374151;white-space:pre-line;">${escapeHtml(message.trim())}</p>`
    : '';
  const intro = hasButton && !hasSections ? `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#374151;">${buttons.length > 1 ? t.introMany : t.introStep}</p>` : '';
  const primary = buttons.map((b) => `
                  <a href="${escapeHtml(b.url)}" style="display:block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 24px;border-radius:8px;margin:0 0 10px;text-align:center;">${b.label ? escapeHtml(b.label) : t.buttonText}</a>`).join('');
  const secondary = (extraLinks ?? []).map((b) => `
                  <a href="${escapeHtml(b.url)}" style="display:block;background:#ffffff;color:#16a34a;text-decoration:none;font-weight:600;font-size:14px;padding:10px 24px;border-radius:8px;margin:0 0 10px;text-align:center;border:1px solid #16a34a;">${escapeHtml(b.label === 'video' ? t.watchVideo : b.label === 'pdf' ? t.downloadPdf : b.label)}</a>`).join('');
  const sectionHtml = hasSections ? sections.map((sec, i) => `
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:18px;">
              <tr>
                <td style="padding:16px 16px 6px;background:#eaf2ec;border-radius:8px;">
                  ${sec.text ? `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#374151;white-space:pre-line;">${escapeHtml(sec.text)}</p>` : ''}${sec.buttons.map((b) => `
                  <a href="${escapeHtml(b.url)}" style="display:block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 24px;border-radius:8px;margin:0 0 10px;text-align:center;">${escapeHtml(b.label ?? t.buttonText)}</a>`).join('')}
                </td>
              </tr>
            </table>`).join('') + `
            <p style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#6b7280;">${escapeHtml(noteFor(t, lang, window))}</p>` : '';
  const button = hasSections ? sectionHtml : hasButton
    ? `
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px;">
              <tr>
                <td style="padding:16px 16px 6px;background:#eaf2ec;border-radius:8px;">${primary}${secondary}
                </td>
              </tr>
            </table>
            <p style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#6b7280;">${escapeHtml(kindNote ?? noteFor(t, lang, window))}</p>`
    : '';
  const html = `
<!doctype html>
<html lang="${lang}">
<body style="margin:0;padding:0;background:#f2f7f4;font-family:'Segoe UI',Arial,sans-serif;">
  <span style="display:none;font-size:1px;color:#f2f7f4;">${hasButton ? t.preheaderStep : ''}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f7f4;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="100%" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #c0dbc9;">
        <tr>
          <td style="background:#1a3a28;padding:24px 32px;">
            <span style="color:#ffffff;font-size:18px;font-weight:700;letter-spacing:0.02em;">${brand}</span>
          </td>
        </tr>
        <tr>
          <td style="padding:32px;">
            <h1 style="margin:0 0 16px;font-size:22px;color:#1a2e1a;">${hasButton ? t.headingStep : t.headingMessage}</h1>
            ${messageHtml}
            ${intro}
            ${button}
          </td>
        </tr>
${hideContact ? '' : `<tr>
          <td style="padding:20px 32px;background:#f9fafb;border-top:1px solid #e5e7eb;">
            <p style="margin:0;font-size:12px;color:#6b7280;">${t.footer} <a href="mailto:beyondai.researchgroup@gmail.com" style="color:#16a34a;">beyondai.researchgroup@gmail.com</a></p>
          </td>
        </tr>`}
      </table>
    </td></tr>
  </table>
</body>
</html>`.trim();

  return { subject: hasButton ? t.subjectStep : t.subjectMessage, html };
}
