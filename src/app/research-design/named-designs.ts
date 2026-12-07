import { NamedDesign } from '../services/admin-api.service';

/**
 * The five designs of the ESI lecture ("Jedno pitanje, pet dizajnova", slides 33-38): which groups work on which object, in which session,
 * with which treatment, and the lecture's verdict on each. The treatments are written A and B (first and second treatment, e.g. traditional
 * development and TDD); the objects P1 and P2 are the tasks. The texts live in the translation files under RESEARCH_DESIGN.NAMED.<id>.
 */
export type DesignVerdict = 'DEPENDS' | 'UNACCEPTABLE' | 'ACCEPTABLE' | 'BEST';

export interface DesignCell {
  /** e.g. "G1 · A": group 1 applies treatment A. */
  items: string[];
}

export interface NamedDesignInfo {
  id: NamedDesign;
  sessions: number;
  groups: number;
  objects: number;
  verdict: DesignVerdict;
  /** Column headers: the objects. */
  objectLabels: string[];
  /** One row per session; one cell per object. */
  matrix: DesignCell[][];
}

export const NAMED_DESIGNS: NamedDesignInfo[] = [
  {
    id: 'D1_BETWEEN_ONE_OBJECT', sessions: 1, groups: 2, objects: 1, verdict: 'DEPENDS',
    objectLabels: ['P1'],
    matrix: [[{ items: ['G1 · A', 'G2 · B'] }]],
  },
  {
    id: 'D2_WITHIN_ONE_OBJECT', sessions: 2, groups: 1, objects: 1, verdict: 'UNACCEPTABLE',
    objectLabels: ['P1'],
    matrix: [[{ items: ['G1 · A'] }], [{ items: ['G1 · B'] }]],
  },
  {
    id: 'D3_WITHIN_TWO_OBJECTS', sessions: 2, groups: 1, objects: 2, verdict: 'UNACCEPTABLE',
    objectLabels: ['P1', 'P2'],
    matrix: [[{ items: ['G1 · A'] }, { items: [] }], [{ items: [] }, { items: ['G1 · B'] }]],
  },
  {
    id: 'D4_AB_BLOCKED', sessions: 2, groups: 2, objects: 2, verdict: 'ACCEPTABLE',
    objectLabels: ['P1', 'P2'],
    matrix: [[{ items: ['G1 · A'] }, { items: ['G2 · A'] }], [{ items: ['G2 · B'] }, { items: ['G1 · B'] }]],
  },
  {
    id: 'D5_CROSSOVER', sessions: 2, groups: 2, objects: 2, verdict: 'BEST',
    objectLabels: ['P1', 'P2'],
    matrix: [[{ items: ['G1 · A', 'G2 · B'] }, { items: [] }], [{ items: [] }, { items: ['G2 · A', 'G1 · B'] }]],
  },
];

export const NAMED_DESIGN_BY_ID = new Map(NAMED_DESIGNS.map((d) => [d.id, d]));
