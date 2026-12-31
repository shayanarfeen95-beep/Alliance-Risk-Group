/**
 * Booked against billed, account by account — and an assistant that cannot
 * state a figure no tool returned.
 *
 * Westport, November 2026: "determine which accounts have started billing in
 * QuickBooks compared to what is closed/won", with live progress against what
 * an account is expected to bill over twelve months. And: the assistant quoted
 * a $786,338 receivables total and "32 other won deals … $1,027,400" with no
 * tool behind them.
 *
 * The fixture is built so each rule has one account that exercises it:
 *   Acme     — matched by domain; billing includes a sub-customer and nets a
 *              credit memo; behind a straight-line year.
 *   Beta     — matched by name (no shared domain); ahead of pace.
 *   Gamma    — only a loose name similarity: suggested, never counted.
 *   Delta    — no QuickBooks customer at all.
 *   Omega    — matched, live three months, nothing billed: an alert.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, loadSeededUser, type TestDb } from './helpers/db';
import { seedDatabase } from '@/lib/seed/load';
import { conformBatch, domainOf } from '@/lib/etl/conform';
import { openSemanticSession } from '@/lib/semantic/resolve';
import {
  decideAccountMatch,
  loadAccountBilling,
  normaliseName,
  suggestMatch,
  withoutAccountNumber,
  accountNumberOf,
  type AccountBillingRow,
} from '@/lib/billing/accounts';
import { statedFigures, unsupportedFigures } from '@/lib/ai/figure-check';
import * as t from '@/lib/db/schema';
import type { RawBatch } from '@/lib/connectors/types';
import type { SessionUser } from '@/lib/auth/session';

let harness: TestDb;
let user: SessionUser;
let runId: string;

// The agent reads the database it is given through getDb; point it at the test one.
vi.mock('@/lib/db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/client')>()),
  getDb: async () => harness.db,
}));

const ASOF = new Date('2026-11-01T00:00:00Z');
const WON_FROM = new Date('2026-06-01T00:00:00Z');
const WON_TO = new Date('2026-11-01T00:00:00Z');

function hubspot(entity: string, payloads: unknown[]): RawBatch {
  return {
    sourceSystem: 'HUBSPOT',
    entity,
    window: { start: '2026-08-01', end: '2026-08-01' },
    fetchedAt: new Date(),
    records: payloads.map((payload, index) => ({ entity: `/crm/v3/objects/${entity}`, key: String(index), payload })),
  };
}

function qbo(entity: string, payloads: unknown[]): RawBatch {
  return {
    sourceSystem: 'QBO',
    entity,
    window: { start: '2026-08-01', end: '2026-08-01' },
    fetchedAt: new Date(),
    records: payloads.map((payload, index) => ({ entity, key: `p${index}`, payload })),
  };
}

const deal = (id: string, company: string, amount: string, closed: string) => ({
  id,
  properties: {
    dealname: `${id} - New Deal`,
    amount,
    dealstage: 'closedwon',
    pipeline: 'default',
    hs_is_closed_won: 'true',
    hs_is_closed: 'true',
    createdate: '2026-05-01T00:00:00Z',
    closedate: `${closed}T12:00:00Z`,
    hubspot_owner_id: '501',
  },
  associations: { companies: { results: [{ id: company }] } },
});

const invoice = (id: string, customer: string, date: string, total: number, tax = 0) => ({
  Id: id,
  DocNumber: `D${id}`,
  TxnDate: date,
  CustomerRef: { value: customer, name: customer },
  TotalAmt: total,
  Balance: 0,
  TxnTaxDetail: { TotalTax: tax },
  MetaData: { LastUpdatedTime: `${date}T09:00:00-07:00` },
});

beforeAll(async () => {
  harness = await createTestDb();
  await seedDatabase(harness.db);
  user = await loadSeededUser(harness.db, 'cfo@westportfinancial.com');
  const [run] = await harness.db.select({ id: t.loadRun.id }).from(t.loadRun).limit(1);
  runId = run!.id;

  await harness.db.insert(t.rawPayload).values({
    loadRunId: runId,
    sourceSystem: 'HUBSPOT',
    entity: '/crm/v3/owners',
    payload: { id: '501', userId: 9001, firstName: 'Mario', lastName: 'Pecoraro' },
  });

  await conformBatch(harness.db, runId, hubspot('companies', [
    { id: 'co1', properties: { name: 'Acme Logistics, Inc.', domain: 'acme.com' } },
    { id: 'co2', properties: { name: 'Beta Health', domain: 'beta.org' } },
    { id: 'co3', properties: { name: 'Gamma Partners', domain: 'gamma.io' } },
    { id: 'co4', properties: { name: 'Delta Corp' } },
    { id: 'co5', properties: { name: 'Omega Systems' } },
  ]));

  await conformBatch(harness.db, runId, hubspot('deals', [
    deal('Acme', 'co1', '120000', '2026-08-01'),
    deal('Beta', 'co2', '60000', '2026-09-15'),
    deal('Gamma', 'co3', '50000', '2026-08-10'),
    deal('Delta', 'co4', '30000', '2026-06-01'),
    deal('Omega', 'co5', '40000', '2026-08-01'),
  ]));

  await conformBatch(harness.db, runId, qbo('customers', [
    {
      QueryResponse: {
        Customer: [
          { Id: 'C1', DisplayName: 'Acme Logistics', WebAddr: { URI: 'https://www.acme.com' } },
          { Id: 'C1a', DisplayName: 'Warehouse', FullyQualifiedName: 'Acme Logistics:Warehouse', ParentRef: { value: 'C1' }, Job: true },
          { Id: 'C2', DisplayName: 'Beta Health LLC', PrimaryEmailAddr: { Address: 'ap@betahealth.net' } },
          { Id: 'C3', DisplayName: 'Gamma Partners Group' },
          { Id: 'C5', DisplayName: 'Omega Systems', PrimaryEmailAddr: { Address: 'omega@gmail.com' } },
          { Id: 'C9', DisplayName: 'Zeta Ltd' },
        ],
      },
    },
  ]));

  await conformBatch(harness.db, runId, qbo('invoices', [
    {
      kind: 'Invoice',
      rows: [
        invoice('1', 'C1', '2026-03-01', 5000),
        invoice('2', 'C1', '2026-08-15', 10000),
        invoice('3', 'C1a', '2026-09-15', 10500, 500),
        invoice('4', 'C2', '2026-10-01', 10000),
        invoice('5', 'C9', '2026-10-01', 99999),
      ],
    },
    { kind: 'CreditMemo', rows: [invoice('7', 'C1', '2026-10-01', 2000)] },
  ]));
}, 180_000);

afterAll(async () => {
  await harness?.close();
});

async function billing() {
  const session = await openSemanticSession(harness.db, user, '2026-10-01');
  return loadAccountBilling(harness.db, session, { wonFrom: WON_FROM, wonTo: WON_TO, asOf: ASOF });
}

const row = (rows: AccountBillingRow[], account: string) => rows.find((r) => r.account.startsWith(account))!;

describe('billing on a salesperson’s accounts, at any deal stage', () => {
  const load = async (owners: string[] | null) => {
    const { loadOwnerAccounts } = await import('@/lib/billing/by-owner');
    const session = await openSemanticSession(harness.db, user, '2026-10-01');
    return loadOwnerAccounts(harness.db, session, {
      owners,
      start: new Date('2026-01-01T00:00:00Z'),
      endExclusive: new Date('2026-11-01T00:00:00Z'),
    });
  };

  beforeAll(async () => {
    await harness.db.insert(t.rawPayload).values({
      loadRunId: runId, sourceSystem: 'HUBSPOT', entity: '/crm/v3/owners',
      payload: { id: '777', firstName: 'Petra', lastName: 'Rey' },
    });
    await conformBatch(harness.db, runId, hubspot('companies', [
      { id: 'px1', properties: { name: 'Zeta Ltd' } },
      { id: 'px2', properties: { name: 'Lost Cause' } },
      // Owned by Petra with no deal on it, and the same QuickBooks customer as Zeta.
      { id: 'px3', properties: { name: 'Zeta', hubspot_owner_id: '777' } },
    ]));
    const open = deal('Zeta', 'px1', '1000', '2026-12-01');
    const lost = deal('Lost', 'px2', '1000', '2026-02-01');
    Object.assign(open.properties, { dealstage: 'qualifiedtobuy', hs_is_closed_won: 'false', hs_is_closed: 'false', hubspot_owner_id: '777' });
    Object.assign(lost.properties, { dealstage: 'closedlost', hs_is_closed_won: 'false', hubspot_owner_id: '777' });
    await conformBatch(harness.db, runId, hubspot('deals', [open, lost]));
  }, 60_000);

  it('shows billing on an open deal’s account, and on a company with no deal', async () => {
    const model = await load(['Petra Rey']);
    const by = (name: string) => model.rows.find((r) => r.account === name)!;
    expect(by('Zeta Ltd')).toMatchObject({ standing: 'OPEN', billed: 99999 });
    expect(by('Zeta')).toMatchObject({ standing: 'NO_DEAL', billed: 99999 });
    expect(by('Lost Cause')).toMatchObject({ standing: 'LOST', billed: 0 });
    expect(by('Lost Cause').match.customerId).toBeNull();
    // Two HubSpot accounts on one QuickBooks customer are added up once.
    expect(model.totals).toMatchObject({ accounts: 3, matched: 2, billing: 1, billed: 99999 });
    expect(model.rows.filter((r) => r.countedWith)).toHaveLength(1);
  });

  it('adds up every QuickBooks customer chosen for one account, once', async () => {
    const day = '2026-05-05';
    await conformBatch(harness.db, runId, hubspot('companies', [
      { id: 'mm', properties: { name: 'Many Offices', hubspot_owner_id: '777' } },
      { id: 'mm2', properties: { name: 'One Office', hubspot_owner_id: '777' } },
    ]));
    await harness.db.insert(t.dimQboCustomer).values(
      ['Tampa', 'Miami', 'Naples'].map((city, i) => ({ customerId: `M${i}`, displayName: `Many Offices Law (${city})`, active: true })),
    );
    await harness.db.insert(t.factInvoice).values(
      [100, 20, 3].map((amount, i) => ({ invoiceKey: `Invoice:mm${i}`, kind: 'Invoice', customerId: `M${i}`, txnDate: day, billed: String(amount), loadRunId: runId })) as never[],
    );
    const petra = async () => (await load(['Petra Rey'])).rows.filter((r) => /Office/.test(r.account));
    try {
      const before = (await load(['Petra Rey'])).totals.billed;
      await decideAccountMatch(harness.db, user.id, { companyId: 'mm', customerId: ['M0', 'M1'] });
      const many = (await petra()).find((r) => r.account === 'Many Offices')!;
      expect(many).toMatchObject({ billed: 120, lastInvoice: day, match: { method: 'CONFIRMED', customerName: 'Many Offices Law (Tampa) and 1 more' } });
      expect(many.match.chosen!.map((c) => c.id)).toEqual(['M0', 'M1']);

      // Another account on one of those records: its billing is shown, and not added again.
      await decideAccountMatch(harness.db, user.id, { companyId: 'mm2', customerId: 'M1' });
      const both = await load(['Petra Rey']);
      expect(both.rows.find((r) => r.account === 'One Office')).toMatchObject({ billed: 20, countedWith: 'Many Offices' });
      expect(both.totals.billed - before).toBe(120);

      // Sharing only part of each other's billing could not be totalled, so it is refused.
      await expect(decideAccountMatch(harness.db, user.id, { companyId: 'mm2', customerId: ['M1', 'M2'] })).rejects.toThrow(/already part of Many Offices/);
      await expect(decideAccountMatch(harness.db, user.id, { companyId: 'mm', customerId: ['M0', 'NOPE'] })).rejects.toThrow(/not in the customer list/);

      // Choosing one again replaces the several.
      await decideAccountMatch(harness.db, user.id, { companyId: 'mm', customerId: 'M0' });
      expect((await petra()).find((r) => r.account === 'Many Offices')).toMatchObject({ billed: 100 });
    } finally {
      const { inArray } = await import('drizzle-orm');
      await harness.db.delete(t.mapCompanyCustomer).where(inArray(t.mapCompanyCustomer.companyId, ['mm', 'mm2']));
      await harness.db.delete(t.factInvoice).where(inArray(t.factInvoice.customerId, ['M0', 'M1', 'M2']));
      await harness.db.delete(t.dimQboCustomer).where(inArray(t.dimQboCustomer.customerId, ['M0', 'M1', 'M2']));
      await harness.db.delete(t.factCompany).where(inArray(t.factCompany.companyId, ['mm', 'mm2']));
    }
  });

  it('gives the dashboard widget and the assistant the same figure', async () => {
    const { runDashboard } = await import('@/lib/dashboards/custom/engine');
    const { parseDashboardSpec } = await import('@/lib/dashboards/custom/spec');
    const { toolByName } = await import('@/lib/ai/tools');
    const session = await openSemanticSession(harness.db, user, '2026-10-01');
    const spec = parseDashboardSpec({
      filters: { owners: ['Petra Rey'] },
      widgets: [{ type: 'accountBilling', id: 'list' }, { type: 'accountBilling', id: 'sum', display: 'total' }],
    });
    const input = {
      db: harness.db, session, divisionCode: 'ARG_TOTAL', filters: spec.filters,
      period: { months: ['2026-10-01'] as never[], start: new Date('2026-01-01T00:00:00Z'), endExclusive: new Date('2026-11-01T00:00:00Z'), label: 'YTD' },
    };
    const run = await runDashboard(spec, { ...input, user });
    expect(run.widgets[0]).toMatchObject({ kind: 'table' });
    expect(run.widgets[1]).toMatchObject({ kind: 'tile', value: '$99,999' });
    // Without the Account billing dashboard the widget holds no figure.
    const denied = await runDashboard(spec, { ...input, user: { ...user, pages: ['dashboards'] } });
    expect(denied.widgets.every((w) => w.kind === 'error')).toBe(true);
    expect(toolByName('get_billing_by_account', { pages: ['dashboards'] })).toBeUndefined();

    const tool = toolByName('get_billing_by_account', user)!;
    const outcome = await tool.run({ salesperson: 'petra', from: '2026-01', to: '2026-10' }, { db: harness.db, user, session, conversationId: null });
    expect(outcome.result).toMatchObject({ available: true, salesperson: 'Petra Rey', billed: '$99,999', notMatched: 1 });
  });

  it('calculates only from figures a tool returned', async () => {
    const { toolByName } = await import('@/lib/ai/tools');
    const session = await openSemanticSession(harness.db, user, '2026-10-01');
    const context = { db: harness.db, user, session, conversationId: null, evidence: ['{"a":"$1,200","b":"$800"}'] };
    const tool = toolByName('calculate', user)!;
    const ok = await tool.run({ operation: 'percent_change', values: [{ label: 'a', value: 1200 }, { label: 'b', value: 800 }] }, context);
    expect(ok.result).toMatchObject({ ok: true, answer: '50.0%' });
    const invented = await tool.run({ operation: 'sum', values: [{ label: 'a', value: 1200 }, { label: 'made up', value: 777 }] }, context);
    expect(invented.result).toMatchObject({ ok: false });
  });
});

describe('QuickBooks billing by customer', () => {
  it('reads domains from websites and email, ignoring mailbox providers', async () => {
    expect(domainOf('https://www.Acme.com/about')).toBe('acme.com');
    expect(domainOf('ap@betahealth.net')).toBe('betahealth.net');
    const [omega] = await harness.db
      .select({ email: t.dimQboCustomer.emailDomain })
      .from(t.dimQboCustomer)
      .where((await import('drizzle-orm')).eq(t.dimQboCustomer.customerId, 'C5'));
    expect(omega?.email).toBeNull();
  });

  it('lands invoices net of tax and credit memos as negative', async () => {
    const rows = await harness.db.select().from(t.factInvoice);
    const byKey = new Map(rows.map((r) => [r.invoiceKey, r]));
    expect(Number(byKey.get('INV:3')!.billed)).toBe(10000);
    expect(Number(byKey.get('CM:7')!.billed)).toBe(-2000);
  });

  it('normalises names the way a person would compare them', () => {
    expect(normaliseName('The Acme Company, LLC')).toBe('acme');
    expect(normaliseName('Beta Health LLC')).toBe(normaliseName('Beta Health'));
    expect(normaliseName('New York Life')).toBe('new york life');
  });
});

describe('QuickBooks customer names with an account number in front', () => {
  const customer = (customerId: string, displayName: string) => ({
    customerId, displayName, companyName: null, fullyQualifiedName: displayName,
    parentId: null, emailDomain: null, webDomain: null,
  });
  const customers = [
    customer('1', '10416 - D A Collins'),
    customer('2', '9506 - D.A. Collins Construction Co., Inc'),
    customer('3', '10357 Town of Niskayuna'),
    customer('4', '10403The Medical Center of Southeast Texas (deleted)'),
    customer('5', '10419 - Darrah Land Surveying, PLLC'),
  ];
  const byId = new Map(customers.map((c) => [c.customerId, c]));
  const match = (name: string) => suggestMatch({ name, domain: null, dealNames: [] }, customers, byId);

  it('sets the number aside before comparing names', () => {
    expect(withoutAccountNumber('10416 - D A Collins')).toBe('D A Collins');
    expect(withoutAccountNumber('10357 Town of Niskayuna')).toBe('Town of Niskayuna');
    expect(withoutAccountNumber('10403The Medical Center')).toBe('The Medical Center');
    expect(withoutAccountNumber('Acme Corp')).toBeNull();
    expect(match('D A Collins')).toMatchObject({ method: 'NAME', customerId: '1' });
    expect(match('Town of Niskayuna')).toMatchObject({ method: 'NAME', customerId: '3' });
    expect(match('Darrah Land Surveying')).toMatchObject({ method: 'NAME', customerId: '5' });
  });

  it('never offers a customer QuickBooks marks deleted', () => {
    const result = match('The Medical Center of Southeast Texas');
    expect(result.customerId).toBeNull();
    expect(result.suggestions).toEqual([]);
  });
});

describe('names that differ only in how they are written', () => {
  const customer = (customerId: string, displayName: string, active = true) => ({
    customerId, displayName, companyName: null, fullyQualifiedName: displayName,
    parentId: null, emailDomain: null, webDomain: null, active,
  });
  const customers = [
    customer('1', '10500 - Morgan & Morgan, P.A.'),
    customer('2', '10501 - DecisionHR'),
    customer('3', '10502 - Pipas Law Group, P.L.L.C.'),
    customer('4', '10503 - Twin Co', false),
    customer('5', '10504 - Twin Co'),
  ];
  const byId = new Map(customers.map((c) => [c.customerId, c]));
  const match = (name: string) => suggestMatch({ name, domain: null, dealNames: [] }, customers, byId);

  it('matches Morgan & Morgan, Decision HR and Pipas Law Group', () => {
    expect(match('Morgan and Morgan')).toMatchObject({ method: 'NAME', customerId: '1' });
    expect(match('Decision HR')).toMatchObject({ method: 'NAME', customerId: '2' });
    expect(match('Pipas Law Group')).toMatchObject({ method: 'NAME', customerId: '3' });
  });

  it('prefers the active record of two with one name, and only suggests a longer name', () => {
    expect(match('Twin Co')).toMatchObject({ method: 'NAME', customerId: '5' });
    const loose = match('Pipas Law Group Tampa Office');
    expect(loose.customerId).toBeNull();
    expect(loose.suggestions.map((s) => s.id)).toEqual(['3']);
  });
});

describe('account billing', () => {
  it('matches by domain first, then by the same name, and only suggests the rest', async () => {
    const model = await billing();
    expect(row(model.rows, 'Acme').match).toMatchObject({ method: 'DOMAIN', customerId: 'C1' });
    expect(row(model.rows, 'Beta').match).toMatchObject({ method: 'NAME', customerId: 'C2' });
    const gamma = row(model.rows, 'Gamma');
    expect(gamma.match.customerId).toBeNull();
    expect(gamma.match.suggestions.map((s) => s.id)).toContain('C3');
    expect(row(model.rows, 'Delta').status).toBe('NO_MATCH');
  });

  it('counts a customer’s sub-customers and credit memos, from the day it was won', async () => {
    const acme = row((await billing()).rows, 'Acme');
    // 10,000 + 10,000 (job, tax excluded) − 2,000 credit; the March invoice predates the win.
    expect(acme.billedSinceWon).toBe(18000);
    expect(acme.billedBeforeWon).toBe(5000);
    expect(acme.invoiceCount).toBe(3);
  });

  it('measures pace against a straight-line twelve months from going live', async () => {
    const model = await billing();
    const acme = row(model.rows, 'Acme');
    // Three months live of a $120,000 year: about $30,000 expected, $18,000 billed.
    expect(Math.round(acme.expectedToDate / 1000)).toBe(30);
    expect(acme.status).toBe('BEHIND');
    expect(row(model.rows, 'Beta').status).toBe('AHEAD');
    expect(row(model.rows, 'Omega').status).toBe('NOT_BILLING');
  });

  it('lists the accounts that need attention under their owner', async () => {
    const model = await billing();
    const mario = model.alerts.find((group) => group.owner === 'Mario Pecoraro');
    expect(mario?.rows.map((r) => r.account).sort()).toEqual(['Acme Logistics, Inc.', 'Omega Systems']);
  });

  it('lets a decision in Admin override the suggestion, either way', async () => {
    await decideAccountMatch(harness.db, user.id, { companyId: 'co3', customerId: 'C3' });
    await decideAccountMatch(harness.db, user.id, { companyId: 'co2', customerId: null });
    const model = await billing();
    expect(row(model.rows, 'Gamma').match.method).toBe('CONFIRMED');
    expect(row(model.rows, 'Gamma').status).toBe('NOT_BILLING');
    expect(row(model.rows, 'Beta').match.method).toBe('REJECTED');
    expect(row(model.rows, 'Beta').status).toBe('NO_MATCH');

    await decideAccountMatch(harness.db, user.id, { companyId: 'co2', customerId: 'auto' });
    expect(row((await billing()).rows, 'Beta').match.method).toBe('NAME');
    await expect(
      decideAccountMatch(harness.db, user.id, { companyId: 'co4', customerId: 'NOPE' }),
    ).rejects.toThrow(/not in the customer list/);
  });

  it('answers the assistant from the same figures', async () => {
    const { toolByName } = await import('@/lib/ai/tools');
    const session = await openSemanticSession(harness.db, user, '2026-10-01');
    const outcome = await toolByName('get_account_billing')!.run(
      { wonFrom: '2026-06', wonTo: '2026-10', account: 'Acme' },
      { db: harness.db, user, session, conversationId: null },
    );
    const result = outcome.result as { rows: Array<{ billedSinceWon: string; matchedBy: string }> };
    expect(result.rows[0]!.billedSinceWon).toBe('$18,000');
    expect(result.rows[0]!.matchedBy).toMatch(/domain/);
  });
});

describe('figures the assistant states', () => {
  const evidence = [JSON.stringify({ deals: 7, total: '$131,200', receivables: 786338.12 })];

  it('finds dollar amounts and counts of things the reader acts on', () => {
    const found = statedFigures('Seven deals, $131,200 in total, and 32 other won deals worth $1,027,400.');
    expect(found.map((f) => f.text)).toEqual(['$131,200', '$1,027,400', '32 other won deals']);
  });

  it('flags a figure no tool returned — the November cases', () => {
    const bad = unsupportedFigures(
      'There are 32 other won deals worth $1,027,400 beyond these seven.',
      evidence,
    );
    expect(bad.map((f) => f.text)).toEqual(['$1,027,400', '32 other won deals']);
  });

  it('accepts figures a tool returned, including a stated rounding', () => {
    expect(unsupportedFigures('The seven deals total $131,200; receivables are $786,338 (about $786K).', evidence)).toEqual([]);
  });
});

describe('an answer with an unsourced figure', () => {
  it('is withdrawn and rewritten before it is final', async () => {
    const turns = [
      // First answer: a figure from nowhere.
      { text: 'ARG-wide receivables are $786,338.', toolCalls: [] },
      // The rewrite, after being sent back.
      { text: 'Receivables by customer are not available from the tools I have.', toolCalls: [] },
    ];
    const seen: string[] = [];
    vi.doMock('@/lib/ai/provider', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/lib/ai/provider')>()),
      isModelConfigured: () => true,
      activeModel: () => 'test-model',
      streamTurn: async ({ onText, messages }: { onText: (d: string) => void; messages: Array<{ role: string; content?: string }> }) => {
        const next = turns.shift()!;
        seen.push(messages[messages.length - 1]?.content ?? '');
        onText(next.text);
        return next;
      },
    }));
    vi.resetModules();
    const { runAgentTurn } = await import('@/lib/ai/agent');
    const session = await openSemanticSession(harness.db, user, '2026-10-01');
    const events: string[] = [];
    const result = await runAgentTurn({
      user,
      session,
      pageContext: { page: 'HubSpot Leadership' },
      messages: [{ role: 'user', content: 'What are total receivables?' }],
      conversationId: null,
      onEvent: (event) => events.push(event.type),
    });
    expect(events).toContain('reset');
    expect(seen[1]).toMatch(/\$786,338/);
    expect(result.content).toBe('Receivables by customer are not available from the tools I have.');
    vi.doUnmock('@/lib/ai/provider');
  });
});

describe('one QuickBooks account under several names', () => {
  it('reads the account number a customer record is filed under', () => {
    expect(accountNumberOf('10371 - Everleap Fertility')).toBe('10371');
    expect(accountNumberOf('10371 - IVI America, LLC')).toBe('10371');
    expect(accountNumberOf('10173-Perma')).toBe('10173');
    expect(accountNumberOf('Perma')).toBeNull();
  });

  it('matches a HubSpot name with the new name in brackets', () => {
    const customers = [
      { customerId: 'E', displayName: '10371 - Everleap Fertility', companyName: null, fullyQualifiedName: null, parentId: null, emailDomain: null, webDomain: null },
    ];
    const byId = new Map(customers.map((c) => [c.customerId, c]));
    const match = suggestMatch({ name: 'IVIRMA Global (Everleap Fertility)', domain: null, dealNames: [] }, customers, byId);
    expect(match).toMatchObject({ method: 'NAME', customerId: 'E' });
  });
});
