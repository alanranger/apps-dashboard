/**
 * Extra pages Alan can attach a held Google review to, plus a category so the picker is grouped
 * (Commerce workshops were burying commercial / hire services in one A–Z list).
 */
const GROUPS = ['Commercial & hire', 'Courses', 'Private 1-2-1', 'Workshops', 'Prints', 'Shop', 'Other'];

const SERVICE_PAGES = [
  { slug: 'professional-commercial-photographer-coventry', name: 'Commercial Photographer Coventry - Product & Packshot', group: 'Commercial & hire' },
  { slug: 'property-photographer-coventry', name: 'Property Photographer Coventry | Estate & Hospitality', group: 'Commercial & hire' },
  { slug: 'corporate-photography-training', name: 'Corporate Photography Training in Coventry & Warwickshire', group: 'Commercial & hire' },
  { slug: 'hire-a-professional-photographer-in-coventry', name: 'Hire a Professional Photographer in Coventry & Warwickshire', group: 'Commercial & hire' }
];

function choiceGroup(p) {
  if (p.group) return p.group;
  const slug = String(p.slug || '');
  const name = String(p.name || '').toLowerCase();
  const page = String(p.page || '');
  if (SERVICE_PAGES.some((s) => s.slug === slug)) return 'Commercial & hire';
  if (/print|canvas|framed/.test(name) || /print/.test(slug)) return 'Prints';
  if (/private|1-2-1|\b1-1\b|zoom|mentoring|\brps\b/.test(name) || /private|zoom|mentoring|rps/.test(slug)) return 'Private 1-2-1';
  if (page === 'photo-workshops-uk' || /workshop/.test(name)) return 'Workshops';
  if (/sensor|voucher|pick n mix|subscription/.test(name)) return 'Shop';
  if (/course|class|lightroom/.test(name) || page === 'photography-services-near-me') return 'Courses';
  return 'Other';
}

function mergeChoiceProducts(commerce) {
  const have = new Set((commerce || []).map((p) => p.slug));
  const extra = SERVICE_PAGES.filter((p) => !have.has(p.slug));
  const rows = [...extra, ...(commerce || [])].map((p) => ({ ...p, group: choiceGroup(p) }));
  const rank = (g) => { const i = GROUPS.indexOf(g); return i < 0 ? GROUPS.length : i; };
  return rows.sort((a, b) => rank(a.group) - rank(b.group) || a.name.localeCompare(b.name));
}

function groupedChoiceProducts(products) {
  const by = new Map();
  for (const p of products || []) {
    const g = p.group || choiceGroup(p);
    if (!by.has(g)) by.set(g, []);
    by.get(g).push(p);
  }
  const extra = [...by.keys()].filter((g) => !GROUPS.includes(g));
  return [...GROUPS, ...extra].filter((g) => by.has(g)).map((label) => ({ label, items: by.get(label) }));
}

module.exports = { SERVICE_PAGES, GROUPS, choiceGroup, mergeChoiceProducts, groupedChoiceProducts };
