/**
 * Access by role and by dashboard.
 *
 * Westport, December 2026: "Setting up ability to have various users (like
 * sales) with limited access … we are not able to remove the Finance piece.
 * We want to be able to assign users by roles." And from the checkpoint: sales
 * views for Chris Meyer and Mike "without seeing QuickBooks financial data".
 * Pinned here: what each role opens by default, that a person's own choice
 * wins, that no financial page survives without financial access, and that a
 * Sales user's session and assistant carry no QuickBooks figure at all.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './helpers/db';
import { seedDatabase } from '@/lib/seed/load';
import { effectiveAccess, homePath, PAGE_IDS, roleDefaults } from '@/lib/auth/pages';
import { openSemanticSession, resolveKpi } from '@/lib/semantic/resolve';
import { toolsFor, toolByName } from '@/lib/ai/tools';
import { buildSystemPrompt } from '@/lib/ai/prompt';
import * as t from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/session';

let harness: TestDb;
let month: string;

beforeAll(async () => {
  harness = await createTestDb();
  await seedDatabase(harness.db);
  const [latest] = await harness.db.select().from(t.factPlActual).limit(1);
  month = latest!.periodMonth;
}, 180_000);

afterAll(async () => {
  await harness?.close();
});

const person = (overrides: Partial<SessionUser>): SessionUser => ({
  id: '00000000-0000-0000-0000-000000000001',
  email: 'chris@example.com',
  name: 'Chris',
  role: 'SALES',
  canViewConsolidated: true,
  divisionCodes: [],
  ...overrides,
});

describe('what each role opens', () => {
  it('gives Sales the sales dashboards and no QuickBooks data', () => {
    const access = effectiveAccess('SALES', null, null);
    expect(access.financials).toBe(false);
    expect(access.pages).toEqual(['sales', 'hubspot', 'marketing', 'dashboards', 'views', 'kpi_dictionary']);
    expect(homePath(access.pages)).toBe('/sales');
  });

  it('gives every other role every dashboard', () => {
    for (const role of ['ADMIN', 'CFO', 'EXECUTIVE', 'DIVISION_MANAGER', 'VIEWER'] as const) {
      expect(roleDefaults(role)).toEqual({ pages: PAGE_IDS, financials: true });
    }
  });

  it("lets a person's own choice of dashboards win over the role", () => {
    expect(effectiveAccess('VIEWER', ['finance', 'sales'], null).pages).toEqual(['finance', 'sales']);
  });

  it('never leaves a financial page open without financial access', () => {
    const access = effectiveAccess('EXECUTIVE', ['executive', 'finance', 'sales'], false);
    expect(access.pages).toEqual(['sales']);
  });

  it('sends a person with no dashboards to a page that says so', () => {
    expect(homePath([])).toBe('/no-access');
  });
});

describe('a Sales user, end to end', () => {
  it('opens a session with no QuickBooks figures in it', async () => {
    const sales = person({ pages: roleDefaults('SALES').pages, canViewFinancials: false });
    const session = await openSemanticSession(harness.db, sales, month as never);
    expect(session.bundle.pl.size).toBe(0);
    expect(session.bundle.bs.size).toBe(0);
    expect(session.bundle.company.size).toBe(0);
    expect(session.bundle.budget.size).toBe(0);
    expect(resolveKpi(session, 'revenue', 'ARG_TOTAL').unavailable).toBeTruthy();
  });

  it('while the same person with financial access sees them', async () => {
    const session = await openSemanticSession(harness.db, person({ role: 'EXECUTIVE' }), month as never);
    expect(session.bundle.pl.size).toBeGreaterThan(0);
  });

  it('is offered no QuickBooks tool, and cannot call one by name', () => {
    const sales = person({ canViewFinancials: false });
    const names = toolsFor(sales).map((tool) => tool.name);
    for (const name of ['get_pl_statement', 'get_finance_overview', 'get_revenue_mix', 'get_account_billing', 'read_sharepoint_document']) {
      expect(names).not.toContain(name);
      expect(toolByName(name, sales)).toBeUndefined();
    }
    expect(names).toContain('find_deals');
    expect(toolsFor(person({ role: 'CFO' })).map((tool) => tool.name)).toContain('get_pl_statement');
  });

  it('is told plainly, in the assistant, that QuickBooks figures are outside their access', async () => {
    const sales = person({ canViewFinancials: false });
    const session = await openSemanticSession(harness.db, sales, month as never);
    const prompt = buildSystemPrompt(sales, session, { page: 'sales', division: null } as never);
    expect(prompt).toMatch(/no QuickBooks financial data/);
  });
});
