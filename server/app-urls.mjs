// Where the platform's apps live, in two modes: ONLINE (this code runs on Vercel) and LOCAL (a developer machine or the lab laptop).
// An environment variable with the same name always wins. Online there is never a fall-back to localhost: a participant must not get such a link.
// The same file is kept in every app that builds links to another app.
const APPS = {
  //                        online                                     local
  ADMIN_DASHBOARD_APP_URL: ['https://beyondai-admin.vercel.app',  'http://localhost:4302'],
  BIGFIVE_APP_URL:     ['https://beyondai-survey-b.vercel.app',     'http://localhost:4301'],
  BOOKING_APP_URL:     ['https://beyondai-booking.vercel.app',      'http://localhost:4309'],
  CODE_APP_URL:        [null /* programming task: not published */, 'http://localhost:4308'],
  CODE_REVIEW_APP_URL: ['https://beyondai-code-review.vercel.app',  'http://localhost:4202'],
  CONSENT_APP_URL:     ['https://beyondai-consent.vercel.app',      'http://localhost:4303'],
  DEMOGRAPHIC_APP_URL: ['https://beyondai-demographics.vercel.app', 'http://localhost:4305'],
  FORMS_APP_URL:       ['https://beyondai-forms.vercel.app',        'http://localhost:4306'],
  NASA_TLX_APP_URL:    ['https://beyondai-nasa-tlx.vercel.app',     'http://localhost:4201'],
  REI40_APP_URL:       ['https://beyondai-survey-a.vercel.app',     'http://localhost:4300'],
  SHEETS_APP_URL:      ['https://beyondai-sheets.vercel.app',       'http://localhost:4307'],
  TASK_APP_URL:        ['https://beyondai-task.vercel.app',         'http://localhost:4304'],
};

export const isOnline = () => Boolean(process.env.VERCEL);

/** The base address (no trailing slash) of one app, e.g. platformUrl('FORMS_APP_URL'). */
export function platformUrl(name) {
  const url = process.env[name] || APPS[name]?.[isOnline() ? 0 : 1];
  if (!url) throw new Error(`${name} is not configured`);
  return url.replace(/\/$/, '');
}
