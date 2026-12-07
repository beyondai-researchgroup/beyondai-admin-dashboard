/**
 * Big Five (OCEAN) item metadata for the raw-answer drill-down (results-bigfive/participant-
 * detail pages). Duplicated from bigfive-andrejkatin/src/app/data/bigfive-items.ts (scoring
 * metadata) + its assets/i18n/{sr,en}.json BIGFIVE.ITEM.<id> text, per this project's
 * established per-app duplication convention. No variant concept for Big Five (out of scope).
 */

export type BigFiveFactor = 'O' | 'C' | 'E' | 'A' | 'N';

export interface BigFiveItemMeta {
  id: number;
  factor: BigFiveFactor;
  textSr: string;
  textEn: string;
}

export const BIGFIVE_FACTOR_ORDER: BigFiveFactor[] = ['O', 'C', 'E', 'A', 'N'];

export const BIGFIVE_ITEMS_META: BigFiveItemMeta[] = [
  { id: 1, factor: 'O', textSr: 'Uživam u istraživanju novih ideja i koncepata.', textEn: 'I enjoy exploring new ideas and concepts.' },
  { id: 2, factor: 'O', textSr: 'Lako prihvatam nepoznate situacije.', textEn: 'I easily adapt to unfamiliar situations.' },
  { id: 3, factor: 'O', textSr: 'Uživam u umetnosti i kreativnim aktivnostima.', textEn: 'I enjoy art and creative activities.' },
  { id: 4, factor: 'O', textSr: 'Uvek tražim nove načine za obavljanje stvari.', textEn: 'I always look for new ways of doing things.' },
  { id: 5, factor: 'O', textSr: 'Volim da čitam knjige koje me podstiču na razmišljanje.', textEn: 'I like reading books that make me think.' },
  { id: 6, factor: 'O', textSr: 'Uživam u diskusijama o apstraktnim temama.', textEn: 'I enjoy discussing abstract topics.' },
  { id: 7, factor: 'C', textSr: 'Završavam zadatke na vreme, čak i kada su složeni.', textEn: 'I complete tasks on time, even when they are complex.' },
  { id: 8, factor: 'C', textSr: 'Veoma sam organizovan/a u svakodnevnim obavezama.', textEn: 'I am very organized in my daily responsibilities.' },
  { id: 9, factor: 'C', textSr: 'Obraćam pažnju na detalje prilikom izvršavanja zadataka.', textEn: 'I pay attention to detail when carrying out tasks.' },
  { id: 10, factor: 'C', textSr: 'Postavljam sebi visoke ciljeve i naporno radim da ih ostvarim.', textEn: 'I set high goals for myself and work hard to achieve them.' },
  { id: 11, factor: 'C', textSr: 'Retko odlažem zadatke za kasnije.', textEn: 'I rarely put off tasks for later.' },
  { id: 12, factor: 'E', textSr: 'Uživam u druženju sa velikim grupama ljudi.', textEn: 'I enjoy socializing with large groups of people.' },
  { id: 13, factor: 'E', textSr: 'Lako započinjem razgovor sa nepoznatim osobama.', textEn: 'I easily start conversations with strangers.' },
  { id: 14, factor: 'E', textSr: 'Uživam u tome da budem u centru pažnje.', textEn: 'I enjoy being the center of attention.' },
  { id: 15, factor: 'E', textSr: 'Često iniciram društvene aktivnosti.', textEn: 'I often initiate social activities.' },
  { id: 16, factor: 'E', textSr: 'Uživam u upoznavanju novih ljudi.', textEn: 'I enjoy meeting new people.' },
  { id: 17, factor: 'E', textSr: 'Uživam u aktivnostima koje podrazumevaju timski rad.', textEn: 'I enjoy activities that involve teamwork.' },
  { id: 18, factor: 'A', textSr: 'Trudim se da izbegavam konflikte sa drugima.', textEn: 'I try to avoid conflicts with others.' },
  { id: 19, factor: 'A', textSr: 'Često pomažem drugima, čak i kada to nije moja obaveza.', textEn: "I often help others, even when it's not my responsibility." },
  { id: 20, factor: 'A', textSr: 'Verujem da je važno biti ljubazan prema svima.', textEn: "I believe it's important to be kind to everyone." },
  { id: 21, factor: 'A', textSr: 'Lako opraštam drugima kada me povrede.', textEn: 'I easily forgive others when they hurt me.' },
  { id: 22, factor: 'A', textSr: 'Uživam u radu u harmoničnom okruženju.', textEn: 'I enjoy working in a harmonious environment.' },
  { id: 23, factor: 'A', textSr: 'Trudim se da razumem osećanja drugih ljudi.', textEn: "I try to understand other people's feelings." },
  { id: 24, factor: 'N', textSr: 'Često brinem o stvarima koje se možda neće ni desiti.', textEn: 'I often worry about things that might not even happen.' },
  { id: 25, factor: 'N', textSr: 'Teško mi je da se smirim nakon stresnih situacija.', textEn: 'I find it hard to calm down after stressful situations.' },
  { id: 26, factor: 'N', textSr: 'Često se osećam napeto i anksiozno.', textEn: 'I often feel tense and anxious.' },
  { id: 27, factor: 'N', textSr: 'Lako se uzrujam kada stvari ne idu po planu.', textEn: "I get upset easily when things don't go according to plan." },
  { id: 28, factor: 'N', textSr: 'Ponekad se osećam preopterećeno čak i jednostavnim zadacima.', textEn: 'I sometimes feel overwhelmed even by simple tasks.' },
  { id: 29, factor: 'N', textSr: 'Sklon/a sam preteranoj analizi negativnih situacija.', textEn: 'I tend to overanalyze negative situations.' },
];
export const BIGFIVE_IPIP50_META: BigFiveItemMeta[] = [
  { id: 1, factor: 'E', textSr: "Ja sam duša društva.", textEn: "I am the life of the party." },
  { id: 2, factor: 'A', textSr: "Malo mi je stalo do drugih.", textEn: "I feel little concern for others." },
  { id: 3, factor: 'C', textSr: "Uvek sam spreman/na.", textEn: "I am always prepared." },
  { id: 4, factor: 'N', textSr: "Lako me izbaci iz ravnoteže stres.", textEn: "I get stressed out easily." },
  { id: 5, factor: 'O', textSr: "Imam bogat rečnik.", textEn: "I have a rich vocabulary." },
  { id: 6, factor: 'E', textSr: "Ne pričam mnogo.", textEn: "I don't talk a lot." },
  { id: 7, factor: 'A', textSr: "Zanimaju me ljudi.", textEn: "I am interested in people." },
  { id: 8, factor: 'C', textSr: "Razbacujem svoje stvari.", textEn: "I leave my belongings around." },
  { id: 9, factor: 'N', textSr: "Većinu vremena sam opušten/a.", textEn: "I am relaxed most of the time." },
  { id: 10, factor: 'O', textSr: "Teško razumem apstraktne ideje.", textEn: "I have difficulty understanding abstract ideas." },
  { id: 11, factor: 'E', textSr: "Prijatno se osećam među ljudima.", textEn: "I feel comfortable around people." },
  { id: 12, factor: 'A', textSr: "Vređam ljude.", textEn: "I insult people." },
  { id: 13, factor: 'C', textSr: "Obraćam pažnju na detalje.", textEn: "I pay attention to details." },
  { id: 14, factor: 'N', textSr: "Brinem o raznim stvarima.", textEn: "I worry about things." },
  { id: 15, factor: 'O', textSr: "Imam bujnu maštu.", textEn: "I have a vivid imagination." },
  { id: 16, factor: 'E', textSr: "Držim se u pozadini.", textEn: "I keep in the background." },
  { id: 17, factor: 'A', textSr: "Saosećam sa osećanjima drugih.", textEn: "I sympathize with others' feelings." },
  { id: 18, factor: 'C', textSr: "Pravim nered.", textEn: "I make a mess of things." },
  { id: 19, factor: 'N', textSr: "Retko osećam potištenost.", textEn: "I seldom feel blue." },
  { id: 20, factor: 'O', textSr: "Ne zanimaju me apstraktne ideje.", textEn: "I am not interested in abstract ideas." },
  { id: 21, factor: 'E', textSr: "Započinjem razgovore.", textEn: "I start conversations." },
  { id: 22, factor: 'A', textSr: "Ne zanimaju me tuđi problemi.", textEn: "I am not interested in other people's problems." },
  { id: 23, factor: 'C', textSr: "Obaveze obavljam odmah.", textEn: "I get chores done right away." },
  { id: 24, factor: 'N', textSr: "Lako me nešto uznemiri.", textEn: "I am easily disturbed." },
  { id: 25, factor: 'O', textSr: "Imam odlične ideje.", textEn: "I have excellent ideas." },
  { id: 26, factor: 'E', textSr: "Imam malo toga da kažem.", textEn: "I have little to say." },
  { id: 27, factor: 'A', textSr: "Imam meko srce.", textEn: "I have a soft heart." },
  { id: 28, factor: 'C', textSr: "Često zaboravim da stvari vratim na njihovo mesto.", textEn: "I often forget to put things back in their proper place." },
  { id: 29, factor: 'N', textSr: "Lako se uzrujam.", textEn: "I get upset easily." },
  { id: 30, factor: 'O', textSr: "Nemam dobru maštu.", textEn: "I do not have a good imagination." },
  { id: 31, factor: 'E', textSr: "Na zabavama razgovaram sa mnogo različitih ljudi.", textEn: "I talk to a lot of different people at parties." },
  { id: 32, factor: 'A', textSr: "Zaista me ne zanimaju drugi.", textEn: "I am not really interested in others." },
  { id: 33, factor: 'C', textSr: "Volim red.", textEn: "I like order." },
  { id: 34, factor: 'N', textSr: "Često menjam raspoloženje.", textEn: "I change my mood a lot." },
  { id: 35, factor: 'O', textSr: "Brzo razumem stvari.", textEn: "I am quick to understand things." },
  { id: 36, factor: 'E', textSr: "Ne volim da privlačim pažnju na sebe.", textEn: "I don't like to draw attention to myself." },
  { id: 37, factor: 'A', textSr: "Odvajam vreme za druge.", textEn: "I take time out for others." },
  { id: 38, factor: 'C', textSr: "Izbegavam svoje dužnosti.", textEn: "I shirk my duties." },
  { id: 39, factor: 'N', textSr: "Imam česte promene raspoloženja.", textEn: "I have frequent mood swings." },
  { id: 40, factor: 'O', textSr: "Koristim teške reči.", textEn: "I use difficult words." },
  { id: 41, factor: 'E', textSr: "Ne smeta mi da budem u centru pažnje.", textEn: "I don't mind being the center of attention." },
  { id: 42, factor: 'A', textSr: "Osećam tuđe emocije.", textEn: "I feel others' emotions." },
  { id: 43, factor: 'C', textSr: "Pridržavam se rasporeda.", textEn: "I follow a schedule." },
  { id: 44, factor: 'N', textSr: "Lako se razdražim.", textEn: "I get irritated easily." },
  { id: 45, factor: 'O', textSr: "Provodim vreme razmišljajući o stvarima.", textEn: "I spend time reflecting on things." },
  { id: 46, factor: 'E', textSr: "Tih/a sam među strancima.", textEn: "I am quiet around strangers." },
  { id: 47, factor: 'A', textSr: "Činim da se ljudi osećaju prijatno.", textEn: "I make people feel at ease." },
  { id: 48, factor: 'C', textSr: "Precizan/na sam u svom poslu.", textEn: "I am exacting in my work." },
  { id: 49, factor: 'N', textSr: "Često se osećam potišteno.", textEn: "I often feel blue." },
  { id: 50, factor: 'O', textSr: "Pun/a sam ideja.", textEn: "I am full of ideas." },
];
