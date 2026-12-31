/** The overnight refresh brings every source up to date, not a quarter of them. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { FRESH_FOR_MS, refreshOrder, type LatestRun } from '@/lib/etl/refresh-order';

const now = new Date('2027-01-05T06:10:00Z');
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const run = (id: string, hours: number, status = 'SUCCEEDED', slices = 1): LatestRun => ({ id, status, startedAt: hoursAgo(hours), slices });
const step = (source: string, entity: string) => ({ source, entity });
const names = (rows: Array<{ entity: string }>) => rows.map((row) => row.entity);

describe('the order of the overnight refresh', () => {
  it('does what is furthest behind first and leaves out what tonight already did', () => {
    const steps = [step('QBO', 'profit_and_loss'), step('QBO', 'invoices'), step('HUBSPOT', 'deals')];
    const latest = new Map([
      ['QBO:profit_and_loss', run('a', 24)],
      ['QBO:invoices', run('b', 1)],
      ['HUBSPOT:deals', run('c', 48)],
    ]);
    expect(names(refreshOrder(steps, latest, now))).toEqual(['deals', 'profit_and_loss']);
  });

  it('resumes a short pull first and a long one after everything else', () => {
    const steps = [step('HUBSPOT', 'contacts'), step('QBO', 'profit_and_loss'), step('QBO', 'balance_sheet')];
    const latest = new Map([
      ['HUBSPOT:contacts', run('long', 500, 'RUNNING', 42)],
      ['QBO:profit_and_loss', run('p', 24)],
      ['QBO:balance_sheet', run('short', 1, 'RUNNING', 2)],
    ]);
    const order = refreshOrder(steps, latest, now);
    expect(names(order)).toEqual(['balance_sheet', 'profit_and_loss', 'contacts']);
    expect(order.map((row) => row.resumeRunId)).toEqual(['short', null, 'long']);
  });

  it('starts with sources never loaded, in the order of the plan', () => {
    const steps = [step('QBO', 'profit_and_loss'), step('HUBSPOT', 'owners'), step('HUBSPOT', 'deals')];
    expect(names(refreshOrder(steps, new Map([['QBO:profit_and_loss', run('p', 24)]]), now))).toEqual(['owners', 'deals', 'profit_and_loss']);
  });

  it('fires several times a night, each schedule once a day, all inside the fresh window', () => {
    const crons = (JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: Array<{ path: string; schedule: string }> }).crons;
    const hours = crons.filter((cron) => cron.path === '/api/cron/refresh').map((cron) => {
      expect(cron.schedule).toMatch(/^\d+ \d+ \* \* \*$/); // the hosting plan refuses anything more often
      return Number(cron.schedule.split(' ')[1]);
    });
    expect(hours.length).toBeGreaterThanOrEqual(5);
    // A firing lands anywhere inside its hour.
    expect((Math.max(...hours) + 1 - Math.min(...hours)) * 3_600_000).toBeLessThan(FRESH_FOR_MS);
  });
});
