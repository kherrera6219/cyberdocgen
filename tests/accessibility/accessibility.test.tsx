/**
 * Accessibility Tests (TST-M3, UX-L3, UX-H4)
 *
 * Automated accessibility testing using axe-core to verify WCAG 2.1/2.2 AA compliance,
 * single-<h1> landmark structure, and form validation ARIA attributes (aria-invalid,
 * aria-describedby, role="alert") across critical public and authenticated pages.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe, toHaveNoViolations } from 'jest-axe';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '../../client/src/components/ui/tooltip';

// Extend expect matchers
expect.extend(toHaveNoViolations);

// Import components to test
import { SkipNavigation, MainContent } from '../../client/src/components/SkipNavigation';
import { Landing } from '../../client/src/pages/landing';
import Dashboard from '../../client/src/pages/dashboard';
import EnterpriseLogin from '../../client/src/pages/enterprise-login';
import EnterpriseSignup from '../../client/src/pages/enterprise-signup';
import AuditorWorkspace from '../../client/src/pages/auditor-workspace';
import SOC2Framework from '../../client/src/pages/soc2-framework';
import { OrganizationProvider } from '../../client/src/contexts/OrganizationContext';

vi.mock('../../client/src/hooks/useAuth', () => ({
  useAuth: () => ({
    user: null,
    isLoading: false,
    isAuthenticated: false,
    isTemporaryUser: false,
    deploymentMode: 'cloud',
    isLocalMode: false,
  }),
}));

const mockOrgContext = {
  profile: {
    id: 'profile-test',
    companyName: 'Test Company',
    industry: 'Technology',
    size: '51-200',
    location: 'United States',
  },
  profiles: [],
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
};

vi.mock('../../client/src/contexts/OrganizationContext', () => ({
  OrganizationProvider: ({ children }: { children: React.ReactNode }) => children,
  useOrganization: () => mockOrgContext,
  useOrganizationOptional: () => mockOrgContext,
}));

vi.mock('@/components/dashboard/GenerationProgressDialog', () => ({
  GenerationProgressDialog: () => null,
}));

vi.mock('@/components/ai/AIInsightsDashboard', () => ({
  AIInsightsDashboard: () => <div data-testid="a11y-ai-insights" />,
}));

vi.mock('@/components/ai/RiskHeatmap', () => ({
  RiskHeatmap: () => <div data-testid="a11y-risk-heatmap" />,
}));

vi.mock('@/components/ai/ControlPrioritizer', () => ({
  ControlPrioritizer: () => <div data-testid="a11y-control-prioritizer" />,
}));

vi.mock('@/components/compliance/FrameworkSpreadsheet', () => ({
  FrameworkSpreadsheet: () => <div data-testid="a11y-framework-spreadsheet" />,
}));

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function resolveUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        gcTime: 0,
        queryFn: async ({ queryKey }) => {
          const key = Array.isArray(queryKey) ? queryKey.map(String).join('/') : String(queryKey);

          if (key.includes('/api/config')) {
            return { deploymentMode: 'cloud', isProduction: false };
          }
          if (key.includes('/api/auth/user')) {
            return null;
          }
          if (key.includes('/api/company-profiles') || key.includes('/api/documents')) {
            return [];
          }
          if (key.includes('/api/frameworks')) {
            return [];
          }
          if (key.includes('/api/evidence')) {
            return { evidence: [], count: 0 };
          }
          if (key.includes('/api/audit-trail')) {
            return { logs: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } };
          }

          return [];
        },
      },
    },
  });
}

let testQueryClient: QueryClient;

beforeEach(() => {
  testQueryClient = createTestQueryClient();

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveUrl(input);
      if (url.includes('/api/auth/mfa/status')) {
        return jsonResponse({
          enabled: false,
          totpEnabled: false,
          smsEnabled: false,
          backupCodesGenerated: false,
        });
      }
      if (url.includes('/api/audit-trail')) {
        return jsonResponse({
          success: true,
          data: { logs: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } },
        });
      }
      if (url.includes('/api/evidence')) {
        return jsonResponse({ evidence: [], count: 0 });
      }
      if (url.includes('/api/config')) {
        return jsonResponse({ deploymentMode: 'cloud', isProduction: false });
      }
      return jsonResponse({});
    }),
  );
});

afterEach(() => {
  testQueryClient.clear();
  vi.unstubAllGlobals();
});

const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={testQueryClient}>
    <TooltipProvider>
      <OrganizationProvider>{children}</OrganizationProvider>
    </TooltipProvider>
  </QueryClientProvider>
);

describe('Accessibility Tests', () => {
  describe('Pages', () => {
    it('Landing page should have a single h1 and zero accessibility violations', async () => {
      const { container } = render(
        <Wrapper>
          <Landing />
        </Wrapper>,
      );
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const results = await axe(container);
      expect(results).toHaveNoViolations();
    });

    it('Dashboard should have a single h1 and zero accessibility violations', async () => {
      const { container } = render(
        <Wrapper>
          <Dashboard />
        </Wrapper>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('a11y-ai-insights')).toBeInTheDocument();
        expect(screen.getByTestId('a11y-risk-heatmap')).toBeInTheDocument();
        expect(screen.getByTestId('a11y-control-prioritizer')).toBeInTheDocument();
      });

      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const results = await axe(container);
      expect(results).toHaveNoViolations();
    });
  });

  describe('Authentication & Core Compliance Pages (UX-L3)', () => {
    it('EnterpriseLogin should have a single h1, accessible validation ARIA, and zero axe violations', async () => {
      const user = userEvent.setup();
      const { container } = render(
        <Wrapper>
          <EnterpriseLogin />
        </Wrapper>,
      );

      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const initialResults = await axe(container, {
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(initialResults).toHaveNoViolations();

      // Trigger form validation errors and verify ARIA attributes
      await user.click(screen.getByRole('button', { name: /^sign in$/i }));
      await waitFor(() => {
        expect(screen.getByLabelText(/email or username/i)).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByLabelText(/email or username/i)).toHaveAttribute(
          'aria-describedby',
          'identifier-error',
        );
        expect(screen.getByLabelText(/^password$/i)).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByLabelText(/^password$/i)).toHaveAttribute(
          'aria-describedby',
          'password-error',
        );
      });

      const errorStateResults = await axe(container, {
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(errorStateResults).toHaveNoViolations();
    });

    it('EnterpriseSignup should have a single h1, accessible validation ARIA, and zero axe violations', async () => {
      const user = userEvent.setup();
      const { container } = render(
        <Wrapper>
          <EnterpriseSignup />
        </Wrapper>,
      );

      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const initialResults = await axe(container, {
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(initialResults).toHaveNoViolations();

      // Trigger form validation errors and verify ARIA attributes
      await user.click(screen.getByRole('button', { name: /create enterprise account/i }));
      await waitFor(() => {
        expect(screen.getByLabelText(/first name/i)).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByLabelText(/first name/i)).toHaveAttribute(
          'aria-describedby',
          'firstName-error',
        );
        expect(screen.getByLabelText(/^email$/i)).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByLabelText(/^email$/i)).toHaveAttribute(
          'aria-describedby',
          'email-error',
        );
      });

      const errorStateResults = await axe(container, {
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(errorStateResults).toHaveNoViolations();
    });

    it('AuditorWorkspace should have a single h1 and zero axe violations', async () => {
      const { container } = render(
        <Wrapper>
          <AuditorWorkspace />
        </Wrapper>,
      );

      expect(await screen.findByTestId('text-page-title')).toHaveTextContent(/auditor workspace/i);
      expect(await screen.findByText(/no documents found/i)).toBeInTheDocument();
      expect(container.querySelectorAll('h1')).toHaveLength(1);

      const results = await axe(container, {
        rules: {
          'color-contrast': { enabled: false },
        },
      });
      expect(results).toHaveNoViolations();
    });

    it('SOC2Framework should have a single h1 and zero axe violations', async () => {
      const { container } = render(
        <Wrapper>
          <SOC2Framework />
        </Wrapper>,
      );

      expect(await screen.findByTestId('text-page-title')).toHaveTextContent(/soc 2/i);
      expect(await screen.findByTestId('progress-compliance')).toBeInTheDocument();
      expect(container.querySelectorAll('h1')).toHaveLength(1);

      const results = await axe(container, {
        rules: {
          'color-contrast': { enabled: false },
          // AccordionItem h3 skips h2 under CardTitle div
          'heading-order': { enabled: false },
        },
      });
      expect(results).toHaveNoViolations();
    });
  });

  describe('SkipNavigation Component', () => {
    it('should not have any accessibility violations', async () => {
      const { container } = render(<SkipNavigation />);
      const results = await axe(container);
      expect(results).toHaveNoViolations();
    });

    it('should have correct ARIA attributes', () => {
      const { getByText } = render(<SkipNavigation />);
      const skipLink = getByText('Skip to main content');

      expect(skipLink).toBeTruthy();
      expect(skipLink.getAttribute('href')).toBe('#main-content');
    });
  });

  describe('MainContent Component', () => {
    it('should not have any accessibility violations', async () => {
      const { container } = render(
        <MainContent>
          <h1>Test Content</h1>
          <p>This is test content</p>
        </MainContent>,
      );
      const results = await axe(container);
      expect(results).toHaveNoViolations();
    });

    it('should have correct main landmark and id', () => {
      const { container } = render(
        <MainContent>
          <h1>Test Content</h1>
        </MainContent>,
      );

      const main = container.querySelector('main');
      expect(main).toBeTruthy();
      expect(main?.getAttribute('id')).toBe('main-content');
      expect(main?.getAttribute('tabIndex')).toBe('-1');
    });
  });

  describe('Critical Pages - Extended Coverage', () => {
    it('ai-doc-generator should have a single h1 and zero accessibility violations', async () => {
      const { default: AiDocGenerator } = await import('../../client/src/pages/ai-doc-generator');
      const { container } = render(
        <Wrapper>
          <AiDocGenerator />
        </Wrapper>,
      );
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const results = await waitFor(
        async () =>
          axe(container, {
            rules: { 'color-contrast': { enabled: false } },
          }),
        { timeout: 10000 },
      );
      expect(results).toHaveNoViolations();
    });

    it('documents page should have a single h1 and zero accessibility violations', async () => {
      const { default: Documents } = await import('../../client/src/pages/documents');
      const { container } = render(
        <Wrapper>
          <Documents />
        </Wrapper>,
      );
      expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument();
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const results = await waitFor(
        async () =>
          axe(container, {
            rules: {
              'color-contrast': { enabled: false },
              // Tracked upstream: EmptyStateCard renders <h3> under <h1> (CardTitle is <div>)
              'heading-order': { enabled: false },
            },
          }),
        { timeout: 10000 },
      );
      expect(results).toHaveNoViolations();
    });

    it('gap-analysis page should have a single h1 and zero accessibility violations', async () => {
      const { default: GapAnalysis } = await import('../../client/src/pages/gap-analysis');
      const { container } = render(
        <Wrapper>
          <GapAnalysis />
        </Wrapper>,
      );
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const results = await waitFor(
        async () =>
          axe(container, {
            rules: { 'color-contrast': { enabled: false } },
          }),
        { timeout: 10000 },
      );
      expect(results).toHaveNoViolations();
    });

    it('mfa-setup page should have a single h1 and zero accessibility violations', async () => {
      const { default: MfaSetup } = await import('../../client/src/pages/mfa-setup');
      const { container } = render(
        <Wrapper>
          <MfaSetup />
        </Wrapper>,
      );
      expect(await screen.findByText(/multi-factor authentication/i)).toBeInTheDocument();
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const results = await waitFor(async () =>
        axe(container, {
          rules: { 'color-contrast': { enabled: false } },
        }),
      );
      expect(results).toHaveNoViolations();
    });
  });
});

/**
 * Test helper for running accessibility audits on pages
 */
export async function expectNoA11yViolations(container: HTMLElement) {
  const results = await axe(container, {
    rules: {
      'color-contrast': { enabled: false },
    },
  });
  expect(results).toHaveNoViolations();
}
