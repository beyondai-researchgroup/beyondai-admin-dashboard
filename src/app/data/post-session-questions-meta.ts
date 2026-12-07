/**
 * Post-session questionnaire (2026-10-01) — fixed (not admin-configurable) Q&A text, duplicated
 * here from Nasa-TLX-FullImplementation-AndrejKatin's own POST_SESSION.* i18n keys (same
 * "duplicated per app" convention as rei40-items-meta.ts/bigfive-items-meta.ts). Used only to
 * render PostSessionAnswersModalComponent's read-only Q&A view — nothing here is ever sent back
 * to any app, so staying in sync with the participant-facing wording exactly is a nice-to-have,
 * not a correctness requirement.
 *
 * Q4's wording depends on the session type (Sessions.Id: 1=Intro, 2=AI, 3=Report, 4=Hybrid).
 */

export interface PostSessionQuestionMeta {
  key: 'q1' | 'q2' | 'q3' | 'q4' | 'q5' | 'q6' | 'q4_docs' | 'q4_ai' | 'q4_prior' | 'q4_main';
  textSr: string;
  textEn: string;
  /** Likert anchors — omitted for the free-text Q5. */
  lowSr?: string;
  lowEn?: string;
  highSr?: string;
  highEn?: string;
}

const Q4_BY_SESSION: Record<number, { textSr: string; textEn: string }> = {
  1: {
    textSr: 'Koliko Vam je uvodna sesija pomogla da se pripremite za dalje korake istraživanja?',
    textEn: 'How much did the introductory session help you prepare for the next steps of the study?',
  },
  2: {
    textSr: 'Koliko Vam je AI asistent pomogao da donesete odluku o Pull Request-u?',
    textEn: 'How much did the AI assistant help you make your decision about the Pull Request?',
  },
  3: {
    textSr: 'Koliko Vam je dokumentacija (izveštaj) pomogla da donesete odluku o Pull Request-u?',
    textEn: 'How much did the documentation/report help you make your decision about the Pull Request?',
  },
  4: {
    textSr: 'Koliko Vam je kombinacija dokumentacije i AI chat-a pomogla da donesete odluku o Pull Request-u?',
    textEn: 'How much did the combination of documentation and AI chat help you make your decision about the Pull Request?',
  },
};

/**
 * Version 2 of the questionnaire (2026-12-02; protocol researches, review sessions 2 to 4; stored with `answers.v === 2`): the questions as the
 * participant saw them, only for the sources that were available in that session (docs: Report and Hybrid, ai: AI and Hybrid).
 */
export function postSessionQuestionsV2(sessionId: number): PostSessionQuestionMeta[] {
  const rating = { lowSr: 'Nimalo', lowEn: 'Not at all', highSr: 'U velikoj meri', highEn: 'To a great extent' };
  const out: PostSessionQuestionMeta[] = [
    {
      key: 'q1',
      textSr: 'Koliko Vam je bilo jasno šta je trebalo da uradite tokom ove sesije?',
      textEn: 'How clearly was it defined what you needed to do during this session?',
      lowSr: 'Nejasno', lowEn: 'Not clear at all', highSr: 'Potpuno jasno', highEn: 'Completely clear',
    },
    {
      key: 'q2',
      textSr: 'Kako biste ocenili okruženje u kojem ste sprovodili aktivnosti u ovoj sesiji (ocena Pull Request-a, odgovori na anketu)?',
      textEn: 'How would you rate the environment in which you carried out the activities of this session (rating the Pull Request, answering the survey)?',
      lowSr: 'Konfuzno i teško', lowEn: 'Confusing and difficult',
      highSr: 'Jako dobro i prilagođeno korisniku i nameni', highEn: 'Very good and well suited to the user and the purpose',
    },
  ];
  if (sessionId === 3 || sessionId === 4) {
    out.push({ key: 'q4_docs', textSr: 'U kojoj meri ste pri donošenju odluke koristili: Dokumentaciju', textEn: 'To what extent did you use for your decision: The documentation', ...rating });
  }
  if (sessionId === 2 || sessionId === 4) {
    out.push({ key: 'q4_ai', textSr: 'U kojoj meri ste pri donošenju odluke koristili: AI asistenta', textEn: 'To what extent did you use for your decision: The AI assistant', ...rating });
  }
  out.push(
    { key: 'q4_prior', textSr: 'U kojoj meri ste pri donošenju odluke koristili: Prethodno znanje i iskustvo', textEn: 'To what extent did you use for your decision: Prior knowledge and experience', ...rating },
    {
      key: 'q4_main',
      textSr: 'Šta je od ponuđenog najviše uticalo na Vašu odluku da odobrite ili odbijete Pull Request?',
      textEn: 'Which of the following influenced your decision to approve or reject the Pull Request the most?',
    },
    {
      key: 'q6',
      textSr: 'Koliko ste sigurni u tačnost Vaše odluke o Pull Request-u?',
      textEn: 'How confident are you in the correctness of your decision about the Pull Request?',
      lowSr: 'Nimalo siguran/na', lowEn: 'Not at all confident', highSr: 'Potpuno siguran/na', highEn: 'Completely confident',
    },
  );
  return out;
}

/** The label of the "which source mattered most" answer (stored as a code). */
export const POST_SESSION_MAIN_LABELS: Record<string, { sr: string; en: string }> = {
  docs: { sr: 'Dokumentacija', en: 'Documentation' },
  ai: { sr: 'AI asistent', en: 'AI assistant' },
  prior: { sr: 'Prethodno znanje i iskustvo', en: 'Prior knowledge and experience' },
  other: { sr: 'Drugo', en: 'Other' },
};

export function postSessionQuestions(sessionId: number): PostSessionQuestionMeta[] {
  const q4 = Q4_BY_SESSION[sessionId] ?? Q4_BY_SESSION[2];
  return [
    {
      key: 'q1',
      textSr: 'Koliko Vam je bilo jasno šta je trebalo da uradite tokom ove sesije?',
      textEn: 'How clearly was it defined what you needed to do during this session?',
      lowSr: 'Nejasno', lowEn: 'Not clear at all',
      highSr: 'Potpuno jasno', highEn: 'Completely clear',
    },
    {
      key: 'q2',
      textSr: 'Koliko Vam je bilo lako da se snađete tokom ove sesije, bez obzira na eventualne poteškoće?',
      textEn: 'How easy was it to get through this session, regardless of any difficulties you may have had?',
      lowSr: 'Veoma teško', lowEn: 'Very difficult',
      highSr: 'Veoma lako', highEn: 'Very easy',
    },
    {
      key: 'q3',
      textSr: 'Koliko ste zadovoljni sopstvenim učinkom tokom ove sesije?',
      textEn: 'How satisfied are you with your own performance during this session?',
      lowSr: 'Nimalo zadovoljan/na', lowEn: 'Not satisfied at all',
      highSr: 'Izuzetno zadovoljan/na', highEn: 'Extremely satisfied',
    },
    {
      key: 'q4',
      textSr: q4.textSr,
      textEn: q4.textEn,
      lowSr: 'Nimalo', lowEn: 'Not at all',
      highSr: 'Izuzetno', highEn: 'Extremely',
    },
    {
      // Protocol researches only (the participant app asks it only there): satisfaction with the quality of the decision.
      key: 'q6',
      textSr: 'Koliko ste srećni, odnosno zadovoljni kvalitetom odluke koju ste doneli o Pull Request-u?',
      textEn: 'How happy or satisfied are you with the quality of the decision you made about the Pull Request?',
      lowSr: 'Nimalo zadovoljan/na', lowEn: 'Not satisfied at all',
      highSr: 'Izuzetno zadovoljan/na', highEn: 'Extremely satisfied',
    },
    {
      key: 'q5',
      textSr: 'Da li biste nešto izdvojili u vezi sa ovom sesijom — poteškoće, nejasnoće ili predlozi?',
      textEn: "Is there anything you'd like to flag about this session — difficulties, unclear parts, or suggestions?",
    },
  ];
}
