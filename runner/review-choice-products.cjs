/**
 * Extra pages Alan can attach a held Google review to. Squarespace Commerce (raw-01) has workshops,
 * courses and prints only. Booking Sheet commissions (product shoots, property, corporate) are
 * service pages with no Product URL, so they never appeared in "Choose another product".
 */
const SERVICE_PAGES = [
  { slug: 'professional-commercial-photographer-coventry', name: 'Commercial Photographer Coventry - Product & Packshot' },
  { slug: 'property-photographer-coventry', name: 'Property Photographer Coventry | Estate & Hospitality' },
  { slug: 'corporate-photography-training', name: 'Corporate Photography Training in Coventry & Warwickshire' },
  { slug: 'hire-a-professional-photographer-in-coventry', name: 'Hire a Professional Photographer in Coventry & Warwickshire' }
];

function mergeChoiceProducts(commerce) {
  const have = new Set((commerce || []).map((p) => p.slug));
  return [...SERVICE_PAGES.filter((p) => !have.has(p.slug)), ...(commerce || [])]
    .sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { SERVICE_PAGES, mergeChoiceProducts };
