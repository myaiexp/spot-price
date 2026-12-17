// Pins sahkotinSlotToInsert, the one sahkotin.fi slot → price row conversion (finding #13902).
// backfillPrices and repairRecentGaps both write through it, so units, VAT and
// the stored datetime form cannot drift between the two paths.
import { describe, it, expect } from 'vitest';
import { sahkotinSlotToInsert } from './sahkotin.js';

describe('sahkotinSlotToInsert', () => {
  it('converts EUR/MWh to EUR/kWh and adds the VAT in force on the slot date, to 5 decimals', () => {
    // 2026-11-25 is in the 25.5% period: 110.69 €/MWh → 0.11069 → 0.138916 → 0.13892.
    expect(sahkotinSlotToInsert({ date: '2026-11-25T10:15:00.000Z', value: 110.69 })).toEqual({
      datetime: '2026-11-25T10:15:00.000Z',
      priceNoTax: '0.11069',
      priceWithTax: '0.13892',
    });
  });

  it('stores the datetime as a UTC ISO instant whatever form the upstream sent', () => {
    expect(sahkotinSlotToInsert({ date: '2024-01-01T02:00:00+02:00', value: 50 }).datetime)
      .toBe('2024-01-01T00:00:00.000Z');
    expect(sahkotinSlotToInsert({ date: '2024-01-01T00:00:00Z', value: 50 }).datetime)
      .toBe('2024-01-01T00:00:00.000Z');
  });

  it('picks the VAT rate by the Helsinki date of the instant, not the UTC date', () => {
    // 22:00Z on 31 Aug 2024 is 01:00 Helsinki on 1 Sep: 25.5%, not August's 24%.
    expect(sahkotinSlotToInsert({ date: '2024-08-31T22:00:00Z', value: 100 }).priceWithTax).toBe('0.12550');
    expect(sahkotinSlotToInsert({ date: '2024-08-31T20:00:00Z', value: 100 }).priceWithTax).toBe('0.12400');
  });

  it('keeps negative prices negative', () => {
    expect(sahkotinSlotToInsert({ date: '2026-11-25T10:00:00Z', value: -5 })).toMatchObject({
      priceNoTax: '-0.00500',
    });
  });
});
