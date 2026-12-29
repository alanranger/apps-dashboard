import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { mergeChoiceProducts, groupedChoiceProducts, SERVICE_PAGES } = createRequire(import.meta.url)('../../runner/review-choice-products.cjs');

test('held-review picker includes Booking Sheet commission services, not only Squarespace commerce', () => {
  const commerce = [{ slug: 'batsford-arboretum-photography-workshops', name: 'BATSFORD Arboretum Autumn Photography Workshops 23 - 31 Oct', page: 'photo-workshops-uk' }];
  const all = mergeChoiceProducts(commerce);
  assert.ok(all.some((p) => p.slug === 'professional-commercial-photographer-coventry'));
  assert.ok(all.some((p) => p.slug === 'batsford-arboretum-photography-workshops'));
  assert.equal(all.filter((p) => p.slug === 'professional-commercial-photographer-coventry').length, 1);
  const again = mergeChoiceProducts([...commerce, SERVICE_PAGES[0]]);
  assert.equal(again.filter((p) => p.slug === SERVICE_PAGES[0].slug).length, 1, 'no duplicate when a service is already in the commerce list');
});

test('picker groups commercial services first, then workshops', () => {
  const commerce = [
    { slug: 'batsford-arboretum-photography-workshops', name: 'BATSFORD Arboretum Autumn Photography Workshops 23 - 31 Oct', page: 'photo-workshops-uk' },
    { slug: 'beginners-photography-course', name: 'Beginners Photography Course | 3 Weekly Evening Classes' }
  ];
  const groups = groupedChoiceProducts(mergeChoiceProducts(commerce));
  assert.deepEqual(groups.map((g) => g.label), ['Commercial & hire', 'Courses', 'Workshops']);
  assert.equal(groups[0].items[0].slug, 'professional-commercial-photographer-coventry');
  assert.ok(groups.find((g) => g.label === 'Workshops').items.some((p) => p.slug === 'batsford-arboretum-photography-workshops'));
});
