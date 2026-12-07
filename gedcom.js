#!/usr/bin/env node
/*
 * Minimal GEDCOM 5.5.1 parser for Tree of Life.
 * Parses INDI (persons) and FAM (families) records, resolves NOTE
 * references (including CONT/CONC continuations), and converts GEDCOM
 * dates ("25 MAY 1986", "ABT 1900", "BET 1901 AND 1905") to ISO-like
 * strings suitable for the members table.
 *
 * Export: parseGedcom(text) -> {
 *   individuals: Map<xref, {xref, name, sex, birth, death, note, famc[]}>,
 *   families:    Map<xref, {xref, husb, wife, chil[]}>,
 *   notes:       Map<xref, text>
 * }
 */
'use strict';

const MONTHS = {
  JAN: 1, JANUARY: 1, ЯНВ: 1, ЯНВАРЬ: 1,
  FEB: 2, FEBRUARY: 2, ФЕВ: 2, ФЕВРАЛЬ: 2,
  MAR: 3, MARCH: 3, МАР: 3, МАРТ: 3,
  APR: 4, APRIL: 4, АПР: 4, АПРЕЛЬ: 4,
  MAY: 5, МАЙ: 5,
  JUN: 6, JUNE: 6, ИЮН: 6, ИЮНЬ: 6,
  JUL: 7, JULY: 7, ИЮЛ: 7, ИЮЛЬ: 7,
  AUG: 8, AUGUST: 8, АВГ: 8, АВГУСТ: 8,
  SEP: 9, SEPT: 9, SEPTEMBER: 9, СЕН: 9, СЕНТЯБРЬ: 9,
  OCT: 10, OCTOBER: 10, ОКТ: 10, ОКТЯБРЬ: 10,
  NOV: 11, NOVEMBER: 11, НОЯ: 11, НОЯБРЬ: 11,
  DEC: 12, DECEMBER: 12, ДЕК: 12, ДЕКАБРЬ: 12,
};

const WORD_RE = '[A-Za-zА-Яа-яЁё]+';
const LINE_RE = new RegExp(`^(\\d+)\\s+(?:(@[^@]*@)\\s+)?([A-Z_][A-Za-z0-9_]*)\\s*(.*)$`);

// Gramps import-noise notes that should not become member descriptions.
const NOISE_RE = /^Записи не импортированы|^Could not import|^Records not imported/i;

function xrefOf(value) {
  const m = String(value || '').match(/@([^@]+)@/);
  return m ? m[1] : '';
}

/**
 * Convert a GEDCOM date string to an ISO-like string.
 * "25 MAY 1986" -> "1986-05-25"; "MAY 1986" -> "1986-05";
 * "1986" -> "1986"; "ABT 1900" -> "1900" (modifier dropped);
 * "BET 1901 AND 1905" -> "1901/1905"; unparseable -> original text.
 */
function toIsoDate(input) {
  if (!input) return '';
  let s = String(input).trim();
  // Strip leading modifiers (English + Russian).
  s = s.replace(/^(ABT|BEF|AFT|EST|CAL|INT|APX|ОК|ОКРОЛО|ПРИБЛ|ПОСЛЕ|ДО)\s+/i, '').trim();
  // BET x AND y / FROM x TO y
  const range = s.match(new RegExp(`^BET\\s+(.+?)\\s+AND\\s+(.+)$`, 'i')) ||
                s.match(/^FROM\s+(.+?)\s+TO\s+(.+)$/i);
  if (range) {
    const a = toIsoDate(range[1]), b = toIsoDate(range[2]);
    return a && b ? `${a}/${b}` : (a || b || '');
  }
  // "25 MAY 1986" (optionally with time)
  let m = s.match(new RegExp(`^(\\d{1,2})\\s+(${WORD_RE})\\.?\\s+(\\d{1,4})`));
  if (m) {
    const mon = MONTHS[m[2].toUpperCase()];
    if (mon) return `${m[3].padStart(4, '0')}-${String(mon).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  // "MAY 1986"
  m = s.match(new RegExp(`^(${WORD_RE})\\.?\\s+(\\d{1,4})$`));
  if (m) {
    const mon = MONTHS[m[1].toUpperCase()];
    if (mon) return `${m[2].padStart(4, '0')}-${String(mon).padStart(2, '0')}`;
  }
  // "1986"
  m = s.match(/^(\d{1,4})$/);
  if (m) return m[1].padStart(4, '0');
  // Fallback: keep original text.
  return s.slice(0, 40);
}

function parseGedcom(text) {
  const lines = String(text).split(/\r?\n/);
  const individuals = new Map();
  const families = new Map();
  const notes = new Map();

  // Pass 1: NOTE record bodies (value + CONT/CONC chain until next level-0).
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^0\s+(@[^@]*@)\s+NOTE\s*(.*)$/);
    if (!head) continue;
    const parts = [head[2].trim()];
    for (let j = i + 1; j < lines.length; j++) {
      const m = lines[j].match(LINE_RE);
      if (!m) continue;
      const level = Number(m[1]);
      if (level === 0) break;
      if (m[3] === 'CONT') parts.push('\n' + m[4].trim());
      else if (m[3] === 'CONC') parts.push(m[4].trim());
    }
    notes.set(head[1].slice(1, -1), parts.join(''));
  }

  // Pass 2: INDI / FAM records.
  let curIndi = null;
  let curFam = null;
  let collecting = null; // { tag: 'NAME'|'BIRT'|'DEAT', ctx }

  for (const raw of lines) {
    const m = raw.match(LINE_RE);
    if (!m) continue;
    const level = Number(m[1]);
    const xref = m[2] ? m[2].slice(1, -1) : null;
    const tag = m[3];
    const value = m[4].trim();

    if (level === 0) {
      curIndi = null; curFam = null; collecting = null;
      if (tag === 'INDI' && xref) {
        curIndi = { xref, name: '', sex: '', birth: '', death: '', note: '', famc: [], _nameParts: null, _nameRaw: '' };
        individuals.set(xref, curIndi);
      } else if (tag === 'FAM' && xref) {
        curFam = { xref, husb: '', wife: '', chil: [] };
        families.set(xref, curFam);
      }
      continue;
    }

    if (curIndi) {
      if (level === 1) {
        collecting = null;
        switch (tag) {
          case 'NAME':
            curIndi._nameRaw = value;
            curIndi._nameParts = { given: '', surname: '', prefix: '' };
            collecting = { tag: 'NAME', ctx: curIndi._nameParts };
            break;
          case 'SEX': curIndi.sex = value; break;
          case 'BIRT': collecting = { tag: 'BIRT', ctx: curIndi }; break;
          case 'DEAT': collecting = { tag: 'DEAT', ctx: curIndi }; break;
          case 'FAMC': {
            const f = xrefOf(value);
            if (f) curIndi.famc.push(f);
            break;
          }
          case 'NOTE': {
            const ref = value.match(/^@([^@]+)@$/);
            let t = '';
            if (ref) t = notes.get(ref[1]) || '';
            else t = value;
            if (t && !NOISE_RE.test(t)) curIndi.note = curIndi.note ? curIndi.note + '\n' + t : t;
            break;
          }
          default: break;
        }
      } else if (level >= 2 && collecting) {
        if (collecting.tag === 'NAME') {
          if (tag === 'GIVN') collecting.ctx.given = value;
          else if (tag === 'SURN') collecting.ctx.surname = value;
          else if (tag === 'NPFX' || tag === 'SPFX') collecting.ctx.prefix = value;
        } else if (tag === 'DATE') {
          collecting.ctx[collecting.tag === 'BIRT' ? 'birth' : 'death'] = toIsoDate(value);
        }
      }
    }

    if (curFam && level === 1) {
      if (tag === 'HUSB') curFam.husb = xrefOf(value);
      else if (tag === 'WIFE') curFam.wife = xrefOf(value);
      else if (tag === 'CHIL') { const c = xrefOf(value); if (c) curFam.chil.push(c); }
    }
  }

  // Finalize names: prefer GIVN/SURN, else strip slashes from raw NAME.
  for (const ind of individuals.values()) {
    let name = '';
    const p = ind._nameParts;
    if (p && (p.given || p.surname)) {
      name = [p.prefix, p.given, p.surname].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    } else if (ind._nameRaw) {
      name = ind._nameRaw.replace(/\//g, ' ').replace(/\s+/g, ' ').trim();
    }
    ind.name = name;
    delete ind._nameParts; delete ind._nameRaw;
  }

  return { individuals, families, notes };
}

module.exports = { parseGedcom, toIsoDate };